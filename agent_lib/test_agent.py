import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from langgraph.checkpoint.sqlite import SqliteSaver

from agent_lib.conversation import run_conversation
from agent_lib.event_log import EventLog
from agent_lib.orchestrator import (
    _repository_index,
    _model_name_from_env,
    _safe_source_file,
    _comment_from_response,
    _infer_static_javadoc_plan,
    _validate_replacement,
    _validate_plan,
    build_graph,
)
from agent_lib.java_slicer import (
    check_java_structure,
    extract_java_class,
    extract_java_static_method,
    java_static_method_names,
)
from agent_lib.slicer import extract_symbol
from agent_lib.syntax_check import check_syntax


class SlicerTests(unittest.TestCase):
    def test_extracts_decorated_definition_and_imports(self) -> None:
        source = (
            "from pathlib import Path\n\n"
            "@staticmethod\n"
            "def greet(name):\n"
            "    return f'hello {name}'\n"
        )

        result = extract_symbol(source, "greet")

        self.assertEqual(result.imports, "from pathlib import Path")
        self.assertEqual(
            result.source,
            "@staticmethod\n"
            "def greet(name):\n"
            "    return f'hello {name}'\n",
        )

    def test_missing_symbol_fails(self) -> None:
        with self.assertRaises(ValueError):
            extract_symbol("def present():\n    pass\n", "missing")

    def test_extracts_definition_from_utf8_bom_file(self) -> None:
        source = "\ufeffdef greet(name):\n    return name\n"

        result = extract_symbol(source, "greet")

        self.assertEqual(result.source, "def greet(name):\n    return name\n")
        self.assertIn("\ufeff", source)


class SyntaxCheckTests(unittest.TestCase):
    def test_accepts_valid_python(self) -> None:
        check_syntax("def answer():\n    return 42\n")

    def test_rejects_invalid_python(self) -> None:
        with self.assertRaises(SyntaxError):
            check_syntax("def answer(:\n    return 42\n")

    def test_accepts_utf8_bom(self) -> None:
        check_syntax("\ufeffdef answer():\n    return 42\n")


class JavaSlicerTests(unittest.TestCase):
    def test_extracts_class_and_ignores_braces_in_comments_and_strings(self) -> None:
        source = (
            "package demo;\n"
            "import java.util.List;\n\n"
            "// class Fake { }\n"
            "public class PlanDetailActivity {\n"
            '    String text = \"}\";\n'
            "    public static void openPlan() { /* } */ }\n"
            "}\n"
            "class Other {}\n"
        )

        result = extract_java_class(source, "PlanDetailActivity")

        self.assertIn("public class PlanDetailActivity", result.source)
        self.assertIn("static void openPlan", result.source)
        self.assertNotIn("class Other", result.source)
        self.assertEqual(result.imports, "package demo;\nimport java.util.List;")
        check_java_structure(source)

    def test_extracts_static_method_and_insertion_before_annotation(self) -> None:
        source = (
            "class Example {\n"
            "    @Deprecated\n"
            "    public static String value() {\n"
            '        return "}";\n'
            "    }\n"
            "}\n"
        )

        result = extract_java_static_method(source, "Example", "value")

        self.assertIn("public static String value()", result.source)
        self.assertEqual(result.indentation, "    ")
        self.assertTrue(
            source[result.insertion_offset :].lstrip().startswith("@Deprecated")
        )
        self.assertFalse(result.has_javadoc)

    def test_rejects_unbalanced_java_delimiters(self) -> None:
        with self.assertRaises(SyntaxError):
            check_java_structure("class Example { String s = \"{\";")

    def test_lists_only_implemented_static_methods_in_target_type(self) -> None:
        source = (
            "class Example {\n"
            "    static int value = 1;\n"
            "    public static void refresh() {}\n"
            "    static class Nested {\n"
            "        public static void nestedMethod() {}\n"
            "    }\n"
            "}\n"
        )

        self.assertEqual(java_static_method_names(source, "Example"), ["refresh"])


class RepositoryIndexTests(unittest.TestCase):
    def test_index_lists_python_symbols_and_ignores_cache_directories(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "pkg").mkdir()
            (root / "pkg" / "module.py").write_text(
                "class Parser:\n    pass\n\ndef parse():\n    pass\n",
                encoding="utf-8",
            )
            (root / "__pycache__").mkdir()
            (root / "__pycache__" / "ignored.py").write_text(
                "def ignored():\n    pass\n",
                encoding="utf-8",
            )

            index = _repository_index(root)

            self.assertIn(
                "pkg/module.py [py; top-level definitions: Parser, parse]", index
            )
            self.assertNotIn("ignored.py", index)

    def test_query_ranks_matching_java_file_and_shows_static_methods(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            java_dir = root / "src"
            java_dir.mkdir()
            (java_dir / "PlanDetailActivity.java").write_text(
                "public class PlanDetailActivity {\n"
                "    public static void openPlan() {}\n"
                "}\n",
                encoding="utf-8",
            )
            (root / "unrelated.py").write_text(
                "def helper():\n    return None\n",
                encoding="utf-8",
            )

            index = _repository_index(
                root, "check PlanDetailActivity java static functions"
            )

            self.assertIn("src/PlanDetailActivity.java", index)
            self.assertNotIn("unrelated.py", index)
            self.assertIn("static methods: openPlan", index)
            self.assertIn("matched:", index)

    def test_index_parses_utf8_bom_file(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "module.py").write_text(
                "\ufeffdef parse():\n    return None\n",
                encoding="utf-8",
            )

            index = _repository_index(root)

            self.assertIn("module.py [py; top-level definitions: parse]", index)

    def test_path_guard_rejects_parent_directory(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary) / "repo"
            root.mkdir()
            outside = Path(temporary) / "outside.py"
            outside.write_text("pass\n", encoding="utf-8")

            with self.assertRaises(ValueError):
                _safe_source_file(root, "../outside.py")

    def test_unsupported_plan_has_clear_error(self) -> None:
        with TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, "does not support C\\+\\+"):
                _validate_plan(
                    json.dumps(
                        {
                            "tasks": [],
                            "unsupported_reason": "This agent does not support C++ changes.",
                        }
                    ),
                    Path(temporary),
                )

    def test_plan_accepts_existing_java_class(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            java_file = root / "PlanDetailActivity.java"
            java_file.write_text(
                "public class PlanDetailActivity {\n"
                "    public static void openPlan() {}\n"
                "}\n",
                encoding="utf-8",
            )
            plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "PlanDetailActivity.java",
                            "symbol": "PlanDetailActivity",
                            "instruction": "Document all static methods",
                        }
                    ]
                }
            )

            validated = _validate_plan(plan, root)

            self.assertEqual(validated[0]["symbol"], "PlanDetailActivity")

    def test_plan_accepts_java_static_javadoc_operation(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "PlanDetailActivity.java").write_text(
                "public class PlanDetailActivity {\n"
                "    public static void refresh() {}\n"
                "}\n",
                encoding="utf-8",
            )
            plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "PlanDetailActivity.java",
                            "symbol": "PlanDetailActivity",
                            "method": "refresh",
                            "operation": "add_static_javadoc",
                            "instruction": "Document refresh with an example",
                        }
                    ]
                }
            )

            validated = _validate_plan(plan, root)

            self.assertEqual(validated[0]["method"], "refresh")

    def test_infers_explicit_bulk_javadoc_plan_and_skips_documented_methods(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "PlanDetailActivity.java").write_text(
                "public class PlanDetailActivity {\n"
                "    public static void refresh() {}\n"
                "    /** Existing example: PlanDetailActivity.reset(); */\n"
                "    public static void reset() {}\n"
                "    /** Description without an example. */\n"
                "    public static void update() {}\n"
                "}\n",
                encoding="utf-8",
            )

            tasks = _infer_static_javadoc_plan(
                root,
                "check PlanDetailActivity java file, add comment to each static function",
            )

            self.assertEqual(
                [task["method"] for task in tasks], ["refresh", "update"]
            )
            self.assertTrue(
                all(task["symbol"] == "PlanDetailActivity" for task in tasks)
            )
            self.assertTrue(
                all(task["operation"] == "add_static_javadoc" for task in tasks)
            )

    def test_java_comment_response_accepts_plain_javadoc(self) -> None:
        comment = "/** Example: refresh(); */"

        self.assertEqual(_comment_from_response(comment), comment)
        self.assertEqual(
            _comment_from_response(f"```java\n{comment}\n```"), comment
        )

    def test_java_replacement_extracts_target_from_full_file_response(self) -> None:
        response = (
            "```java\n"
            "package demo;\n"
            "class Helper {}\n"
            "public class PlanDetailActivity {\n"
            "    public static void openPlan() {}\n"
            "}\n"
            "```\n"
        )

        replacement = _validate_replacement(
            response, "PlanDetailActivity", ".java"
        )

        self.assertIn("public class PlanDetailActivity", replacement)
        self.assertNotIn("package demo;", replacement)
        self.assertNotIn("class Helper", replacement)


class FakeModel:
    def __init__(self, responses: list[str]) -> None:
        self.responses = iter(responses)
        self.prompts: list[str] = []

    def invoke(self, messages: list[object]) -> SimpleNamespace:
        self.prompts.append(str(messages[-1].content))
        return SimpleNamespace(content=next(self.responses))


class GraphWorkflowTests(unittest.TestCase):
    def test_graph_applies_syntax_valid_edit_and_keeps_thread_history(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source_file = root / "sample.py"
            source_file.write_text(
                "\ufeffdef greet(name):\n    return f'hello {name}'\n",
                encoding="utf-8",
            )
            plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "sample.py",
                            "symbol": "greet",
                            "instruction": "Change the greeting",
                        }
                    ]
                }
            )
            invalid_plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "sample.py",
                            "symbol": "invalid-symbol",
                            "instruction": "Change the greeting",
                        }
                    ]
                }
            )
            planner = FakeModel([invalid_plan, plan, plan])
            coder = FakeModel(
                [
                    json.dumps(
                        {
                            "replacement": (
                                "def greet(name):\n"
                                "    return f'hi {name}'\n"
                            )
                        }
                    ),
                    json.dumps(
                        {
                            "replacement": (
                                "def greet(name):\n"
                                "    return f'welcome {name}'\n"
                            )
                        }
                    ),
                ]
            )
            event_path = root / ".agent_logs" / "events.jsonl"
            checkpoint_path = root / ".agent_logs" / "sessions.sqlite3"
            action_events = []

            with EventLog(
                event_path,
                event_callback=lambda event: action_events.append(event),
            ) as log:
                with SqliteSaver.from_conn_string(str(checkpoint_path)) as saver:
                    graph = build_graph(root, planner, coder, log, saver)
                    config = {"configurable": {"thread_id": "test-session"}}
                    first = graph.invoke(
                        {
                            "repo_root": str(root),
                            "task_text": "Make the greeting casual",
                            "history": ["request: first change"],
                        },
                        config,
                    )
                with SqliteSaver.from_conn_string(str(checkpoint_path)) as saver:
                    graph = build_graph(root, planner, coder, log, saver)
                    second = graph.invoke(
                        {
                            "repo_root": str(root),
                            "task_text": "Make the greeting formal",
                            "history": ["request: second change"],
                        },
                        config,
                    )

            self.assertEqual(first["changed_files"], ["sample.py"])
            self.assertEqual(second["changed_files"], ["sample.py"])
            updated_source = source_file.read_text(encoding="utf-8")
            self.assertTrue(updated_source.startswith("\ufeff"))
            self.assertIn("welcome", updated_source)
            self.assertIn("completed: sample.py", planner.prompts[2])
            action_steps = [
                event for event in action_events if event["event"] == "action_step"
            ]
            self.assertTrue(
                any(
                    event["actor"] == "Planner"
                    and event["model"] == "ollama:Planner"
                    and event["status"] == "completed"
                    for event in action_steps
                )
            )
            self.assertTrue(
                any(
                    event["actor"] == "Coder"
                    and event["model"] == "ollama:Coder"
                    and event["status"] == "completed"
                    for event in action_steps
                )
            )
            self.assertTrue(
                any(event["title"].startswith("语法检查：") for event in action_steps)
            )
            self.assertTrue(any(event["title"] == "任务完成" for event in action_steps))
            self.assertTrue(
                any(
                    event["title"] == "Planner 修正计划格式"
                    and event["status"] == "completed"
                    for event in action_steps
                )
            )

    def test_graph_adds_documentation_to_java_class(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source_file = root / "PlanDetailActivity.java"
            original_source = (
                "package demo;\n\n"
                "public class PlanDetailActivity {\n"
                "    public static String planName(int id) {\n"
                '        return "plan-" + id;\n'
                "    }\n"
                "}\n"
            )
            source_file.write_text(original_source, encoding="utf-8")
            plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "PlanDetailActivity.java",
                            "symbol": "PlanDetailActivity",
                            "instruction": (
                                "Add a JavaDoc comment with a usage example to "
                                "each static method"
                            ),
                        }
                    ]
                }
            )
            replacement = (
                "public class PlanDetailActivity {\n"
                "    /** Returns the plan name for an id.\n"
                "     * Example: String name = planName(7);\n"
                "     */\n"
                "    public static String planName(int id) {\n"
                '        return "plan-" + id;\n'
                "    }\n"
                "}\n"
            )
            planner = FakeModel([plan])
            coder = FakeModel([json.dumps({"replacement": replacement})])
            event_path = root / ".agent_logs" / "events.jsonl"
            checkpoint_path = root / ".agent_logs" / "sessions.sqlite3"

            with EventLog(event_path) as log:
                with SqliteSaver.from_conn_string(str(checkpoint_path)) as saver:
                    graph = build_graph(root, planner, coder, log, saver)
                    result = graph.invoke(
                        {
                            "repo_root": str(root),
                            "task_text": "Document PlanDetailActivity static methods",
                            "history": [],
                        },
                        {"configurable": {"thread_id": "java-comment-test"}},
                    )

            updated_source = source_file.read_text(encoding="utf-8")
            self.assertEqual(result["changed_files"], ["PlanDetailActivity.java"])
            self.assertTrue(updated_source.startswith("package demo;"))
            self.assertIn("Example: String name = planName(7);", updated_source)
            self.assertIn('return "plan-" + id;', updated_source)

    def test_graph_documents_java_static_methods_without_rewriting_them(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            source_file = root / "PlanDetailActivity.java"
            original_source = (
                "package demo;\r\n\r\n"
                "public class PlanDetailActivity {\r\n"
                "    /** Returns the plan name. */\r\n"
                "    public static String planName(int id) {\r\n"
                '        return "plan-" + id;\r\n'
                "    }\r\n"
                "\r\n"
                "    public static void refresh() {\r\n"
                "        cache.clear();\r\n"
                "    }\r\n"
                "}\r\n"
            )
            source_file.write_text(original_source, encoding="utf-8", newline="")
            plan = json.dumps(
                {
                    "tasks": [
                        {
                            "file": "PlanDetailActivity.java",
                            "symbol": "PlanDetailActivity",
                            "method": "planName",
                            "operation": "add_static_javadoc",
                            "instruction": "Document planName with a usage example",
                        },
                        {
                            "file": "PlanDetailActivity.java",
                            "symbol": "PlanDetailActivity",
                            "method": "refresh",
                            "operation": "add_static_javadoc",
                            "instruction": "Document refresh with a usage example",
                        },
                    ]
                }
            )
            coder = FakeModel(
                [
                    json.dumps(
                        {
                            "comment": (
                                "/** Returns a plan name.\n"
                                " * Example: String name = planName(2);\n"
                                " */"
                            )
                        }
                    ),
                    json.dumps(
                        {
                            "comment": (
                                "/** Refreshes plan data. */"
                            )
                        }
                    ),
                ]
            )
            planner = FakeModel([plan])
            event_path = root / ".agent_logs" / "events.jsonl"
            checkpoint_path = root / ".agent_logs" / "sessions.sqlite3"

            with EventLog(event_path) as log:
                with SqliteSaver.from_conn_string(str(checkpoint_path)) as saver:
                    graph = build_graph(root, planner, coder, log, saver)
                    result = graph.invoke(
                        {
                            "repo_root": str(root),
                            "task_text": "Document each static method",
                            "history": [],
                        },
                        {"configurable": {"thread_id": "java-static-docs-test"}},
                    )

            updated_bytes = source_file.read_bytes()
            updated_source = updated_bytes.decode("utf-8")
            self.assertEqual(
                result["changed_files"], ["PlanDetailActivity.java"]
            )
            self.assertIn(b"\r\n", updated_bytes)
            self.assertNotIn(b"\n", updated_bytes.replace(b"\r\n", b""))
            self.assertIn("Example: String name = planName(2);", updated_source)
            self.assertIn("Example: PlanDetailActivity.refresh();", updated_source)
            self.assertIn(
                "\r\n     * Example: PlanDetailActivity.refresh();\r\n",
                updated_source,
            )
            self.assertEqual(updated_source.count("/**"), 2)
            self.assertIn('return "plan-" + id;', updated_source)
            self.assertIn("cache.clear();", updated_source)


class ConversationTests(unittest.TestCase):
    def test_multiple_tasks_share_workspace_and_session(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            answers = iter([str(root), "first request", "follow-up", "exit"])
            calls: list[tuple[Path, str, str]] = []

            def execute(workspace: Path, task: str, thread_id: str) -> int:
                calls.append((workspace, task, thread_id))
                return 0

            result = run_conversation(
                input_fn=lambda _prompt: next(answers),
                execute_task=execute,
                output=lambda _message: None,
            )

            self.assertEqual(result, 0)
            self.assertEqual([call[1] for call in calls], ["first request", "follow-up"])
            self.assertTrue(all(call[0] == root for call in calls))
            self.assertEqual(calls[0][2], calls[1][2])

    def test_workspace_environment_variable_skips_workspace_prompt(self) -> None:
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            answers = iter(["first request", "exit"])
            calls: list[tuple[Path, str, str]] = []

            with patch.dict(os.environ, {"WORKSPACE_PATH": f'"{root}"'}):
                result = run_conversation(
                    input_fn=lambda _prompt: next(answers),
                    execute_task=lambda *args: calls.append(args) or 0,
                    output=lambda _message: None,
                )

            self.assertEqual(result, 0)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], root)

    def test_model_environment_values_drop_surrounding_quotes(self) -> None:
        with patch.dict(
            os.environ,
            {
                "OLLAMA_PLANNER_MODEL": '"deepseek-r1:8b"',
                "OLLAMA_CODER_MODEL": "'qwen2.5-coder:1.5b'",
            },
        ):
            self.assertEqual(
                _model_name_from_env("OLLAMA_PLANNER_MODEL", "unused"),
                "deepseek-r1:8b",
            )
            self.assertEqual(
                _model_name_from_env("OLLAMA_CODER_MODEL", "unused"),
                "qwen2.5-coder:1.5b",
            )

    def test_invalid_workspace_environment_variable_is_rejected(self) -> None:
        calls: list[tuple[Path, str, str]] = []
        messages: list[str] = []
        with patch.dict(os.environ, {"WORKSPACE_PATH": "missing-workspace"}):
            result = run_conversation(
                input_fn=lambda _prompt: self.fail("workspace prompt should be skipped"),
                execute_task=lambda *args: calls.append(args) or 0,
                output=messages.append,
            )

        self.assertEqual(result, 2)
        self.assertEqual(calls, [])
        self.assertTrue(any("does not exist" in message for message in messages))

    def test_missing_workspace_is_rejected(self) -> None:
        calls: list[tuple[Path, str, str]] = []
        with patch.dict(os.environ, {}, clear=True):
            result = run_conversation(
                input_fn=lambda _prompt: "",
                execute_task=lambda *args: calls.append(args) or 0,
                output=lambda _message: None,
            )

        self.assertEqual(result, 2)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
