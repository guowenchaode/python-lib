# Local Agent and Skill Platform

The React/FastAPI platform provides local-file Q&A and code-maintenance skills,
with multi-turn chat history stored locally. The code-maintenance workflow uses
LangChain and LangGraph:

1. A LangGraph node searches a bounded set of source files and ranks paths,
   declarations, and matching context using the user's task text.
2. A LangChain `ChatOpenAI` planner returns a bounded JSON plan.
3. A LangGraph loop calls the coder model once per Python definition or Java type.
4. Separate validation and apply nodes check syntax and then write the changes.
5. A LangGraph SQLite checkpointer stores workflow state per `thread_id`, while
   workflow metadata is appended to `.agent_logs/agent.jsonl`.

The index can discover several common source languages. Edits are supported for
existing top-level Python functions/classes and top-level Java types. Java changes
are staged as a single type replacement and checked for balanced delimiters; this
is not a substitute for `javac` or the target project's build/tests. The
code-maintenance graph does not run shell commands, tests, imports, or generated
code. The chat UI's explicit command button only permits a small allow-list of
local validation/test commands. The SQLite checkpoints contain model context and
staged source code, so keep the database local and protect it like the target
repository. Review the diff and test changes before accepting them.

## Setup

Python 3.10+ is recommended. From the repository root:

```powershell
python -m pip install -r agent_lib\requirements.txt
ollama pull deepseek-r1:8b
ollama pull qwen2.5-coder:1.5b
```

The Ollama server should be running locally. The default OpenAI-compatible endpoint
is `http://localhost:11434/v1`. Override it with `OLLAMA_BASE_URL` if needed.
`OLLAMA_API_KEY` defaults to `ollama` for clients that require a non-empty key.

By default the planner uses `deepseek-r1:8b` and the coder uses
`qwen2.5-coder:1.5b`, both through the local Ollama OpenAI-compatible endpoint.
Override either model with `OLLAMA_PLANNER_MODEL` or `OLLAMA_CODER_MODEL` if needed.
Model availability depends on your Ollama installation; inspect `ollama list`.

## Run

Start the unified FastAPI backend for `python-lib` and open the Agent page:

```powershell
python start.py --action server
```

By default the service listens only on `127.0.0.1:8765` and opens
`http://127.0.0.1:8765/agent/`. The React app also provides
`http://127.0.0.1:8765/ollama/`; both pages share one navigation bar. The service
root is `/` and interactive API documentation is at `/api/docs`. Use `--host`,
`--port`, or `--no-browser` to override the defaults.

The React Agent page mirrors the VS Code / Copilot Chat layout. From left to right:
a 48px activity bar, a resizable Explorer sidebar (workspace tree above, execution
history below, separated by a horizontal divider), a tabbed read-only editor with
breadcrumbs, line numbers and a minimap, and a resizable Copilot Chat pane. A blue
status bar reports the workspace, job state, line/column, encoding, language, and
the selected models.

Every divider can be dragged to resize its panel; double-clicking a divider restores
its default size, and the sizes are persisted in `localStorage`. `Ctrl+B` toggles the
sidebar and `Ctrl+Alt+B` toggles the chat pane. Opening
`/agent/?workspace=<absolute path>&file=<relative path>` deep-links straight to a
workspace and file. The Chat pane keeps New Session
and chat history at the top, execution steps below, and the conversation window
at the bottom. It can list installed Ollama models, test a selected model, and
submit an Agent task.
The execution timeline auto-refreshes while the run is active and records
observable Action Steps for repository indexing, Planner planning, code
slicing, each Coder call, syntax checks, and file writes. Chat sessions also
show their latest model/execution steps. These records are operational progress,
not private model chain-of-thought. Run progress is persisted with local Agent
history; detailed JSONL events are stored under the workspace's `.agent_logs`
directory for code-maintenance tasks. The Ollama page reports
the `ollama.exe` process and API status, supports multi-turn chat with installed
models, and saves session history in a local SQLite database. Set
`OLLAMA_CHAT_DB` to choose a different history database path.
The open file contributes a compact module overview by default rather than a
full-file dump. Python files are split into functions, classes, and class
methods; Java files into top-level types; other text files can be added as a
whole-file slice. Add or remove slices from the Chat pane; selected slice paths
and symbols are persisted per session and restored when reopened.

The React source is in `agent_lib\frontend`. The production bundle is served by
FastAPI from `agent_lib\static\ui`; rebuild it after frontend changes:

```powershell
python start.py --action build-ui
```

The root `ops.bat` menu includes **Compile React UI**. The build action runs
`npm run build` in the React project. For the first setup, install its packages
once with `npm --prefix agent_lib\frontend install`.
Planner and chat models can use local Ollama or the DeepSeek API; the coder stays
on local Ollama. Configure `DEEPSEEK_API_KEY` in the process environment to use
the API, with optional `DEEPSEEK_BASE_URL` (defaults to `https://api.deepseek.com`).

The Agent page offers the `本地文件问答` read-only skill and the existing
`代码维护` skill. Select local files/folders in the page to add them to a chat;
folder imports skip hidden, VCS, virtual-environment, and dependency directories
and enforce per-file/total size limits. Agent chat history, Ollama chat history,
timestamps, and client IPs are stored in the local SQLite database. Chat command
blocks only offer an allow-listed local validation/test runner; arbitrary shell
commands are rejected.

For an interactive multi-turn session, run `agent_lib\run_agent.bat` from the
repository root or double-click it. Set `WORKSPACE_PATH` to use a workspace
without a prompt; if it is unset or empty, the Agent asks for the workspace.
Then enter tasks or follow-up questions one by one. Type `exit` or leave the
prompt empty to end the conversation. All turns share one LangGraph session id
and checkpoint history.

In PowerShell, set the workspace for the current process with:

```powershell
$env:WORKSPACE_PATH = "D:\path\to\your\python-project"
agent_lib\run_agent.bat
```

In a `.bat` file, use `set "NAME=value"` syntax. The quotes wrap the assignment
and are not included in the environment variable value:

```bat
set "WORKSPACE_PATH=D:\path\to\your\python-project"
set "OLLAMA_PLANNER_MODEL=deepseek-r1:8b"
set "OLLAMA_CODER_MODEL=qwen2.5-coder:1.5b"
```

For compatibility, the Agent also removes one matching pair of surrounding
quotes from workspace and model environment values.

To explicitly start the interactive conversation test, run
`agent_lib\test_conversation.bat`. It calls the configured Ollama models and can
write code changes to the workspace you provide; use a disposable/test workspace.
The batch file displays the chat/planner and code model names. Defaults are
`deepseek-r1:8b` and `qwen2.5-coder:1.5b`; override them by setting
`OLLAMA_PLANNER_MODEL` and `OLLAMA_CODER_MODEL` before starting the batch file.

Or run the CLI directly:

```powershell
python -m agent_lib --repo D:\path\to\your\python-project --task "Add input validation to parse_config"
```

The planner receives a bounded, task-ranked index of local source files, including
matching file names, declarations, and a few relevant source lines. It returns a
JSON plan targeting existing Python definitions or Java top-level types. Python
slices contain imports and one definition; Java slices contain package/import lines
and one type. The coder returns a complete replacement for that definition/type.
A plan is limited to five tasks, with no duplicate targets.

The `--thread-id` value is the LangGraph session key. Reuse it to continue the
same checkpointed session and include recent task history in subsequent planning.
If omitted, the CLI creates a new UUID. Checkpoints are stored in
`<repo>/.agent_logs/agent_sessions.sqlite3`.

For alternate endpoints, session id, or a separate event log:

```powershell
$env:OLLAMA_BASE_URL = "http://localhost:11434/v1"
python -m agent_lib --repo D:\path\to\your\python-project --task "..." --thread-id feature-42 --log D:\tmp\agent.jsonl
```

## Offline checks

Run all offline checks on Windows:

```bat
agent_lib\test_agent.bat
```

Or run the unit tests directly:

```powershell
python -m unittest discover -s agent_lib -p "test_*.py"
```
