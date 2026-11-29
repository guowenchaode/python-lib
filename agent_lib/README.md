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
   workflow metadata is appended to `<workspace>/.al_ai/agent.jsonl`.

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

Both the planner (thinking) model and the coder (execution) model can run either on
local Ollama or on the DeepSeek API; the web UI lists every model from both providers
in the same dropdown. Configure `DEEPSEEK_API_KEY` (or `DEEPSEEK_API_KEY_CP`) and
optionally `DEEPSEEK_BASE_URL` to enable the online models. The CLI accepts
`--planner-provider` / `--coder-provider` with `ollama` or `deepseek`.

### Timeouts and retries

Local models can take minutes to answer or to load on first use, so the read timeout
is generous rather than the previous 120 s cap:

| Variable | Default | Meaning |
| --- | --- | --- |
| `OLLAMA_TIMEOUT` | `900` | Read/write timeout for local Ollama calls (seconds) |
| `DEEPSEEK_TIMEOUT` | `300` | Read/write timeout for the DeepSeek API (seconds) |
| `MODEL_CONNECT_TIMEOUT` | `10` | Connection timeout for both providers (seconds) |
| `MODEL_MAX_RETRIES` | `1` | Retries for transient failures |
| `MODEL_MAX_TOKENS` | `2048` | Reply budget; raise it for large code replacements |
| `OLLAMA_LIST_TIMEOUT` | `30` | Timeout for listing local models (`/api/tags`) |
| `OLLAMA_LIST_CACHE_SECONDS` | `10` | How long a successful local model list is reused |
| `AGENT_STEP_ATTEMPTS` | `2` | Model attempts per coder step before it fails (1–4) |

A timeout now fails with an actionable message that names the provider, the effective
timeout, and the variable to raise, instead of the bare `Request timed out.` error.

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
workspace and file.

The Chat pane follows the Copilot Chat/Agent layout: the conversation and the current
execution timeline share one scrolling area above the input box, and the composer
holds the `Chat`/`Agent` mode switch plus `Skill`, thinking model, and execution model
selectors. The gear button in the composer opens provider selection, a model connection
test, and model-list refresh. Model and mode switching is disabled while a run is active.
The **✨ 优化** button sends the current draft to the online DeepSeek model, which rewrites
it into a clearer, self-contained prompt and replaces the input (Agent mode asks for a
precise code-change task). It uses `AGENT_OPTIMIZER_MODEL` (default `deepseek-chat`) and
requires the DeepSeek key.
Chat sessions live in a collapsible right-hand rail with eight sessions per page and
previous/next page buttons; the toggle in the chat header hides or restores the rail and
the choice is remembered. The header also has a **⛶ maximize** button that expands the
chat pane over the editor (press it again to restore). The active session title is shown
next to **COPILOT CHAT** in the pane header (`新会话` before the first message).

The composer places `Skill`, thinking model, and execution model on the row after the
`Chat`/`Agent` switch, and each model selector has a **测试** button that reports the
round-trip latency (e.g. `✓ 850 ms`) or a failure tooltip. The **◇ Plan** button asks the
online DeepSeek model for an execution plan without sending any context file; the plan is
rendered as its own card listing the steps and the files it recommends for context (with
one-click **+ file** / **全部添加**). The latest plan is sent together with the prompt on
the next chat or Agent request.

While a task runs, the execution header and the composer expose a **stop** button. Each
model step records the exact request (system prompt, user prompt or chat transcript)
and response; “查看模型请求 / 返回” opens that record in an in-page dialog, and
“全部请求” lists every call for the run. Steps also show operation chips (file, symbol,
method, attempt, changed files) plus the concrete error inline when a step fails.
Chat sessions can be renamed or closed from the rail (hover a row).

Sending shows your message in the transcript immediately and clears the composer. While
a reply is still running, further sends are queued above the composer (edit ✎ or remove
×) and dispatched automatically in order when the reply finishes. ↑/↓ in the composer
recall previous inputs, whose history survives reloads (last 50 entries). Each message
body is capped at 180 px with its own scrollbar; every message has copy and ⤢ buttons,
the latter opening a popup with the full content.

Retries are automatic: the HTTP client retries transient model failures
(`MODEL_MAX_RETRIES`, default 1), an invalid planner plan is repaired with one follow-up
call, and a coder response that fails validation is retried with the validation error
fed back to the model (`AGENT_STEP_ATTEMPTS`, default 2). Retried steps show their
attempt number; the final failure names the validation error instead of a generic
“执行过程中遇到错误”.

Token usage is tracked per model call and per step. Each assistant message shows the
model that answered (local ⌂ or online ☁) plus its token count, and every message has a
copy button. The composer shows the session total with a per-model breakdown, and the
execution panel shows the token total for the current run plus per-step tokens. Online
models are highlighted in amber. Usage comes from the provider response
(`usage_metadata` / `token_usage`); if a provider returns none, a character-based
estimate is used and marked as estimated.

Each run shows a live timer in the execution header; every step shows its own elapsed
time, and retried model calls keep their per-attempt durations. If a task fails or is
stopped, the execution panel asks whether to **retry** or **finish** the execution.
Clicking **✎ 修改任务/模型** opens an inline editor where the task prompt, thinking model,
and execution model can be changed before retrying; the new job keeps the same workspace
but uses the edited prompt and models. The last workspace and chat
session are stored by the backend (`agent_ui_state`) and mirrored into the URL
(`?workspace=…&session=…`), so a plain refresh or a different browser port still
restores them; a deep link takes precedence.

Planner output is validated leniently where the intent is unambiguous: missing
`instruction` fields on JavaDoc tasks are derived, and class-level
`add_static_javadoc` tasks are expanded into one task per static method (up to 30).
Validation errors name the offending task, and the failed Planner step shows the
actual reason (for example `Task 1: task for X.java::foo needs a non-empty
instruction`) instead of a generic message.

The editor keeps read-only previews but now offers refresh, a slice outline, syntax

The editor keeps read-only previews but now offers refresh, a slice outline, syntax
highlighting, and minimap markers: the **切片** toggle shows every function/class/method
(Python) or top-level type (Java) with its line range, a jump action, and a `+` button
that adds that slice to the chat context. Python and Java keywords, strings, comments,
numbers, and type names are highlighted; slice ranges are tinted in the code, marked in
the minimap, and the line-number gutter stays visible.

`Ctrl+P` (or the **搜索** button in the tab bar) opens a VS Code-style file search over
the whole workspace: type to filter, use the arrow keys to select, Enter to open, Esc to
close. The index only includes text/source extensions and skips build outputs
(`build/`, `bin/`, `out/`, `target/`, `dist/`, `intermediates/`, …), so compiled
`.class`/`.dex` artifacts never mask the real sources. In the Explorer, hovering a file
or folder reveals a `+` button that adds that path to the Chat context as an attachment
(folders are expanded by the backend within the attachment limits).
The execution timeline auto-refreshes while the run is active and records
observable Action Steps for repository indexing, Planner planning, code
slicing, each Coder call, syntax checks, and file writes. Chat sessions also
show their latest model/execution steps. These records are operational progress,
not private model chain-of-thought. The expanded timeline starts with a **LangGraph flow
chart** (初始化 → 索引 → Planner → 切片 → Coder → 校验 → 写入 → 完成) whose nodes light up
live: a pulsing blue dot marks the running node, green/red/amber dots mark success,
failure, and cancellation, and each step row repeats its own status light. **Clicking a
node** opens its key information — every step for that node with status, duration, model,
and action text. Steps carry a node-prefixed id (`plan_changes-…`) so the chart stays in
sync with the backend graph.
Each message module has its own background (user = blue-tinted, assistant = neutral,
execution steps = dark slate with a status-colored left border), and the model-call
dialog always shows the request that was sent even when the model has not returned yet. Once a run finishes, its timeline collapses into a
single summary line (✓/✕/■ + step count, duration, tokens) so earlier messages stay
visible; **查看详情** reopens the steps and **收起详情** hides them again. The retry
prompt remains visible for failed or stopped runs. Run progress is persisted with local Agent
history; detailed JSONL events are stored inside the target workspace under
`<workspace>/.al_ai/agent.jsonl`. Chat-only skills without a workspace fall back to
`<project>/cache/agent_logs/agent-chat.jsonl` (override with `AGENT_CACHE_DIR`). The
Ollama page reports
the `ollama.exe` process and API status, supports multi-turn chat with installed
models, and saves session history in a local SQLite database. Set
`OLLAMA_CHAT_DB` to choose a different history database path.
The open file contributes a compact module overview for code-maintenance runs. For
chat answers, the open file's full text (up to 60,000 characters, then truncated) is
also sent to the model, so it never asks you to paste the file; when code slices are
selected, those slices are sent instead of the whole file. Closing the editor tab keeps
that overview (and its code slices) in the chat context, so the next message still
includes the file; the context chip above the composer reopens it in the editor, while
opening a different file replaces the context. Python files are split into functions, classes, and class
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
Planner and coder models can each use local Ollama or the DeepSeek API. Configure
`DEEPSEEK_API_KEY` (the legacy `DEEPSEEK_API_KEY_CP` is also accepted) in the process
environment to use the API, with optional
`DEEPSEEK_BASE_URL` (defaults to `https://api.deepseek.com`).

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
If omitted, the CLI creates a new UUID. Checkpoints are stored in the workspace at
`<workspace>/.al_ai/agent_sessions.sqlite3`.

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
