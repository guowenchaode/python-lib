import os
import subprocess
import sys
import uuid
from collections.abc import Callable
from pathlib import Path


def _unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        return value[1:-1].strip()
    return value


def _run_task(workspace: Path, task: str, thread_id: str) -> int:
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "agent_lib",
            "--repo",
            str(workspace),
            "--task",
            task,
            "--thread-id",
            thread_id,
        ],
        check=False,
    ).returncode


def run_conversation(
    input_fn: Callable[[str], str] | None = None,
    execute_task: Callable[[Path, str, str], int] | None = None,
    output: Callable[[str], None] = print,
) -> int:
    input_fn = input if input_fn is None else input_fn
    execute_task = _run_task if execute_task is None else execute_task

    workspace_input = _unquote(os.getenv("WORKSPACE_PATH", ""))
    if not workspace_input:
        try:
            workspace_input = input_fn("Workspace path: ").strip()
        except EOFError:
            workspace_input = ""
    if not workspace_input:
        output("Workspace path is required.")
        return 2

    workspace = Path(workspace_input).expanduser().resolve()
    if not workspace.is_dir():
        output(f"Workspace directory does not exist: {workspace}")
        return 2

    thread_id = str(uuid.uuid4())
    output(f"Session: {thread_id}")
    output("Enter a task/question for the Agent. Type 'exit' or leave empty to finish.")

    failed = False
    while True:
        try:
            task = input_fn("Task> ").strip()
        except EOFError:
            task = ""
        if not task or task.casefold() in {"exit", "quit"}:
            break
        try:
            result = execute_task(workspace, task, thread_id)
        except Exception as exc:
            output(f"Task failed: {exc}")
            failed = True
            continue
        if result:
            output(f"Task failed with exit code {result}; you can continue the session.")
            failed = True

    output("Conversation ended.")
    return 1 if failed else 0


def main() -> int:
    return run_conversation()


if __name__ == "__main__":
    raise SystemExit(main())
