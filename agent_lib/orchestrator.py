import argparse
import ast
from concurrent.futures import ThreadPoolExecutor, as_completed
import difflib
import json
import logging
import operator
import os
import re
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Annotated, Any, Callable, TypedDict

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph

from .client import complete, complete_with_usage, create_model
from .event_log import EventLog
from .logging_setup import configure_agent_logging

configure_agent_logging()
logger = logging.getLogger(__name__)
from .java_slicer import (
    check_java_structure,
    extract_java_class,
    extract_java_static_method,
    java_static_method_names,
    top_level_java_types,
)
from .slicer import CodeSlice, extract_method, extract_symbol
from .syntax_check import check_syntax

MAX_PLAN_TASKS = 300
MAX_EXPANDED_TASKS = 300
MAX_INDEX_FILES = 300
MAX_QUERY_INDEX_FILES = 24
MAX_INDEX_CHARS = 30_000
MAX_INDEX_FILE_BYTES = 128_000
MAX_INDEX_TOTAL_BYTES = 20_000_000
MAX_CHANGE_PREVIEW_ROWS = 800
MAX_CHANGE_PREVIEW_CHARS = 160_000
DEFAULT_PLANNER_MODEL = "deepseek-reasoner"
DEFAULT_CODER_MODEL = "qwen2.5-coder:1.5b"


class AgentCancelled(Exception):
    """Raised when the user stops a running job."""


class UnsupportedTaskError(ValueError):
    """Planner declared the request is not a supported code change."""


def _step_attempts() -> int:
    """How many times one coder step may call the model before failing."""
    raw = os.getenv("AGENT_STEP_ATTEMPTS", "2").strip()
    try:
        value = int(raw)
    except ValueError:
        return 2
    return max(1, min(4, value))


def default_cache_dir() -> Path:
    """Fallback location for chat-only logs when no workspace is selected."""
    configured = os.getenv("AGENT_CACHE_DIR", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return Path(__file__).resolve().parent.parent / "cache"


INDEXED_EXTENSIONS = {
    ".c",
    ".cc",
    ".cpp",
    ".cs",
    ".go",
    ".h",
    ".hpp",
    ".java",
    ".js",
    ".jsx",
    ".kt",
    ".kts",
    ".php",
    ".py",
    ".rb",
    ".rs",
    ".scala",
    ".swift",
    ".ts",
    ".tsx",
}
QUERY_STOP_WORDS = {
    "a",
    "add",
    "and",
    "each",
    "file",
    "for",
    "function",
    "help",
    "how",
    "in",
    "please",
    "show",
    "the",
    "to",
    "use",
}
IGNORED_DIRECTORIES = {
    ".git",
    ".venv",
    "__pycache__",
    ".gradle",
    ".idea",
    ".mypy_cache",
    ".pytest_cache",
    "build",
    "dist",
    "node_modules",
    "out",
    "target",
    "venv",
}

PLANNER_SYSTEM = """You are a senior software maintainer. Analyze the requested change and
return only a JSON object with this shape:
{"mode":"edit","tasks":[{"file":"relative/path.py or relative/path.java",
"symbol":"top_level_name","method":"optional Java static method name",
"operation":"add_static_javadoc (Java only, optional)","instruction":"one focused task",
"task_id":"t1","depends_on":["t0"]}]}
The JSON above only shows key names: replace every value with real content from the
user's request. Never copy the schema placeholders ("one focused task",
"optional Java static method name", "optional add_static_javadoc") into the output.
Decompose the request as thoroughly as possible: one task per method, function, field
group, or verifiable change. Do not merge unrelated edits. Give every task a unique
"task_id" and list the ids it truly depends on in "depends_on" (usually empty for
independent method-level work). Order tasks topologically; independent tasks may share
the same stage. There is no small task-count limit; emit every subtask the change needs.
If the request says each/all/every function, method, class, or type, enumerate every
matching symbol in that file and never stop at a small number.
Use indexed Python files with top-level functions/classes or Java files with
top-level types. For Java tasks, the "symbol" must be the exact top-level type
name, never a method name. For requests to document every Java static method,
return one task per method with its name in "method", set "operation" to
"add_static_javadoc", and use the containing type as "symbol". Do not ask the
coder to rewrite the whole class for method documentation. For other Java tasks,
preserve behavior while changing only what was requested. Do not select other
languages. For Python tasks, target one top-level function or class and omit
"method" and "operation". Set "mode" to "edit" when the request asks to change code, or to
"read_only" when the request only asks to explain, review, inspect, list,
inventory, summarize, or document existing code. For read_only, return
{"mode":"read_only","tasks":[]} and never invent edits or add docstrings that
were not explicitly requested. Only return an unsupported_reason (with
"mode":"edit") for non-source targets such as C++, binaries, or generated files.
Do not include markdown or extra keys."""

PYTHON_CODER_SYSTEM = """Implement only the requested change inside the supplied
top-level Python function/class. Return only a JSON object:
{"replacement":"complete replacement source for that one definition"}.
Do not return markdown, imports, other definitions, or explanations. Keep the
existing public API unless asked otherwise."""

JAVA_CODER_SYSTEM = """Implement only the requested change inside the supplied
top-level Java class. Return only a JSON object:
{"replacement":"complete replacement source for that one class"}.
Preserve annotations, imports, behavior, and public APIs. For requests to document
static methods, add concise JavaDoc comments explaining parameters, return value,
and a short usage example for every static method. Do not return markdown or
definitions outside the selected class."""

JAVA_DOC_CODER_SYSTEM = """Write only a concise JavaDoc comment for the supplied
static Java method. Return one JSON object: {"comment":"complete JavaDoc comment"}.
Include a short usage example. Document parameters and return value when applicable.
Do not return the method, markdown fences, or any explanation outside the comment."""


READ_ONLY_ANALYST_SYSTEM = """You answer a read-only question about an existing
repository. You must not modify files; describe what exists. Use the supplied
query-ranked file index, file outlines, and any source excerpts. When a needed file is
only outlined, say which file you need instead of inventing content. Answer in the
user's language, be concrete, cite file paths (and line ranges when visible), and never
claim you changed code."""


def _read_only_analysis_prompt(root: Path, state: AgentState) -> str:
    """Give the analyst the ranked index plus outlines of the best matching sources."""
    index = state.get("repository_index", "")
    paths = _candidate_paths_for_read_only(root, state.get("task_text", ""))
    excerpts: list[str] = []
    for relative in paths[:6]:
        path = root / relative
        try:
            source = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        try:
            from .context_slicing import describe_file

            overview = describe_file(relative, source)["overview"]
        except Exception:
            overview = ""
        excerpt = source[:6000]
        excerpts.append(f"### {relative}\n{overview}\n\n{excerpt}")
    body = "\n\n".join(excerpts) or "(no matching source files were found)"
    history = "\n".join(state.get("history", [])[-6:])
    return (
        f"Repository root: {root}\n\n"
        f"Query-ranked source file index:\n{index}\n\n"
        f"Recent session history:\n{history or '(new session)'}\n\n"
        f"Source outlines and excerpts:\n{body}\n\n"
        f"Read-only request:\n{state['task_text']}"
    )


def _candidate_paths_for_read_only(root: Path, task_text: str) -> list[str]:
    """Rank indexed source files by task keywords so the analyst sees the right files."""
    import re

    words = {
        word.lower()
        for word in re.findall(r"[A-Za-z_][A-Za-z0-9_]{2,}", task_text)
    }
    candidate_files: list[tuple[int, str]] = []
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in {".py", ".java"}:
            continue
        parts = path.relative_to(root).parts
        if any(part.startswith(".") or part in {"node_modules", "build", "bin"} for part in parts):
            continue
        relative = path.relative_to(root).as_posix()
        name = path.stem.lower()
        score = sum(1 for word in words if word in name or name in word)
        candidate_files.append((-score, relative))
        if len(candidate_files) >= 4000:
            break
    candidate_files.sort()
    return [relative for _score, relative in candidate_files[:6]]


class AgentState(TypedDict, total=False):
    repo_root: str
    task_text: str
    repository_index: str
    plan: list[dict[str, str]]
    current_task: int
    pending_files: dict[str, str]
    changed_files: list[str]
    read_only_answer: str
    history: Annotated[list[str], operator.add]


def _json_object(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.split("\n", 1)[-1]
        if cleaned.endswith("```"):
            cleaned = cleaned[:-3].strip()
    try:
        value = json.loads(cleaned)
    except json.JSONDecodeError:
        # Small local models emit raw newlines/tabs inside quoted strings.
        try:
            value = json.loads(cleaned, strict=False)
        except json.JSONDecodeError:
            start = cleaned.find("{")
            end = cleaned.rfind("}")
            if start < 0 or end <= start:
                raise
            value = json.loads(cleaned[start : end + 1], strict=False)
    if not isinstance(value, dict):
        raise ValueError("Model response must be a JSON object")
    return value


def _replacement_from_malformed_json(text: str) -> str | None:
    """Best-effort extraction of a ``replacement`` value from broken JSON."""
    marker = text.find('"replacement"')
    if marker < 0:
        return None
    colon = text.find(":", marker)
    if colon < 0:
        return None
    quote = text.find('"', colon)
    if quote < 0:
        return None
    end = text.rfind('"')
    if end <= quote:
        return None
    raw = text[quote + 1 : end]
    try:
        return json.loads('"' + raw + '"')
    except json.JSONDecodeError:
        return (
            raw.replace("\\n", "\n")
            .replace("\\t", "\t")
            .replace('\\"', '"')
            .replace("\\\\", "\\")
        )


def _normalize_model_name(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1].strip()
    return value


def _model_name_from_env(name: str, default: str) -> str:
    return _normalize_model_name(os.getenv(name, default))


def _safe_source_file(root: Path, value: Any) -> Path:
    if not isinstance(value, str) or not value:
        raise ValueError("Plan file must be a non-empty relative path")
    requested = Path(value)
    # if requested.is_absolute():
        # raise ValueError(f"Absolute paths are not allowed: {value}")

    resolved_root = root.resolve()
    resolved = (resolved_root / requested).resolve()
    try:
        resolved.relative_to(resolved_root)
    except ValueError as exc:
        raise ValueError(f"Path escapes the repository: {value}") from exc
    if resolved.suffix.lower() not in {".py", ".java"} or not resolved.is_file():
        raise ValueError(
            f"Plan target must be an existing Python or Java file: {value}"
        )
    return resolved


def _query_terms(query: str) -> list[str]:
    camel_split = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", query)
    tokens = re.findall(r"[^\W_]+", query.casefold(), flags=re.UNICODE)
    tokens.extend(
        re.findall(r"[^\W_]+", camel_split.casefold(), flags=re.UNICODE)
    )
    return list(
        dict.fromkeys(
            token
            for token in tokens
            if len(token) > 1 and token not in QUERY_STOP_WORDS
        )
    )


def _symbols_for_file(path: Path, source: str) -> str:
    if path.suffix.lower() == ".py":
        try:
            tree = ast.parse(source.removeprefix("\ufeff"), filename=str(path))
        except SyntaxError:
            return "(syntax error or truncated source)"
        names = [
            node.name
            for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        ]
        return "top-level definitions: " + (
            ", ".join(names) or "(none)"
        )

    if path.suffix.lower() == ".java":
        class_names = re.findall(
            r"\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)", source
        )
        static_methods = re.findall(
            r"\bstatic\s+(?:<[^>]+>\s+)?[\w$<>,.? \[\]]+\s+([A-Za-z_$][\w$]*)\s*\(",
            source,
        )
        return (
            f"top-level types: {', '.join(dict.fromkeys(class_names)) or '(none)'}; "
            f"static methods: {', '.join(dict.fromkeys(static_methods)) or '(none)'}"
        )
    return ""


def _repository_index(root: Path, query: str = "") -> str:
    """Build a bounded, query-ranked source index for planner file selection."""
    terms = _query_terms(query)
    candidates: list[tuple[int, str, str]] = []
    total_bytes = 0

    for current, directories, filenames in os.walk(root):
        directories[:] = sorted(
            name for name in directories if name not in IGNORED_DIRECTORIES
        )
        for filename in sorted(filenames):
            path = Path(current) / filename
            if path.suffix.lower() not in INDEXED_EXTENSIONS:
                continue

            relative = path.relative_to(root).as_posix()
            try:
                size = path.stat().st_size
                if total_bytes >= MAX_INDEX_TOTAL_BYTES:
                    source = ""
                    truncated = True
                else:
                    read_size = min(
                        size,
                        MAX_INDEX_FILE_BYTES,
                        MAX_INDEX_TOTAL_BYTES - total_bytes,
                    )
                    with path.open("rb") as source_file:
                        source = source_file.read(read_size).decode(
                            "utf-8-sig", errors="replace"
                        )
                    total_bytes += read_size
                    truncated = read_size < size
            except OSError as exc:
                candidates.append((0, relative, f"{relative}: read error ({exc})"))
                continue

            folded_path = relative.casefold()
            folded_source = source.casefold()
            matched_terms = [
                term
                for term in terms
                if term in folded_path or term in folded_source
            ]
            score = sum(
                (8 if term in folded_path else 0)
                + (2 if term in folded_source else 0)
                for term in matched_terms
            )
            symbol_text = _symbols_for_file(path, source)
            details = [path.suffix.lower().lstrip(".")]
            if symbol_text:
                details.append(symbol_text)
            if matched_terms:
                details.append(f"matched: {', '.join(matched_terms)}")
                snippets = []
                for line_number, line in enumerate(source.splitlines(), start=1):
                    if any(term in line.casefold() for term in matched_terms):
                        snippets.append(f"{line_number}: {line.strip()[:180]}")
                        if len(snippets) == 3:
                            break
                if snippets:
                    details.append("context: " + " | ".join(snippets))
            if truncated:
                details.append("content truncated")
            candidates.append(
                (score, relative, f"{relative} [{'; '.join(details)}]")
            )

    if not candidates:
        raise ValueError(f"No supported source files found under {root}")

    candidates.sort(key=lambda item: (-item[0], item[1].casefold()))
    if terms:
        relevant = [item for item in candidates if item[0] > 0]
        selected = (
            relevant[:MAX_QUERY_INDEX_FILES]
            if relevant
            else candidates[:MAX_QUERY_INDEX_FILES]
        )
        omitted = len(relevant) - len(selected)
    else:
        selected = candidates[:MAX_INDEX_FILES]
        omitted = len(candidates) - len(selected)
    entries = [item[2] for item in selected]
    if omitted > 0:
        entries.append(f"... {omitted} lower-ranked files omitted")

    bounded_entries = []
    total_chars = 0
    for entry in entries:
        if total_chars + len(entry) + 1 > MAX_INDEX_CHARS:
            bounded_entries.append("... index truncated by character limit")
            break
        bounded_entries.append(entry)
        total_chars += len(entry) + 1
    return "\n".join(bounded_entries)


def _validate_plan(
    raw: str, root: Path, task_text: str = "", focus_file: str | None = None
) -> list[dict[str, str]]:
    plan = _json_object(raw)
    tasks = plan.get("tasks")
    mode = plan.get("mode")
    read_only = isinstance(mode, str) and mode.strip().lower() in {
        "read_only",
        "readonly",
        "analysis",
    }
    if read_only and not tasks:
        reason = plan.get("unsupported_reason")
        if not isinstance(reason, str) or not reason.strip():
            reason = "Planner 将该请求判定为只读分析"
        raise UnsupportedTaskError(reason)
    if tasks == [] and isinstance(plan.get("unsupported_reason"), str):
        raise UnsupportedTaskError(plan["unsupported_reason"])
    if not isinstance(tasks, list) or not 1 <= len(tasks) <= MAX_PLAN_TASKS:
        raise ValueError(f"Plan must contain between 1 and {MAX_PLAN_TASKS} tasks")
    if read_only:
        # The Planner marked the request read-only yet still emitted edit targets
        # (e.g. forcing JavaDoc semantics onto a Python class). Asking for edits
        # would ignore the user's "do not modify" instruction, so answer instead.
        raise UnsupportedTaskError("Planner 判定为只读请求")

    tasks = _expand_javadoc_class_tasks(root, tasks)
    if len(tasks) > MAX_EXPANDED_TASKS:
        raise ValueError(
            f"Plan expands to {len(tasks)} tasks; the limit is {MAX_EXPANDED_TASKS}"
        )

    validated = []
    seen = set()
    for task_index, task in enumerate(tasks, start=1):
        try:
            item = _validate_plan_task(root, task, seen)
        except ValueError as exc:
            raise ValueError(f"Task {task_index}: {exc}") from exc
        validated.append(item)

    for item in validated:
        path = Path(item["file"])
        source = path.read_text(encoding="utf-8")
        if path.suffix.lower() == ".java":
            if item.get("operation") == "add_static_javadoc":
                extract_java_static_method(
                    source, item["symbol"], item["method"], str(path)
                )
            else:
                extract_java_class(source, item["symbol"], str(path))
        else:
            if "." in item["symbol"]:
                class_name, method_name = item["symbol"].split(".", 1)
                extract_method(
                    source,
                    class_name,
                    method_name,
                    _python_method_line(source, item["symbol"]),
                    str(path),
                )
            else:
                extract_symbol(source, item["symbol"], str(path))
    validated = _expand_document_all_tasks(root, validated, task_text, focus_file)
    return validated


def _expand_javadoc_class_tasks(root: Path, tasks: list[Any]) -> list[Any]:
    """Split "document every static method" class tasks into one task per method."""
    expanded: list[Any] = []
    for task in tasks:
        if (
            isinstance(task, dict)
            and task.get("operation") == "add_static_javadoc"
            and not task.get("method")
        ):
            try:
                path = _safe_source_file(root, task.get("file"))
                symbol = task.get("symbol")
                if path.suffix.lower() == ".java" and isinstance(symbol, str):
                    source = path.read_text(encoding="utf-8")
                    methods = java_static_method_names(source, symbol, str(path))
                else:
                    methods = []
            except (OSError, UnicodeError, ValueError):
                methods = []
            if methods:
                for method in methods:
                    expanded.append({**task, "method": method})
                continue
        expanded.append(task)
    return expanded


def _python_method_line(source: str, symbol: str) -> int:
    """Return the 1-based definition line for a dotted Python method symbol."""
    import ast

    class_name, method_name = symbol.split(".", 1)
    tree = ast.parse(source)
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == class_name:
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) and child.name == method_name:
                    return child.lineno
    raise ValueError(f"Python method {symbol!r} was not found")


def _validate_plan_task(
    root: Path, task: Any, seen: set[tuple[Path, str, str | None]]
) -> dict[str, str]:
    if not isinstance(task, dict):
        raise ValueError("Each plan task must be a JSON object")
    filename = _safe_source_file(root, task.get("file"))
    symbol = task.get("symbol")
    instruction = task.get("instruction")
    operation = task.get("operation")
    method = task.get("method")
    if filename.suffix.lower() != ".java":
        # JavaDoc semantics only apply to Java files; a stray operation from the
        # Planner is ignored so the task stays a normal rewrite of the symbol.
        method = None
        operation = None
    elif method is not None and not isinstance(method, str):
        raise ValueError("Java method target must be a string")
    valid_symbol = isinstance(symbol, str) and symbol.isidentifier()
    if (
        not valid_symbol
        and isinstance(symbol, str)
        and filename.suffix.casefold() == ".py"
    ):
        valid_symbol = all(part.isidentifier() for part in symbol.split("."))
    if not valid_symbol:
        raise ValueError(f"Invalid top-level symbol: {symbol!r}")
    if isinstance(operation, str):
        normalized = operation.strip().strip('"').lower()
        if normalized in {"add_static_javadoc", "add_javadoc", "javadoc"}:
            operation = "add_static_javadoc"
        elif normalized in {
            "optional add_static_javadoc",
            "optional add_javadoc",
            "optional",
            "none",
            "null",
            "",
        } or normalized.startswith("optional"):
            # Models echo the schema placeholder; treat it as "no special operation".
            operation = None
        else:
            operation = None
    if isinstance(method, str):
        stripped = method.strip().strip('"')
        if not stripped or stripped.lower().startswith("optional") or stripped.lower() in {
            "none",
            "null",
            "n/a",
        }:
            method = None
        else:
            method = stripped
    if instruction is None and operation == "add_static_javadoc" and method:
        # Models often omit "instruction" for JavaDoc-only tasks; derive one
        # instead of rejecting an otherwise valid plan.
        instruction = (
            f"Add a JavaDoc comment with a usage example to the static method "
            f"{method}"
        )
    if not isinstance(instruction, str) or not instruction.strip():
        raise ValueError(
            f"task for {filename.name}::{symbol!r} needs a non-empty instruction"
        )
    key = (filename, symbol, method)
    if key in seen:
        raise ValueError(f"Duplicate task target: {filename.name}::{symbol}")
    seen.add(key)
    item = {
        "file": str(filename),
        "relative_file": filename.relative_to(root.resolve()).as_posix(),
        "symbol": symbol,
        "instruction": instruction.strip(),
    }
    if isinstance(task.get("task_id"), str) and task["task_id"].strip():
        item["task_id"] = task["task_id"].strip()[:80]
    depends_on = task.get("depends_on")
    if isinstance(depends_on, list):
        item["depends_on"] = [
            str(value)[:80] for value in depends_on if isinstance(value, (str, int))
        ]
    if operation is not None:
        if (
            filename.suffix.lower() != ".java"
            or operation != "add_static_javadoc"
            or not isinstance(method, str)
            or not method.isidentifier()
        ):
            raise ValueError(
                "Invalid Java static-method documentation task; "
                "operation must be 'add_static_javadoc' with a method name"
            )
        item["method"] = method
        item["operation"] = operation
    elif method is not None:
        raise ValueError("A Java method target requires a supported operation")
    return item


def _expand_document_all_tasks(
    root: Path,
    tasks: list[dict[str, str]],
    task_text: str = "",
    focus_file: str | None = None,
) -> list[dict[str, str]]:
    """Expand "comment every function/method" plans to the full symbol list."""
    if not tasks:
        return tasks
    instruction = (task_text + " " + " ".join(task.get("instruction", "") for task in tasks)).casefold()
    if not re.search(
        r"(all|each|every)|所有|每个|每一个|全部|逐一", instruction
    ):
        return tasks
    if not re.search(
        r"(function|method|class|type)|函数|方法|类|类型", instruction
    ):
        return tasks
    files = {task["file"] for task in tasks}
    if focus_file:
        path = (root.resolve() / focus_file).resolve()
        try:
            path.relative_to(root.resolve())
        except ValueError:
            return tasks
        if not path.is_file():
            return tasks
    elif len(files) == 1:
        path = Path(next(iter(files)))
    else:
        return tasks
    try:
        source = path.read_text(encoding="utf-8")
    except OSError:
        return tasks

    template = dict(tasks[0])
    template.pop("method", None)
    template.pop("operation", None)
    template.pop("depends_on", None)
    template.pop("task_id", None)
    relative = path.relative_to(root.resolve()).as_posix()

    expanded: list[dict[str, str]] = []
    if path.suffix.casefold() == ".py":
        import ast

        try:
            tree = ast.parse(source)
        except SyntaxError:
            return tasks
        wants_methods = bool(re.search(r"method|方法", instruction))
        symbols: list[str] = []
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                symbols.append(node.name)
            elif isinstance(node, ast.ClassDef):
                if wants_methods:
                    symbols.extend(
                        f"{node.name}.{child.name}"
                        for child in node.body
                        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef))
                    )
                else:
                    symbols.append(node.name)
        for symbol in symbols:
            expanded.append(
                {
                    **template,
                    "file": str(path),
                    "relative_file": relative,
                    "symbol": symbol,
                    "instruction": template.get("instruction", instruction),
                }
            )
    elif path.suffix.casefold() == ".java":
        from .java_slicer import java_static_method_names, top_level_java_types

        try:
            types = top_level_java_types(source, str(path))
        except ValueError:
            return tasks
        if "method" in instruction:
            for type_name in types:
                try:
                    methods = java_static_method_names(source, type_name, str(path))
                except ValueError:
                    methods = []
                for method in methods:
                    expanded.append(
                        {
                            **template,
                            "file": str(path),
                            "relative_file": relative,
                            "symbol": type_name,
                            "method": method,
                            "operation": "add_static_javadoc",
                            "instruction": template.get(
                                "instruction", "Add a JavaDoc comment"
                            ),
                        }
                    )
        if not expanded:
            for type_name in types:
                expanded.append(
                    {
                        **template,
                        "file": str(path),
                        "relative_file": relative,
                        "symbol": type_name,
                    }
                )
    if len(expanded) <= len(tasks):
        return tasks
    return expanded[:MAX_EXPANDED_TASKS]


def _infer_static_javadoc_plan(root: Path, task_text: str) -> list[dict[str, str]]:
    """Recover a malformed bulk JavaDoc plan for an explicitly named Java file."""
    folded_task = task_text.casefold()
    if (
        "static" not in folded_task
        or not re.search(r"\b(each|every|all)\b", folded_task)
        or not re.search(r"\b(comment|document|javadoc)\w*\b", folded_task)
    ):
        return []

    mentioned_names = {
        name.casefold()
        for name in re.findall(r"\b[A-Z][A-Za-z0-9_$]*\b", task_text)
    }
    if not mentioned_names:
        return []

    matches: list[tuple[Path, str, str]] = []
    for current, directories, filenames in os.walk(root):
        directories[:] = sorted(
            name for name in directories if name not in IGNORED_DIRECTORIES
        )
        for filename in filenames:
            path = Path(current) / filename
            if (
                path.suffix.lower() != ".java"
                or path.stem.casefold() not in mentioned_names
            ):
                continue
            try:
                source = path.read_text(encoding="utf-8")
                matching_types = [
                    name
                    for name in top_level_java_types(source, str(path))
                    if name.casefold() in mentioned_names
                ]
            except (OSError, SyntaxError):
                continue
            if len(matching_types) == 1:
                matches.append((path, matching_types[0], source))

    if len(matches) != 1:
        return []

    path, class_name, source = matches[0]
    safe_path = _safe_source_file(root, path.relative_to(root).as_posix())
    tasks = []
    for method_name in java_static_method_names(source, class_name, str(path)):
        method = extract_java_static_method(
            source, class_name, method_name, str(path)
        )
        if _has_usage_example(method.javadoc or ""):
            continue
        tasks.append(
            {
                "file": str(safe_path),
                "relative_file": safe_path.relative_to(root.resolve()).as_posix(),
                "symbol": class_name,
                "method": method_name,
                "operation": "add_static_javadoc",
                "instruction": task_text.strip(),
            }
        )
    return tasks if len(tasks) <= MAX_PLAN_TASKS else []


def _validate_replacement(source: str, symbol: str, suffix: str) -> str:
    if suffix.lower() == ".java":
        normalized = source.strip()
        if normalized.startswith("```"):
            lines = normalized.splitlines()
            if len(lines) >= 3 and lines[-1].strip() == "```":
                normalized = "\n".join(lines[1:-1]).strip()
        types = top_level_java_types(normalized)
        if types.count(symbol) != 1:
            raise ValueError(
                f"Java replacement must contain exactly one top-level type "
                f"{symbol!r}; found: {', '.join(types) or '(none)'}"
            )
        return extract_java_class(normalized, symbol).source

    tree = ast.parse(source.removeprefix("\ufeff"))
    if len(tree.body) != 1:
        raise ValueError("Replacement must contain exactly one top-level definition")
    node = tree.body[0]
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        raise ValueError("Replacement must be a function, async function, or class")
    if node.name != symbol:
        raise ValueError(f"Replacement defines {node.name!r}, expected {symbol!r}")
    return source


def _validate_javadoc(comment: str) -> str:
    normalized = comment.strip()
    if normalized.startswith("```"):
        lines = normalized.splitlines()
        if len(lines) >= 3 and lines[-1].strip() == "```":
            normalized = "\n".join(lines[1:-1]).strip()
    if not normalized.startswith("/**") or not normalized.endswith("*/"):
        raise ValueError("Coder response must contain one complete JavaDoc comment")
    if normalized.count("/**") != 1 or normalized.count("*/") != 1:
        raise ValueError("Coder response must contain exactly one JavaDoc comment")
    return normalized


def _comment_from_response(response: str) -> str:
    try:
        result = _json_object(response)
    except json.JSONDecodeError:
        match = re.search(r"/\*\*.*?\*/", response, flags=re.DOTALL)
        if match is None:
            raise ValueError(
                "Coder response must contain a JavaDoc comment"
            ) from None
        comment = match.group(0)
    else:
        comment = result.get("comment")
    if not isinstance(comment, str):
        raise ValueError("Coder response needs a JavaDoc comment")
    return _validate_javadoc(comment)


def _has_usage_example(comment: str) -> bool:
    return bool(re.search(r"\b(?:example|usage)\s*:", comment, re.IGNORECASE))


def _usage_example(class_name: str, method: Any) -> str:
    signature = method.source.split("{", 1)[0]
    parameter_match = re.search(
        rf"\b{re.escape(method.name)}\s*\((.*?)\)", signature, re.DOTALL
    )
    parameters = parameter_match.group(1).strip() if parameter_match else ""
    arguments = []
    if parameters:
        for parameter in re.split(r",\s*(?![^<]*>)", parameters):
            identifiers = re.findall(r"[A-Za-z_$][\w$]*", parameter)
            if identifiers:
                arguments.append(identifiers[-1])
    qualifier = "" if re.search(r"\bprivate\b", signature) else f"{class_name}."
    return f"Example: {qualifier}{method.name}({', '.join(arguments)});"


def _ensure_usage_example(comment: str, class_name: str, method: Any) -> str:
    if _has_usage_example(comment):
        return comment
    example = _usage_example(class_name, method)
    return comment[:-2].rstrip() + f"\n * {example}\n */"


def _format_javadoc(comment: str, indentation: str, newline: str) -> str:
    body = comment[3:-2].strip().splitlines()
    lines = [indentation + "/**"]
    for line in body:
        content = line.strip()
        if content.startswith("*"):
            content = content[1:].lstrip()
        lines.append(indentation + (" * " + content if content else " *"))
    lines.append(indentation + " */")
    return newline.join(lines) + newline


def _atomic_write(path: Path, content: str) -> None:
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            temporary.write(content)
            temporary_path = Path(temporary.name)
        os.replace(temporary_path, path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def _build_file_change(path: str, original: str, updated: str) -> dict[str, Any]:
    old_lines = original.splitlines()
    new_lines = updated.splitlines()
    matcher = difflib.SequenceMatcher(None, old_lines, new_lines)
    hunks = []
    row_count = 0
    character_count = 0
    truncated = False

    def line(lines: list[str], index: int, kind: str) -> dict[str, Any]:
        return {"number": index + 1, "text": lines[index], "kind": kind}

    for group in matcher.get_grouped_opcodes(3):
        first = group[0]
        last = group[-1]
        hunk = {
            "old_start": first[1] + 1 if first[1] < last[2] else first[1],
            "old_count": last[2] - first[1],
            "new_start": first[3] + 1 if first[3] < last[4] else first[3],
            "new_count": last[4] - first[3],
            "rows": [],
        }
        for operation, old_start, old_end, new_start, new_end in group:
            if operation == "equal":
                pairs = [
                    (line(old_lines, old_index, "context"), line(new_lines, new_index, "context"))
                    for old_index, new_index in zip(range(old_start, old_end), range(new_start, new_end))
                ]
            else:
                old_kind = "removed" if operation in {"delete", "replace"} else None
                new_kind = "added" if operation in {"insert", "replace"} else None
                pairs = []
                for offset in range(max(old_end - old_start, new_end - new_start)):
                    left = (
                        line(old_lines, old_start + offset, old_kind)
                        if old_kind and old_start + offset < old_end
                        else None
                    )
                    right = (
                        line(new_lines, new_start + offset, new_kind)
                        if new_kind and new_start + offset < new_end
                        else None
                    )
                    pairs.append((left, right))

            for left, right in pairs:
                row_size = sum(len(item["text"]) for item in (left, right) if item)
                if (
                    row_count >= MAX_CHANGE_PREVIEW_ROWS
                    or character_count + row_size > MAX_CHANGE_PREVIEW_CHARS
                ):
                    truncated = True
                    break
                hunk["rows"].append({"left": left, "right": right})
                row_count += 1
                character_count += row_size
            if truncated:
                break

        if hunk["rows"]:
            hunks.append(hunk)
        if truncated:
            break

    return {"path": path, "hunks": hunks, "truncated": truncated}


def make_step_id(node: str) -> str:
    """Prefix a step id with its LangGraph node so the UI can trace the flow chart."""
    return f"{node}-{uuid.uuid4()}"


def build_graph(
    root: Path,
    planner_model: Any,
    coder_model: Any,
    log: EventLog,
    checkpointer: Any,
    planner_provider: str = "deepseek",
    planner_model_name: str = "Planner",
    coder_model_name: str = "Coder",
    coder_provider: str = "ollama",
    on_file_change: Callable[[dict[str, Any]], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_llm_call: Callable[[dict[str, Any]], None] | None = None,
    task_concurrency: int = 3,
    dry_run: bool = False,
    resume_plan: list[dict[str, Any]] | None = None,
    focus_file: str | None = None,
    plan_only: bool = False,
):
    root = root.resolve()
    original_files: dict[str, str] = {}

    prefetched_docs: dict[tuple[str, str], str] = {}

    def generate_javadoc_comment(planned: dict[str, Any], method_slice: Any) -> str:
        """Generate one JavaDoc comment without recording steps (thread-safe)."""
        doc_prompt = (
            f"Task: {planned['instruction']}\n"
            f"File: {planned['relative_file']}\n"
            f"Containing type: {planned['symbol']}\n"
            f"Static method: {planned['method']}\n"
            f"Available imports:\n{method_slice.imports or '(none)'}\n\n"
            f"Method source:\n{method_slice.source}"
        )
        attempts = _step_attempts()
        prompt = doc_prompt
        for _attempt in range(1, attempts + 1):
            try:
                response, _usage = call_model(
                    role="coder",
                    model=create_model(coder_model_name, provider=coder_provider),
                    provider=coder_provider,
                    model_name=coder_model_name,
                    system=JAVA_DOC_CODER_SYSTEM,
                    prompt=prompt,
                    step_id=make_step_id("write_javadoc"),
                    call_id=str(uuid.uuid4()),
                )
                return _ensure_usage_example(
                    _comment_from_response(response),
                    planned["symbol"],
                    method_slice,
                )
            except Exception as exc:
                prompt = (
                    doc_prompt
                    + "\n\nYour previous response was rejected.\n"
                    + f"Validation error: {str(exc)[:500]}\n"
                    + 'Return ONLY a JSON object: {"comment": "/** ... */"} '
                    + "containing a short JavaDoc with an Example: line."
                )
        raise ValueError("Coder did not return a usable JavaDoc comment")

    def check_cancelled() -> None:
        if should_cancel is not None and should_cancel():
            raise AgentCancelled("任务已被用户停止")

    def call_model(
        *,
        role: str,
        model: Any,
        provider: str,
        model_name: str,
        system: str,
        prompt: str,
        step_id: str,
        call_id: str,
    ) -> tuple[str, dict[str, Any]]:
        check_cancelled()
        started = time.perf_counter()
        response: str | None = None
        usage: dict[str, Any] | None = None
        error: str | None = None
        try:
            response, usage = complete_with_usage(
                model, system, prompt, provider=provider
            )
            return response, usage
        except Exception as exc:
            error = str(exc)
            raise
        finally:
            if on_llm_call is not None:
                on_llm_call(
                    {
                        "id": call_id,
                        "job_step_id": step_id,
                        "role": role,
                        "provider": provider,
                        "model": model_name,
                        "system_prompt": system,
                        "user_prompt": prompt,
                        "response": response,
                        "error": error,
                        "duration_ms": int((time.perf_counter() - started) * 1000),
                        "prompt_tokens": (usage or {}).get("prompt_tokens", 0),
                        "completion_tokens": (usage or {}).get("completion_tokens", 0),
                        "total_tokens": (usage or {}).get("total_tokens", 0),
                        "estimated": bool((usage or {}).get("estimated", True)),
                    }
                )

    def record_action(
        step_id: str,
        status: str,
        title: str,
        actor: str,
        action: str,
        model: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        log.write(
            "action_step",
            step_id=step_id,
            status=status,
            title=title,
            actor=actor,
            action=action,
            model=model,
            details=details or {},
        )

    def index_repository(state: AgentState) -> dict[str, Any]:
        check_cancelled()
        step_id = make_step_id("index_repository")
        record_action(
            step_id,
            "running",
            "索引工作区",
            "Agent",
            "扫描受支持的源码文件并生成任务相关的代码索引。",
            details={"workspace": str(root)},
        )
        try:
            repository_index = _repository_index(root, state["task_text"])
        except Exception as exc:
            record_action(
                step_id,
                "failed",
                "索引工作区",
                "Agent",
                "扫描源码时失败。",
                details={"error": str(exc)},
            )
            raise
        log.write("repository_indexed", repository=root.as_posix())
        record_action(
            step_id,
            "completed",
            "索引工作区",
            "Agent",
            "工作区源码索引已生成。",
            details={"indexed_characters": len(repository_index)},
        )
        return {
            "repository_index": repository_index,
            "plan": [],
            "current_task": 0,
            "pending_files": {},
            "changed_files": [],
        }

    def create_plan(state: AgentState) -> dict[str, Any]:
        check_cancelled()
        if resume_plan:
            logger.info("Resume plan: %d failed task(s), skip planner", len(resume_plan))
            step_id = make_step_id("plan_changes")
            record_action(
                step_id,
                "completed",
                "恢复执行：仅重试失败子任务",
                "Planner",
                "跳过 Planner，直接重试上一次失败的子任务。",
                details={
                    "resume": True,
                    "tasks": resume_plan,
                    "task_count": len(resume_plan),
                },
            )
            return {
                "plan": resume_plan,
                "current_task": 0,
                "plan_summary": "重试失败子任务",
            }
        history = "\n".join(state.get("history", [])[-8:])
        prompt = (
            f"Repository root: {root}\n"
            f"Query-ranked source file index (editable targets are Python or Java):\n"
            f"{state['repository_index']}\n\n"
            f"Recent session history:\n{history or '(new session)'}\n\n"
            f"Current task:\n{state['task_text']}"
        )
        step_id = make_step_id("plan_changes")
        call_id = str(uuid.uuid4())
        planner_label = f"{planner_provider}:{planner_model_name}"
        record_action(
            step_id,
            "running",
            "Planner 分析并制定计划",
            "Planner",
            "分析请求、选择目标文件和符号，并拆分为不超过五个可验证的小任务。",
            model=planner_label,
            details={
                "provider": planner_provider,
                "task": state["task_text"],
                "call_id": call_id,
            },
        )
        try:
            response, planner_usage = call_model(
                role="planner",
                model=planner_model,
                provider=planner_provider,
                model_name=planner_model_name,
                system=PLANNER_SYSTEM,
                prompt=prompt,
                step_id=step_id,
                call_id=call_id,
            )
        except Exception as exc:
            record_action(
                step_id,
                "failed",
                "Planner 分析并制定计划",
                "Planner",
                "Planner 模型调用失败。",
                model=planner_label,
                details={"error": str(exc), "call_id": call_id},
            )
            raise
        try:
            tasks = _validate_plan(
                response, root, state["task_text"], focus_file
            )
            logger.info(
                "Planner plan validated: %d task(s), response_chars=%d",
                len(tasks),
                len(response),
            )
        except UnsupportedTaskError as unsupported:
            # Read-only requests (inventory, review, explanation) are still valid Agent
            # work: answer them from the workspace instead of failing the run.
            message = (
                f"Planner 判断该请求是只读分析任务：{unsupported}。"
                "改为只读分析模式，基于工作区源码作答。"
            )
            record_action(
                step_id,
                "failed",
                "Planner 分析并制定计划",
                "Planner",
                message,
                model=planner_label,
                details={
                    "unsupported_reason": str(unsupported),
                    "fallback": "read_only_analysis",
                    "call_id": call_id,
                    "tokens": planner_usage["total_tokens"],
                    "usage": planner_usage,
                },
            )
            analysis_step_id = make_step_id("analyze_read_only")
            record_action(
                analysis_step_id,
                "running",
                "只读分析：回答请求",
                "Agent",
                "不修改任何文件，基于工作区源码直接回答只读请求。",
                model=f"{coder_provider}:{coder_model_name}",
            )
            try:
                answer, analysis_usage = call_model(
                    role="analyze",
                    model=coder_model,
                    provider=coder_provider,
                    model_name=coder_model_name,
                    system=READ_ONLY_ANALYST_SYSTEM,
                    prompt=_read_only_analysis_prompt(root, state),
                    step_id=analysis_step_id,
                    call_id=str(uuid.uuid4()),
                )
            except Exception as exc:
                record_action(
                    analysis_step_id,
                    "failed",
                    "只读分析：回答请求",
                    "Agent",
                    f"只读分析失败：{exc}",
                    details={"error": str(exc)},
                )
                raise
            record_action(
                analysis_step_id,
                "completed",
                "只读分析：回答请求",
                "Agent",
                "已完成只读分析，未修改任何文件。",
                details={
                    "answer": answer,
                    "tokens": analysis_usage["total_tokens"],
                    "usage": analysis_usage,
                },
            )
            return {
                "tasks": [],
                "task_index": 0,
                "plan_summary": "只读分析",
                "read_only_answer": answer,
                "changed_files": [],
                "pending_files": {},
            }
        except ValueError as first_error:
            repair_step_id = str(uuid.uuid4())
            repair_call_id = str(uuid.uuid4())
            record_action(
                repair_step_id,
                "running",
                "Planner 修正计划格式",
                "Planner",
                "根据校验错误重新生成符合 Agent 任务结构的计划。",
                model=planner_label,
                details={"validation_error": str(first_error), "call_id": repair_call_id},
            )
            repair_prompt = (
                f"{prompt}\n\n"
                "The previous plan was rejected by validation. "
                f"Validation error: {str(first_error)[:500]}\n"
                "Return a corrected JSON plan. Only use operation "
                "'add_static_javadoc' for a Java file with a static method target; "
                "otherwise omit operation and method."
            )
            try:
                corrected_response, repair_usage = call_model(
                    role="planner-repair",
                    model=planner_model,
                    provider=planner_provider,
                    model_name=planner_model_name,
                    system=PLANNER_SYSTEM,
                    prompt=repair_prompt,
                    step_id=repair_step_id,
                    call_id=repair_call_id,
                )
                tasks = _validate_plan(
                    corrected_response, root, state["task_text"], focus_file
                )
            except Exception as repair_error:
                record_action(
                    repair_step_id,
                    "failed",
                    "Planner 修正计划格式",
                    "Planner",
                    f"修正后的计划仍未通过校验：{repair_error}",
                    model=planner_label,
                    details={
                        "error": str(repair_error),
                        "first_error": str(first_error),
                        "call_id": repair_call_id,
                    },
                )
                tasks = (
                    _infer_static_javadoc_plan(root, state["task_text"])
                    if isinstance(repair_error, ValueError)
                    else []
                )
                if not tasks:
                    record_action(
                        step_id,
                        "failed",
                        "Planner 分析并制定计划",
                        "Planner",
                        f"Planner 返回的计划无效：{repair_error}",
                        model=planner_label,
                        details={
                            "error": str(repair_error),
                            "first_error": str(first_error),
                            "call_id": call_id,
                        },
                    )
                    raise
                log.write("plan_recovered", task_count=len(tasks))
            else:
                record_action(
                    repair_step_id,
                    "completed",
                    "Planner 修正计划格式",
                    "Planner",
                    "修正后的计划已通过文件、符号和操作校验。",
                    model=planner_label,
                    details={
                        "task_count": len(tasks),
                        "call_id": repair_call_id,
                        "tokens": repair_usage["total_tokens"],
                        "usage": repair_usage,
                    },
                )
        if not tasks:
            record_action(
                step_id,
                "failed",
                "Planner 分析并制定计划",
                "Planner",
                "Planner 没有提供可执行任务。",
                model=planner_label,
                details={"error": "The plan contains no executable tasks"},
            )
            raise ValueError("Planner returned no executable tasks")
        log.write("plan_created", task_count=len(tasks))
        record_action(
            step_id,
            "completed",
            "Planner 分析并制定计划",
            "Planner",
            "计划已验证，后续由 Coder 按顺序逐项实施。",
            model=planner_label,
            details={
                "tasks": tasks,
                "task_count": len(tasks),
                "call_id": call_id,
                "tokens": planner_usage["total_tokens"],
                "usage": planner_usage,
            },
        )
        return {"plan": tasks, "current_task": 0}

    def implement_next(state: AgentState) -> dict[str, Any]:
        check_cancelled()
        index = state["current_task"]
        planned = state["plan"][index]
        path = Path(planned["file"])
        pending = dict(state.get("pending_files", {}))
        original = pending.get(str(path))
        if original is None:
            with path.open("r", encoding="utf-8", newline="") as source_file:
                original = source_file.read()
        is_java = path.suffix.lower() == ".java"
        slice_step_id = make_step_id("slice_step")
        slice_title = f"切片目标代码：{planned['relative_file']} / {planned['symbol']}"
        record_action(
            slice_step_id,
            "running",
            slice_title,
            "Agent",
            "从目标文件提取 Planner 指定的符号及其必要上下文。",
            details={
                "file": planned["relative_file"],
                "symbol": planned["symbol"],
                "task_index": index + 1,
                "task_count": len(state["plan"]),
            },
        )
        if planned.get("operation") == "add_static_javadoc":
            method_slice = extract_java_static_method(
                original,
                planned["symbol"],
                planned["method"],
                str(path),
            )
            if task_concurrency > 1:
                prefetch_batch: list[tuple[dict[str, Any], Any]] = []
                for offset in range(index, min(len(state["plan"]), index + task_concurrency)):
                    candidate = state["plan"][offset]
                    if (
                        candidate.get("operation") != "add_static_javadoc"
                        or candidate.get("file") != planned["file"]
                    ):
                        continue
                    key = (str(path), candidate["method"])
                    if key in prefetched_docs:
                        continue
                    try:
                        candidate_slice = extract_java_static_method(
                            original,
                            candidate["symbol"],
                            candidate["method"],
                            str(path),
                        )
                    except ValueError:
                        continue
                    if _has_usage_example(candidate_slice.javadoc or ""):
                        continue
                    prefetch_batch.append((candidate, candidate_slice))
                if len(prefetch_batch) > 1:
                    with ThreadPoolExecutor(
                        max_workers=min(task_concurrency, len(prefetch_batch))
                    ) as pool:
                        generated = list(
                            pool.map(
                                lambda item: generate_javadoc_comment(item[0], item[1]),
                                prefetch_batch,
                            )
                        )
                    for (candidate, _slice), comment_text in zip(prefetch_batch, generated):
                        if comment_text:
                            prefetched_docs[(str(path), candidate["method"])] = comment_text
            cached_comment = prefetched_docs.pop(
                (str(path), planned["method"]), ""
            )
            if _has_usage_example(method_slice.javadoc or ""):
                log.write(
                    "task_skipped",
                    file=planned["relative_file"],
                    method=planned["method"],
                    reason="already_documented",
                )
                record_action(
                    slice_step_id,
                    "completed",
                    slice_title,
                    "Agent",
                    "目标方法已有用法示例，跳过重复修改。",
                    details={"file": planned["relative_file"], "method": planned["method"]},
                )
                return {"current_task": index + 1}
            record_action(
                slice_step_id,
                "completed",
                slice_title,
                "Agent",
                "已提取目标 Java 静态方法及导入信息。",
                details={"file": planned["relative_file"], "method": planned["method"]},
            )
            doc_prompt = (
                f"Task: {planned['instruction']}\n"
                f"File: {planned['relative_file']}\n"
                f"Containing type: {planned['symbol']}\n"
                f"Static method: {planned['method']}\n"
                f"Available imports:\n{method_slice.imports or '(none)'}\n\n"
                f"Method source:\n{method_slice.source}"
            )
            coder_label = f"{coder_provider}:{coder_model_name}"
            coder_step_id = make_step_id("write_javadoc")
            doc_attempts = _step_attempts()
            doc_attempt_prompt = doc_prompt
            comment = cached_comment or ""
            doc_usage: dict[str, Any] | None = None
            doc_attempt_durations: list[int] = []
            doc_call_id = ""
            for doc_attempt in range(1, doc_attempts + 1):
                if comment:
                    break
                doc_call_id = str(uuid.uuid4())
                doc_attempt_started = time.perf_counter()
                record_action(
                    coder_step_id,
                    "running",
                    f"Coder 编写 {planned['method']} 的 JavaDoc"
                    + (f"（第 {doc_attempt}/{doc_attempts} 次尝试）" if doc_attempt > 1 else ""),
                    "Coder",
                    "根据方法签名和上下文生成简洁注释与用法示例。"
                    if doc_attempt == 1
                    else "上一次返回未通过校验，已把校验错误反馈给模型并自动重试。",
                    model=coder_label,
                    details={
                        "file": planned["relative_file"],
                        "symbol": planned["symbol"],
                        "method": planned["method"],
                        "task_index": index + 1,
                        "attempt": doc_attempt,
                        "attempts": doc_attempts,
                        "attempt_durations": list(doc_attempt_durations),
                        "call_id": doc_call_id,
                    },
                )
                try:
                    response, doc_usage = call_model(
                        role="coder",
                        model=coder_model,
                        provider=coder_provider,
                        model_name=coder_model_name,
                        system=JAVA_DOC_CODER_SYSTEM,
                        prompt=doc_attempt_prompt,
                        step_id=coder_step_id,
                        call_id=doc_call_id,
                    )
                    comment = _ensure_usage_example(
                        _comment_from_response(response),
                        planned["symbol"],
                        method_slice,
                    )
                    doc_attempt_durations.append(
                        int((time.perf_counter() - doc_attempt_started) * 1000)
                    )
                    break
                except Exception as exc:
                    doc_attempt_durations.append(
                        int((time.perf_counter() - doc_attempt_started) * 1000)
                    )
                    if doc_attempt >= doc_attempts:
                        record_action(
                            coder_step_id,
                            "failed",
                            f"Coder 编写 {planned['method']} 的 JavaDoc",
                            "Coder",
                            f"模型返回内容未通过校验，已重试 {doc_attempts} 次仍失败：{exc}",
                            model=coder_label,
                            details={
                                "file": planned["relative_file"],
                                "method": planned["method"],
                                "error": str(exc),
                                "attempt": doc_attempt,
                                "attempts": doc_attempts,
                                "attempt_durations": list(doc_attempt_durations),
                                "call_id": doc_call_id,
                            },
                        )
                        raise ValueError(
                            "模型返回内容未通过校验（尝试 "
                            f"{doc_attempts} 次）：{exc}"
                        ) from exc
                    doc_attempt_prompt = (
                        doc_prompt
                        + "\n\nYour previous response was rejected.\n"
                        + f"Validation error: {str(exc)[:500]}\n"
                        + 'Return ONLY a JSON object: {"comment": "/** ... */"} '
                        + "containing a short JavaDoc with an Example: line."
                    )
            if not comment:
                raise ValueError("Coder did not return a usable JavaDoc comment")
            newline = "\r\n" if "\r\n" in original else "\n"
            formatted_comment = _format_javadoc(
                comment, method_slice.indentation, newline
            )
            if method_slice.javadoc_start is not None:
                comment_line_start = original.rfind(
                    "\n", 0, method_slice.javadoc_start
                ) + 1
                comment_end = method_slice.javadoc_end
                if original.startswith(newline, comment_end):
                    comment_end += len(newline)
                updated = (
                    original[:comment_line_start]
                    + formatted_comment
                    + original[comment_end:]
                )
            else:
                updated = (
                    original[: method_slice.insertion_offset]
                    + formatted_comment
                    + original[method_slice.insertion_offset :]
                )
            check_java_structure(updated, str(path))
            pending[str(path)] = updated
            original_files.setdefault(str(path), original)
            log.write(
                "task_documented",
                file=planned["relative_file"],
                method=planned["method"],
            )
            record_action(
                coder_step_id,
                "completed",
                f"Coder 编写 {planned['method']} 的 JavaDoc",
                "Coder",
                "JavaDoc 已生成并通过 Java 结构检查，暂存等待统一验证。",
                model=coder_label,
                details={
                    "file": planned["relative_file"],
                    "method": planned["method"],
                    "call_id": doc_call_id,
                    "attempt": doc_attempt,
                    "attempts": doc_attempts,
                    "attempt_durations": list(doc_attempt_durations),
                    "tokens": (doc_usage or {}).get("total_tokens", 0),
                    "usage": doc_usage or {},
                },
            )
            return {"pending_files": pending, "current_task": index + 1}

        try:
            if is_java:
                code_slice = extract_java_class(
                    original, planned["symbol"], str(path)
                )
            else:
                code_slice = extract_symbol(
                    original, planned["symbol"], str(path)
                )
        except Exception as exc:
            record_action(
                slice_step_id,
                "failed",
                slice_title,
                "Agent",
                "提取目标符号失败。",
                details={"file": planned["relative_file"], "error": str(exc)},
            )
            raise
        record_action(
            slice_step_id,
            "completed",
            slice_title,
            "Agent",
            "目标符号已提取，Coder 只会收到该定义及必要导入。",
            details={
                "file": planned["relative_file"],
                "symbol": planned["symbol"],
                "source_characters": len(code_slice.source),
            },
        )
        prompt = (
            f"Task {index + 1}/{len(state['plan'])}: {planned['instruction']}\n"
            f"File: {planned['relative_file']}\n"
            f"Available imports:\n{code_slice.imports or '(none)'}\n\n"
            f"Target source (replace this definition only):\n{code_slice.source}"
        )
        coder_system = JAVA_CODER_SYSTEM if is_java else PYTHON_CODER_SYSTEM
        coder_label = f"{coder_provider}:{coder_model_name}"
        coder_step_id = make_step_id("implement_task")
        attempts = _step_attempts()
        attempt_prompt = prompt
        replacement = ""
        coder_usage: dict[str, Any] | None = None
        attempt_durations: list[int] = []
        for attempt in range(1, attempts + 1):
            coder_call_id = str(uuid.uuid4())
            attempt_started = time.perf_counter()
            title = f"Coder 实施任务：{planned['relative_file']}"
            record_action(
                coder_step_id,
                "running",
                title if attempt == 1 else f"{title}（第 {attempt}/{attempts} 次尝试）",
                "Coder",
                "根据已切片的目标代码实现 Planner 指定的修改，并返回单一定义的替换内容。"
                if attempt == 1
                else "上一次返回未通过校验，已把校验错误反馈给模型并自动重试。",
                model=coder_label,
                details={
                    "file": planned["relative_file"],
                    "symbol": planned["symbol"],
                    "instruction": planned["instruction"],
                    "task_index": index + 1,
                    "task_count": len(state["plan"]),
                    "attempt": attempt,
                    "attempts": attempts,
                    "attempt_durations": list(attempt_durations),
                    "call_id": coder_call_id,
                },
            )
            try:
                response, coder_usage = call_model(
                    role="coder",
                    model=coder_model,
                    provider=coder_provider,
                    model_name=coder_model_name,
                    system=coder_system,
                    prompt=attempt_prompt,
                    step_id=coder_step_id,
                    call_id=coder_call_id,
                )
                result = _json_object(response)
                replacement = result.get("replacement")
                if not isinstance(replacement, str) or not replacement.strip():
                    raise ValueError("Coder response needs a non-empty replacement")
                replacement = _validate_replacement(
                    replacement, planned["symbol"], path.suffix.lower()
                )
                attempt_durations.append(
                    int((time.perf_counter() - attempt_started) * 1000)
                )
                break
            except Exception as exc:
                attempt_durations.append(
                    int((time.perf_counter() - attempt_started) * 1000)
                )
                if attempt >= attempts:
                    record_action(
                        coder_step_id,
                        "failed",
                        title,
                        "Coder",
                        f"模型返回内容未通过校验，已重试 {attempts} 次仍失败：{exc}",
                        model=coder_label,
                        details={
                            "file": planned["relative_file"],
                            "symbol": planned["symbol"],
                            "error": str(exc),
                            "attempt": attempt,
                            "attempts": attempts,
                            "attempt_durations": list(attempt_durations),
                            "call_id": coder_call_id,
                        },
                    )
                    raise ValueError(
                        f"模型返回内容未通过校验（尝试 {attempts} 次）：{exc}"
                    ) from exc
                attempt_prompt = (
                    prompt
                    + "\n\nYour previous response was rejected by validation.\n"
                    + f"Validation error: {str(exc)[:500]}\n"
                    + 'Return ONLY a JSON object: {"replacement": "complete replacement '
                    + 'source for the target definition"} with no markdown fences.'
                )
        if not replacement:
            raise ValueError("Coder did not return a usable replacement")

        if original.count(code_slice.source) != 1:
            raise ValueError(
                f"Target source is not unique in {planned['relative_file']}"
            )
        pending[str(path)] = original.replace(code_slice.source, replacement, 1)
        original_files.setdefault(str(path), original)
        log.write(
            "task_implemented",
            index=index + 1,
            file=planned["relative_file"],
            symbol=planned["symbol"],
        )
        record_action(
            coder_step_id,
            "completed",
            f"Coder 实施任务：{planned['relative_file']}",
            "Coder",
            "替换内容通过定义完整性校验，已暂存，尚未写入工作区。",
            model=coder_label,
            details={
                "file": planned["relative_file"],
                "symbol": planned["symbol"],
                "replacement_characters": len(replacement),
                "call_id": coder_call_id,
                "attempt": attempt,
                "attempts": attempts,
                "attempt_durations": list(attempt_durations),
                "tokens": (coder_usage or {}).get("total_tokens", 0),
                "usage": coder_usage or {},
            },
        )
        return {"pending_files": pending, "current_task": index + 1}


    def implement_tasks(state: AgentState) -> dict[str, Any]:
        """Run the whole plan with dependency-aware, bounded concurrency."""
        check_cancelled()
        plan = state["plan"]
        logger.info(
            "implement_tasks start: tasks=%d concurrency=%d",
            len(plan),
            task_concurrency,
        )
        record_action(
            make_step_id("slice_step"),
            "completed",
            "切片",
            "Coder",
            f"已为 {len(plan)} 个任务准备源码切片，开始并行执行 Coder。",
        )
        pending = dict(state.get("pending_files", {}))
        id_to_index = {}
        for position, task in enumerate(plan):
            task_id = task.get("task_id")
            if task_id:
                id_to_index[task_id] = position

        def deps_of(task: dict[str, Any]) -> list[int]:
            return [
                id_to_index[value]
                for value in task.get("depends_on", [])
                if value in id_to_index
            ]

        def content_of(task: dict[str, Any]) -> str:
            filename = task["file"]
            if filename in pending:
                return pending[filename]
            return Path(filename).read_text(encoding="utf-8")

        def run_symbol_task(task: dict[str, Any], content: str) -> dict[str, Any]:
            path = Path(task["file"])
            is_java = path.suffix.lower() == ".java"
            if is_java:
                code_slice = extract_java_class(content, task["symbol"], str(path))
            elif "." in task["symbol"]:
                class_name, method_name = task["symbol"].split(".", 1)
                code_slice = extract_method(
                    content,
                    class_name,
                    method_name,
                    _python_method_line(content, task["symbol"]),
                    str(path),
                )
            else:
                code_slice = extract_symbol(content, task["symbol"], str(path))
            prompt = (
                f"Task: {task['instruction']}\n"
                f"File: {task['relative_file']}\n"
                f"Available imports:\n{code_slice.imports or '(none)'}\n\n"
                f"Target source (replace this definition only):\n{code_slice.source}"
            )
            system = JAVA_CODER_SYSTEM if is_java else PYTHON_CODER_SYSTEM
            attempts = _step_attempts()
            attempt_prompt = prompt
            last_error: Exception | None = None
            usage: dict[str, Any] | None = None
            call_id = ""
            for _attempt in range(1, attempts + 1):
                call_id = str(uuid.uuid4())
                try:
                    response, usage = call_model(
                        role="coder",
                        model=create_model(
                            coder_model_name, provider=coder_provider
                        ),
                        provider=coder_provider,
                        model_name=coder_model_name,
                        system=system,
                        prompt=attempt_prompt,
                        step_id=make_step_id("implement_task"),
                        call_id=call_id,
                    )
                    try:
                        result = _json_object(response)
                    except Exception:
                        salvaged = _replacement_from_malformed_json(response)
                        if not salvaged:
                            raise
                        result = {"replacement": salvaged}
                    replacement = result.get("replacement")
                    if not isinstance(replacement, str) or not replacement.strip():
                        raise ValueError("Coder response needs a non-empty replacement")
                    replacement = _validate_replacement(
                        replacement, task["symbol"], path.suffix.lower()
                    )
                    return {
                        "status": "ok",
                        "kind": "replace",
                        "old": code_slice.source,
                        "new": replacement,
                        "usage": usage,
                        "call_id": call_id,
                        "prompt": prompt,
                        "system": system,
                    }
                except Exception as exc:
                    last_error = exc
                    attempt_prompt = (
                        prompt
                        + "\n\nYour previous response was rejected.\n"
                        + f"Validation error: {str(exc)[:500]}\n"
                        + 'Return ONLY a JSON object: {"replacement": "complete replacement '
                        + 'source for the target definition"} with no markdown fences.'
                    )
            return {
                "status": "error",
                "error": f"模型返回内容未通过校验（尝试 {attempts} 次）：{last_error}",
                "prompt": attempt_prompt,
                "system": system,
                "call_id": call_id,
            }

        def run_doc_task(task: dict[str, Any], content: str) -> dict[str, Any]:
            path = Path(task["file"])
            method_slice = extract_java_static_method(
                content, task["symbol"], task["method"], str(path)
            )
            if _has_usage_example(method_slice.javadoc or ""):
                return {"status": "skip"}
            try:
                comment = generate_javadoc_comment(task, method_slice)
                return {
                    "status": "ok",
                    "kind": "doc",
                    "comment": comment,
                    "prompt": (
                        f"Task: {task['instruction']}\n"
                        f"File: {task['relative_file']}\n"
                        f"Containing type: {task['symbol']}\n"
                        f"Static method: {task['method']}\n"
                        f"Method source:\n{method_slice.source}"
                    ),
                    "system": JAVA_DOC_CODER_SYSTEM,
                }
            except Exception as exc:
                return {"status": "error", "error": str(exc)}

        def run_task(task: dict[str, Any], content: str) -> dict[str, Any]:
            if task.get("operation") == "add_static_javadoc":
                return run_doc_task(task, content)
            return run_symbol_task(task, content)

        def task_diff(old: str, new: str) -> str:
            import difflib

            diff = list(
                difflib.unified_diff(
                    old.splitlines(),
                    new.splitlines(),
                    fromfile="before",
                    tofile="after",
                    lineterm="",
                )
            )
            text_diff = "\n".join(diff)
            return text_diff[:6000]

        def line_range(content: str, snippet: str) -> tuple[int | None, int | None]:
            offset = content.find(snippet)
            if offset < 0:
                return None, None
            start_line = content.count("\n", 0, offset) + 1
            return start_line, start_line + snippet.count("\n")

        done: set[int] = set()
        skipped: set[int] = set()
        failed: set[int] = set()
        failures: list[str] = []

        while len(done) + len(skipped) + len(failed) < len(plan):
            check_cancelled()
            ready = [
                position
                for position, task in enumerate(plan)
                if position not in done
                and position not in skipped
                and position not in failed
                and all(
                    dependency in done or dependency in skipped
                    for dependency in deps_of(task)
                )
                and not any(
                    dependency in failed for dependency in deps_of(task)
                )
            ]
            if not ready:
                for position, task in enumerate(plan):
                    if position in done or position in skipped or position in failed:
                        continue
                    if any(dependency in failed for dependency in deps_of(task)):
                        failed.add(position)
                        failures.append(task["relative_file"])
                        record_action(
                            make_step_id("implement_task"),
                            "failed",
                            f"依赖失败，跳过：{task.get('task_id', task['relative_file'])}",
                            "Agent",
                            "上游任务失败，已跳过该任务。",
                            details={"file": task["relative_file"]},
                        )
                break

            batch: list[int] = []
            batch_files: set[str] = set()
            for position in ready:
                task = plan[position]
                same_file = task["file"] in batch_files
                if same_file:
                    # Only JavaDoc tasks may generate in parallel on one file.
                    if task.get("operation") != "add_static_javadoc":
                        continue
                batch.append(position)
                batch_files.add(task["file"])
                if len(batch) >= max(1, task_concurrency):
                    break

            task_step_ids = {
                position: make_step_id("implement_task") for position in batch
            }
            for position in sorted(batch):
                task = plan[position]
                task_label = task.get("method") or task["symbol"]
                record_action(
                    task_step_ids[position],
                    "running",
                    f"Coder 实施任务：{task['relative_file']} / {task_label}",
                    "Coder",
                    "正在调用模型生成修改…",
                    model=f"{coder_provider}:{coder_model_name}",
                    details={
                        "file": task["relative_file"],
                        "symbol": task["symbol"],
                        "method": task.get("method"),
                        "task_id": task.get("task_id"),
                        "instruction": task.get("instruction"),
                        "operation": task.get("operation"),
                    },
                )
            snapshots = {
                plan[position]["file"]: content_of(plan[position]) for position in batch
            }
            results: dict[int, dict[str, Any]] = {}
            if len(batch) == 1:
                position = batch[0]
                results[position] = run_task(plan[position], snapshots[plan[position]["file"]])
            else:
                logger.info(
                    "Dispatching Coder batch: %d task(s) -> %s",
                    len(batch),
                    [plan[position].get("symbol") for position in batch],
                )
                with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                    futures = {
                        pool.submit(run_task, plan[position], snapshots[plan[position]["file"]]): position
                        for position in batch
                    }
                    for future in as_completed(futures):
                        position = futures[future]
                        results[position] = future.result()

            for position in sorted(batch):
                task = plan[position]
                logger.info(
                    "Coder task %s: %s/%s",
                    (results.get(position) or {}).get("status", "?"),
                    task.get("relative_file"),
                    task.get("method") or task.get("symbol"),
                )
                result = results.get(position, {"status": "error", "error": "no result"})
                task_label = task.get("method") or task["symbol"]
                if result["status"] == "skip":
                    skipped.add(position)
                    record_action(
                        task_step_ids[position],
                        "completed",
                        f"跳过：{task['relative_file']} / {task_label}",
                        "Coder",
                        "目标位置已有文档，跳过重复修改。",
                        details={
                            "file": task["relative_file"],
                            "symbol": task["symbol"],
                            "method": task.get("method"),
                            "task_id": task.get("task_id"),
                        },
                    )
                    continue
                if result["status"] == "error":
                    failed.add(position)
                    failures.append(task["relative_file"])
                    record_action(
                        task_step_ids[position],
                        "failed",
                        f"Coder 实施任务：{task['relative_file']} / {task_label}",
                        "Coder",
                        str(result.get("error") or "任务失败"),
                        details={
                            "file": task["relative_file"],
                            "symbol": task["symbol"],
                            "method": task.get("method"),
                            "task_id": task.get("task_id"),
                            "instruction": task.get("instruction"),
                            "operation": task.get("operation"),
                            "call_id": result.get("call_id"),
                            "context": (
                                (result.get("system") or "")
                                + "\n\n"
                                + (result.get("prompt") or "")
                            ).strip(),
                            "error": str(result.get("error") or "任务失败"),
                        },
                    )
                    continue
                current = content_of(task)
                slice_start: int | None = None
                slice_end: int | None = None
                task_diff_text = ""
                try:
                    if result["kind"] == "replace":
                        if current.count(result["old"]) != 1:
                            raise ValueError("目标源码在文件中不唯一，无法安全替换")
                        slice_start, slice_end = line_range(current, result["old"])
                        task_diff_text = task_diff(result["old"], result["new"])
                        updated = current.replace(result["old"], result["new"], 1)
                        if task["file"].casefold().endswith(".java"):
                            check_java_structure(updated, task["file"])
                        else:
                            check_syntax(updated, task["file"])
                        pending[task["file"]] = updated
                    else:
                        method_slice = extract_java_static_method(
                            current, task["symbol"], task["method"], task["file"]
                        )
                        slice_start, slice_end = line_range(current, method_slice.source)
                        newline = "\r\n" if "\r\n" in current else "\n"
                        formatted = _format_javadoc(
                            result["comment"], method_slice.indentation, newline
                        )
                        if method_slice.javadoc_start is not None:
                            start = current.rfind("\n", 0, method_slice.javadoc_start) + 1
                            end = method_slice.javadoc_end
                            if current.startswith(newline, end):
                                end += len(newline)
                            updated = current[:start] + formatted + current[end:]
                        else:
                            updated = (
                                current[: method_slice.insertion_offset]
                                + formatted
                                + current[method_slice.insertion_offset :]
                            )
                        check_java_structure(updated, task["file"])
                        task_diff_text = task_diff(current, updated)
                        pending[task["file"]] = updated
                    done.add(position)
                    record_action(
                        task_step_ids[position],
                        "completed",
                        f"Coder 实施任务：{task['relative_file']} / {task_label}",
                        "Coder",
                        "任务修改已暂存，等待统一写入。",
                        details={
                            "file": task["relative_file"],
                            "symbol": task["symbol"],
                            "method": task.get("method"),
                            "task_id": task.get("task_id"),
                            "slice_start_line": slice_start,
                            "slice_end_line": slice_end,
                            "diff": task_diff_text,
                            "instruction": task.get("instruction"),
                            "operation": task.get("operation"),
                            "call_id": result.get("call_id"),
                            "context": (
                                (result.get("system") or "")
                                + "\n\n"
                                + (result.get("prompt") or "")
                            ).strip(),
                        },
                    )
                except Exception as exc:
                    failed.add(position)
                    failures.append(task["relative_file"])
                    record_action(
                        task_step_ids[position],
                        "failed",
                        f"Coder 实施任务：{task['relative_file']} / {task_label}",
                        "Coder",
                        f"暂存修改失败：{exc}",
                        details={
                            "file": task["relative_file"],
                            "symbol": task["symbol"],
                            "task_id": task.get("task_id"),
                            "error": str(exc),
                        },
                    )

        changed = sorted(pending)
        summary = (
            f"已完成 {len(done)} 个任务，失败 {len(failed)} 个，跳过 {len(skipped)} 个。"
        )
        record_action(
            make_step_id("implement_task"),
            "completed" if not failures else "failed",
            "计划执行完成",
            "Agent",
            summary,
            details={
                "completed_tasks": len(done),
                "failed_tasks": len(failed),
                "skipped_tasks": len(skipped),
                "changed_files": changed,
            },
        )
        if failures:
            logger.warning(
                "implement_tasks finished with failures: %s",
                failures[:10],
            )
        return {
            "pending_files": pending,
            "changed_files": changed if dry_run else [],
            "current_task": len(plan),
            "history": [summary],
        }

    def validate_changes(state: AgentState) -> dict[str, Any]:
        check_cancelled()
        pending_files = state.get("pending_files", {})
        for filename, content in pending_files.items():
            path = Path(filename)
            step_id = make_step_id("validate")
            record_action(
                step_id,
                "running",
                f"语法检查：{path.name}",
                "Agent",
                "检查暂存文件的语法/结构，全部通过前不会写入文件。",
                details={"file": path.relative_to(root).as_posix()},
            )
            try:
                if path.suffix.lower() == ".java":
                    check_java_structure(content, filename)
                else:
                    check_syntax(content, filename)
            except Exception as exc:
                record_action(
                    step_id,
                    "failed",
                    f"语法检查：{path.name}",
                    "Agent",
                    "文件语法或结构检查失败，变更未应用。",
                    details={"file": path.relative_to(root).as_posix(), "error": str(exc)},
                )
                raise
            record_action(
                step_id,
                "completed",
                f"语法检查：{path.name}",
                "Agent",
                "文件检查通过。",
                details={"file": path.relative_to(root).as_posix()},
            )
        log.write(
            "syntax_checked",
            file_count=len(pending_files),
            status="valid",
        )
        return {}

    def apply_changes(state: AgentState) -> dict[str, Any]:
        check_cancelled()
        pending = state.get("pending_files", {})
        for filename, content in pending.items():
            path = Path(filename)
            step_id = make_step_id("apply_changes")
            relative_file = path.relative_to(root).as_posix()
            change = (
                _build_file_change(
                    relative_file,
                    original_files.get(filename, ""),
                    content,
                )
                if on_file_change is not None
                else None
            )
            record_action(
                step_id,
                "running",
                f"写入文件：{relative_file}",
                "Agent",
                "原子写入已通过语法检查的变更。",
                details={"file": relative_file},
            )
            try:
                _atomic_write(path, content)
            except Exception as exc:
                record_action(
                    step_id,
                    "failed",
                    f"写入文件：{relative_file}",
                    "Agent",
                    "原子写入失败。",
                    details={"file": relative_file, "error": str(exc)},
                )
                raise
            if change and change["hunks"]:
                on_file_change(change)
            record_action(
                step_id,
                "completed",
                f"写入文件：{relative_file}",
                "Agent",
                "文件写入完成。",
                details={"file": relative_file},
            )
        changed_files = sorted(
            Path(filename).relative_to(root).as_posix() for filename in pending
        )
        build_command = os.getenv("AGENT_BUILD_COMMAND", "").strip()
        if build_command:
            build_step_id = make_step_id("build")
            record_action(
                build_step_id,
                "running",
                "构建项目",
                "Agent",
                f"运行构建命令：{build_command}",
            )
            try:
                completed = subprocess.run(
                    build_command,
                    cwd=root,
                    shell=True,
                    capture_output=True,
                    text=True,
                    timeout=600,
                )
            except subprocess.TimeoutExpired as exc:
                record_action(
                    build_step_id,
                    "failed",
                    "构建项目",
                    "Agent",
                    "构建超时（600 秒）。",
                    details={"error": str(exc)},
                )
                raise RuntimeError("构建超时（600 秒）") from exc
            if completed.returncode != 0:
                output = ((completed.stdout or "") + (completed.stderr or "")).strip()
                record_action(
                    build_step_id,
                    "failed",
                    "构建项目",
                    "Agent",
                    f"构建失败（退出码 {completed.returncode}）。",
                    details={"error": output[-2000:]},
                )
                raise RuntimeError(f"构建失败（退出码 {completed.returncode}）：{output[-2000:]}")
            record_action(
                build_step_id,
                "completed",
                "构建项目",
                "Agent",
                "构建命令执行成功。",
            )
        logger.info(
            "run_agent success: thread=%s changed=%d files=%s",
            thread_id,
            len(changed_files),
            changed_files[:10],
        )
        log.write("run_succeeded", changed_files=changed_files)
        record_action(
            str(uuid.uuid4()),
            "completed",
            "任务完成",
            "Agent",
            "计划中的所有修改均已验证并应用。",
            details={"changed_files": changed_files},
        )
        return {
            "changed_files": changed_files,
            "history": [f"completed: {', '.join(changed_files)}"],
        }

    def route_after_plan(state: AgentState) -> str:
        # A read-only request is fully answered by the Planner node; skip editing nodes.
        if not state.get("plan"):
            return END
        if plan_only:
            return END
        return "implement_tasks"

    def route_after_implementation(state: AgentState) -> str:
        if state["current_task"] < len(state["plan"]):
            return "implement_next"
        return "validate_changes"

    builder = StateGraph(AgentState)
    builder.add_node("index_repository", index_repository)
    builder.add_node("create_plan", create_plan)
    builder.add_node("implement_tasks", implement_tasks)
    builder.add_node("validate_changes", validate_changes)
    builder.add_node("apply_changes", apply_changes)
    builder.add_edge(START, "index_repository")
    builder.add_edge("index_repository", "create_plan")
    builder.add_conditional_edges(
        "create_plan",
        route_after_plan,
        {
            "implement_tasks": "implement_tasks",
            END: END,
        },
    )
    builder.add_edge("implement_tasks", "validate_changes")
    def route_after_validation(state: AgentState) -> str:
        if dry_run:
            return END
        return "apply_changes"

    builder.add_conditional_edges(
        "validate_changes",
        route_after_validation,
        {END: END, "apply_changes": "apply_changes"},
    )
    builder.add_edge("apply_changes", END)
    return builder.compile(checkpointer=checkpointer)


def run_agent(
    root: Path,
    task_text: str,
    log: EventLog,
    thread_id: str,
    planner_model_name: str | None = None,
    coder_model_name: str | None = None,
    planner_provider: str = "deepseek",
    coder_provider: str = "ollama",
    on_file_change: Callable[[dict[str, Any]], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    on_llm_call: Callable[[dict[str, Any]], None] | None = None,
    state_dir: Path | None = None,
    on_answer: Callable[[str], None] | None = None,
    task_concurrency: int = 3,
    dry_run: bool = False,
    resume_plan: list[dict[str, Any]] | None = None,
    focus_file: str | None = None,
    plan_only: bool = False,
) -> list[str]:
    planner_model_name = (
        _model_name_from_env("OLLAMA_PLANNER_MODEL", DEFAULT_PLANNER_MODEL)
        if planner_model_name is None
        else _normalize_model_name(planner_model_name)
    )
    coder_model_name = (
        _model_name_from_env("OLLAMA_CODER_MODEL", DEFAULT_CODER_MODEL)
        if coder_model_name is None
        else _normalize_model_name(coder_model_name)
    )
    if not planner_model_name or not coder_model_name:
        raise ValueError("Planner and coder model names cannot be empty")
    planner_provider = (planner_provider or "ollama").strip().lower()
    coder_provider = (coder_provider or "ollama").strip().lower()
    for role, provider in (("planner", planner_provider), ("coder", coder_provider)):
        if provider not in {"ollama", "deepseek"}:
            raise ValueError(f"Unsupported {role} model provider: {provider}")

    root = root.resolve()
    log.write(
        "run_started",
        repository=str(root),
        thread_id=thread_id,
        planner_provider=planner_provider,
        planner_model=planner_model_name,
        coder_provider=coder_provider,
        coder_model=coder_model_name,
        request=task_text,
    )
    initialization_step_id = make_step_id("initialize")
    log.write(
        "action_step",
        step_id=initialization_step_id,
        status="running",
        title="初始化模型与会话",
        actor="Agent",
        action="按配置创建 Planner 和 Coder 客户端，并准备会话检查点。",
        model=None,
        details={
            "planner": f"{planner_provider}:{planner_model_name}",
            "coder": f"{coder_provider}:{coder_model_name}",
        },
    )
    try:
        try:
            planner_model = create_model(
                planner_model_name, provider=planner_provider
            )
            coder_model = create_model(coder_model_name, provider=coder_provider)
            logger.info(
                "run_agent start: thread=%s dry_run=%s plan_only=%s focus=%s "
                "planner=%s/%s coder=%s/%s concurrency=%d task=%r",
                thread_id,
                dry_run,
                plan_only,
                focus_file,
                planner_provider,
                planner_model_name,
                coder_provider,
                coder_model_name,
                task_concurrency,
                task_text[:160],
            )
            state_root = (
                Path(state_dir).expanduser().resolve()
                if state_dir is not None
                else root / ".al_ai"
            )
            state_root.mkdir(parents=True, exist_ok=True)
            checkpoint_path = state_root / "agent_sessions.sqlite3"
        except Exception as exc:
            log.write(
                "action_step",
                step_id=initialization_step_id,
                status="failed",
                title="初始化模型与会话",
                actor="Agent",
                action="模型客户端或会话检查点初始化失败。",
                model=None,
                details={"error": str(exc)},
            )
            raise
        log.write(
            "action_step",
            step_id=initialization_step_id,
            status="completed",
            title="初始化模型与会话",
            actor="Agent",
            action="Planner、Coder 和会话检查点已就绪。",
            model=None,
            details={
                "planner": f"{planner_provider}:{planner_model_name}",
                "coder": f"{coder_provider}:{coder_model_name}",
            },
        )
        with SqliteSaver.from_conn_string(str(checkpoint_path)) as checkpointer:
            graph = build_graph(
                root,
                planner_model,
                coder_model,
                log,
                checkpointer,
                planner_provider=planner_provider,
                planner_model_name=planner_model_name,
                coder_model_name=coder_model_name,
                coder_provider=coder_provider,
                on_file_change=on_file_change,
                should_cancel=should_cancel,
                on_llm_call=on_llm_call,
                task_concurrency=task_concurrency,
                dry_run=dry_run,
                resume_plan=resume_plan,
                focus_file=focus_file,
                plan_only=plan_only,
            )
            logger.info(
                "LangGraph invoke: thread=%s plan_only=%s dry_run=%s",
                thread_id,
                plan_only,
                dry_run,
            )
            result = graph.invoke(
                {
                    "repo_root": str(root),
                    "task_text": task_text,
                    "history": [f"request: {task_text}"],
                },
                {"configurable": {"thread_id": thread_id}},
            )
            answer = result.get("read_only_answer")
            if answer and on_answer is not None:
                on_answer(answer)
        return result["changed_files"]
    except Exception as exc:
        log.write("run_failed", error_type=type(exc).__name__, error=str(exc))
        raise


def main() -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Plan and implement a small change with local Ollama models or the "
            "DeepSeek API"
        )
    )
    parser.add_argument("--repo", type=Path, required=True, help="Target repository")
    parser.add_argument("--task", required=True, help="Requested change")
    parser.add_argument(
        "--thread-id",
        help="Persistent LangGraph session id (a new id is generated if omitted)",
    )
    parser.add_argument(
        "--planner-provider",
        choices=["ollama", "deepseek"],
        default="ollama",
        help="Where the planner model runs",
    )
    parser.add_argument(
        "--coder-provider",
        choices=["ollama", "deepseek"],
        default="ollama",
        help="Where the coder model runs",
    )
    parser.add_argument("--planner-model", help="Planner model name override")
    parser.add_argument("--coder-model", help="Coder model name override")
    parser.add_argument(
        "--log",
        type=Path,
        help="JSONL event log (default: <repo>/.al_ai/agent.jsonl)",
    )
    args = parser.parse_args()

    root = args.repo.resolve()
    if not root.is_dir():
        parser.error(f"Repository directory does not exist: {root}")
    thread_id = args.thread_id or str(uuid.uuid4())
    log_path = args.log or root / ".al_ai" / "agent.jsonl"

    with EventLog(log_path) as log:
        try:
            changed = run_agent(
                root,
                args.task,
                log,
                thread_id,
                planner_model_name=args.planner_model,
                coder_model_name=args.coder_model,
                planner_provider=args.planner_provider,
                coder_provider=args.coder_provider,
            )
        except Exception as exc:
            parser.exit(1, f"Agent failed: {exc}\n")
    print(f"Session: {thread_id}")
    print("Updated files:")
    for filename in changed:
        print(f"  {filename}")
    print(f"Event log: {log_path}")
    return 0
