import re
from pathlib import Path
from typing import Any

from .java_slicer import (
    extract_java_class,
    top_level_java_type_ranges,
    top_level_java_types,
)
from .slicer import (
    extract_method,
    extract_symbol,
    list_symbols,
    python_module_overview,
)

MAX_CONTEXT_SLICE_BYTES = 64 * 1024
MAX_CONTEXT_OVERVIEW_BYTES = 16 * 1024


def _bounded_overview(overview: str) -> str:
    encoded = overview.encode("utf-8")
    if len(encoded) <= MAX_CONTEXT_OVERVIEW_BYTES:
        return overview
    shortened = encoded[:MAX_CONTEXT_OVERVIEW_BYTES].decode("utf-8", errors="ignore")
    return f"{shortened.rstrip()}\n(overview truncated)"


def describe_file(path: str, source: str) -> dict[str, Any]:
    suffix = Path(path).suffix.casefold()
    if suffix == ".py":
        try:
            symbols = list_symbols(source, path)
            overview = python_module_overview(source, path)
        except SyntaxError as exc:
            raise ValueError(f"Unable to parse Python file {path}: {exc}") from exc
        slices = []
        for item in symbols:
            slices.append(
                {
                    "symbol": item.name,
                    "kind": item.kind,
                    "line": item.definition_line,
                    "start_line": item.start_line,
                    "end_line": item.end_line,
                }
            )
        if not slices:
            slices.append(
                {
                    "symbol": "__file__",
                    "kind": "module",
                    "line": 1,
                    "start_line": 1,
                    "end_line": len(source.splitlines()),
                }
            )
        return {
            "language": "python",
            "overview": _bounded_overview(overview),
            "slices": slices,
        }

    if suffix == ".java":
        try:
            ranges = top_level_java_type_ranges(source, path)
        except SyntaxError as exc:
            raise ValueError(f"Unable to parse Java file {path}: {exc}") from exc
        imports = [
            line
            for line in source.splitlines()
            if re.match(r"\s*(?:package|import)\s+", line)
        ]
        declarations = (
            "\n".join(f"- type {item['symbol']}" for item in ranges)
            or "- no top-level types"
        )
        overview = "\n".join(
            [
                f"Java source: {path}",
                "Package and imports:",
                *(imports or ["(none)"]),
                "Top-level types:",
                declarations,
            ]
        )
        return {
            "language": "java",
            "overview": _bounded_overview(overview),
            "slices": [
                {
                    "symbol": item["symbol"],
                    "kind": "type",
                    "line": item["start_line"],
                    "start_line": item["start_line"],
                    "end_line": item["end_line"],
                }
                for item in ranges
            ]
            or [
                {
                    "symbol": "__file__",
                    "kind": "file",
                    "line": 1,
                    "start_line": 1,
                    "end_line": len(source.splitlines()),
                }
            ],
        }

    return {
        "language": suffix.lstrip(".") or "text",
        "overview": _bounded_overview(
            f"Open file: {path}\n"
            f"File type: {suffix.lstrip('.') or 'text'}\n"
            "Use the whole-file slice below to add its contents to context."
        ),
        "slices": [
            {
                "symbol": "__file__",
                "kind": "file",
                "line": 1,
                "start_line": 1,
                "end_line": len(source.splitlines()),
            }
        ],
    }


def extract_context_slice(
    path: str, source: str, symbol: str, line: int | None
) -> str:
    suffix = Path(path).suffix.casefold()
    if symbol == "__file__" and line == 1:
        result = source
    elif suffix == ".py":
        if line is None:
            raise ValueError(f"A definition line is required for Python slice {symbol!r}")
        try:
            if "." in symbol:
                class_name, method_name = symbol.rsplit(".", 1)
                code_slice = extract_method(
                    source, class_name, method_name, line, path
                )
            else:
                code_slice = extract_symbol(
                    source, symbol, path, definition_line=line
                )
        except SyntaxError as exc:
            raise ValueError(f"Unable to parse Python file {path}: {exc}") from exc
        result = "\n\n".join(
            part for part in (code_slice.imports, code_slice.source) if part
        )
    elif suffix == ".java":
        if line is not None:
            raise ValueError(f"Java type slice {symbol!r} does not accept a line number")
        try:
            java_slice = extract_java_class(source, symbol, path)
        except SyntaxError as exc:
            raise ValueError(f"Unable to parse Java file {path}: {exc}") from exc
        result = "\n\n".join(
            part for part in (java_slice.imports, java_slice.source) if part
        )
    else:
        raise ValueError(f"Unsupported slice {symbol!r} for {path}")

    if len(result.encode("utf-8")) > MAX_CONTEXT_SLICE_BYTES:
        raise ValueError(
            f"Code slice {symbol!r} exceeds the {MAX_CONTEXT_SLICE_BYTES}-byte limit"
        )
    return result
