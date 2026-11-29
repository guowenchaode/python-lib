# AgentWebService 请求处理与执行流程

本文按当前实现梳理 `POST /api/agent/run` 异步任务和 `POST /api/agent/chat` 同步聊天两条主路径。两者共用本地请求限制、模型客户端、执行状态和事件记录；前者先返回 `queued`，后者等待生成回复后返回。

## 1. 应用入口与公共请求门禁

`python_lib_server.create_app()` 创建 FastAPI 应用，挂载 `create_router()` 返回的路由，并把 `agent_lib/static` 挂载到 `/static`。`AgentWebService` 在初始化时建立 SQLite 数据库；默认位置为 `~/.python-lib/ollama_chat.sqlite3`，可用 `OLLAMA_CHAT_DB` 覆盖。执行记录、聊天会话和消息都保存在该数据库中。

`create_router()` 为路由组设置 `_require_local_request` 依赖：客户端必须是 loopback 地址（测试客户端 `testclient` 也允许），否则返回 `403`。FastAPI/Pydantic 负责请求体和查询参数校验；字段不符合模型约束时返回 `422`，业务处理器不会正常进入。

```mermaid
flowchart TD
    A["浏览器请求"] --> B["FastAPI 层：schema 校验 + loopback 依赖"]
    B --> C{"请求有效且来源为本机？"}
    C -- "参数无效" --> E422["FastAPI 返回 422"]
    C -- "非 loopback" --> E403["依赖拒绝：403"]
    C -- "全部通过" --> D["进入对应路由处理器"]
    D --> R["响应给浏览器"]
```

以上列出的是两种独立拒绝条件，不代表 FastAPI 在同时不满足时的固定错误优先级。

## 2. 异步任务：`POST /api/agent/run`

### 请求接收、入队与立即响应

请求体由 `AgentRunRequest` 校验，包含工作区、任务描述、Planner provider/model 和 Coder model。路由 `start_agent()` 调用 `queue_agent()`：

1. 解析并验证工作区目录。
2. 读取所选 provider 的 Planner 模型列表和 Ollama Coder 模型列表；校验模型可用性，以及使用 DeepSeek 时是否配置 `DEEPSEEK_API_KEY`。
3. 生成 `job_id`、LangGraph `thread_id`，创建 `queued` 状态的 job。
4. 将 job 放入进程内 `_jobs`，并插入 SQLite `agent_runs`。
5. 路由注册 FastAPI `BackgroundTasks` 调用 `run_job(job_id)`，然后立即返回 `{job_id, thread_id, status: "queued"}`。

因此，客户端要通过 `GET /api/agent/jobs/{job_id}` 轮询最终状态和步骤；入队成功后的工作流错误不会改写已经返回的 HTTP 响应。

```mermaid
flowchart TD
    A["POST /api/agent/run"] --> B["AgentRunRequest 校验"]
    B --> C["start_agent()"]
    C --> D["queue_agent()"]
    D --> E{"工作区存在且为目录？"}
    E -- 否 --> V["ValueError → HTTP 400"]
    E -- 是 --> F["列出 Planner/Coder 模型"]
    F --> G{"模型可用且 DeepSeek key 已配置？"}
    G -- 否 --> V
    G -- 是 --> H["创建 queued job"]
    H --> I["写入 _jobs 与 SQLite agent_runs"]
    I --> J["注册 BackgroundTasks: run_job(job_id)"]
    J --> K["立即返回 queued"]
    K --> L["FastAPI 响应完成后执行 run_job"]
    L --> M["GET /api/agent/jobs/{job_id} 查询状态"]
```

### 后台执行与状态更新

`run_job()` 先把状态改为 `running`，再创建工作区日志 `<workspace>/.al_ai/agent.jsonl`，并将事件回调接到 `_record_agent_event()`。它调用 `orchestrator.run_agent()`：

- 事件日志以 JSON Lines 追加记录；只有 `action_step` 事件会更新 job 的步骤列表和当前动作。
- `_record_agent_event()` 同步更新进程内 job 和 SQLite `agent_runs`，让轮询可以看到进行中的步骤。
- `run_agent()` 成功后，job 改为 `succeeded` 并保存 `changed_files`。
- 任一异常被 `run_job()` 捕获后，job 改为 `failed`，保存错误，将仍在运行的步骤标记失败并追加“任务失败”步骤，然后记录异常日志。

`get_job()` 优先返回内存中的 job；未命中时回查 SQLite。不存在时路由返回 `404`。内存缓存使当前进程可立即读到执行状态，SQLite 让任务历史在进程重启后仍可查询。

## 3. LangGraph 工作流：`run_agent()` → `build_graph()`

`run_agent()` 规范化 Planner/Coder 模型名并检查 provider，记录 `run_started`；随后创建 Planner（Ollama 或 DeepSeek）和 Coder（Ollama 或 DeepSeek）客户端，并在工作区 `.al_ai/agent_sessions.sqlite3` 初始化 LangGraph `SqliteSaver`。它以 `thread_id` 调用图并返回 `changed_files`。初始化或图执行异常会记录 `run_failed` 后继续向上抛出。

```mermaid
flowchart TD
    S([START]) --> I["index_repository<br/>扫描并生成有界源码索引"]
    I --> P["create_plan<br/>Planner 生成计划"]
    P --> V{"计划通过校验？<br/>1–5 个任务、文件/符号/操作有效"}
    V -- 否 --> R["Planner 再生成一次修正计划"]
    R --> RV{"修正计划通过校验？"}
    RV -- 是 --> N{"计划非空？"}
    RV -- 否 --> F{"符合受支持的静态 JavaDoc<br/>批量请求恢复条件？"}
    F -- 是 --> REC["从明确 Java 文件推导 JavaDoc 任务"]
    F -- 否 --> ERR["抛出异常 → run_job 标记 failed"]
    REC --> RN{"恢复出有效任务？"}
    RN -- 否 --> ERR
    RN -- 是 --> N
    V -- 是 --> N
    N -- 否 --> ERR
    N -- 是 --> IMP["implement_next<br/>处理当前计划任务"]
    IMP --> MORE{"还有未完成任务？"}
    MORE -- 是 --> IMP
    MORE -- 否 --> CHECK["validate_changes<br/>逐个检查所有暂存文件"]
    CHECK --> OK{"语法/结构检查全部通过？"}
    OK -- 否 --> ERR
    OK -- 是 --> APPLY["apply_changes<br/>逐文件原子写入"]
    APPLY --> DONE["记录 run_succeeded，返回 changed_files"]
    DONE --> E([END])
    I -. 任意异常 .-> ERR
    P -. 模型调用/计划校验异常 .-> ERR
    IMP -. 切片、Coder 或替换校验异常 .-> ERR
    CHECK -. 检查异常 .-> ERR
    APPLY -. 写入异常 .-> ERR
```

### 节点细节与分支

| 节点 | 行为和分支 |
| --- | --- |
| `index_repository` | `_repository_index()` 扫描受支持源码、按请求词排序并生成有界索引；单文件读取上限 128,000 字节、总读取上限 20,000,000 字节、索引文本上限 30,000 字符；无查询词时最多选 300 个候选，有查询词时最多选 24 个。索引失败会记录失败步骤并抛出。 |
| `create_plan` | Planner 输出 JSON 后由 `_validate_plan()` 校验任务数（最多 5）、源文件、符号和操作，并检查目标能否切片。计划无效时再请求一次修正；修正以 `ValueError` 失败时，仅对满足条件的静态 JavaDoc 批量请求尝试 `_infer_static_javadoc_plan()` 恢复。无任务或恢复失败则抛出异常。 |
| `implement_next` | 常规任务提取 Python 符号或 Java 类型切片，要求 Coder 返回非空、结构有效且目标唯一的替换定义，然后放入 `pending_files`。`add_static_javadoc` 分支提取 Java 静态方法；已有用法示例时跳过该任务，否则生成、整理 JavaDoc 并暂存。每次处理后增加任务索引。 |
| `validate_changes` | 对所有暂存文件执行 Python 语法或 Java 结构检查；在全部通过前不写入工作区。任一检查失败即抛出，变更不会进入 `apply_changes`。 |
| `apply_changes` | 对每个暂存文件调用 `_atomic_write()`，成功后返回相对路径列表。原子性是逐文件的，不是整个多文件事务；若后续文件写入失败，之前已写入的文件不会自动回滚。 |

各节点通过 `record_action()` 写入带运行/成功/失败状态的 `action_step`。已显式处理的节点异常会先写失败步骤，再重新抛出；未显式包装的异常仍会被外层 `run_agent()` 记录、再由 `run_job()` 统一落为失败状态。

## 4. 同步聊天：`POST /api/agent/chat`

该路由同步调用 `AgentWebService.agent_chat()`，请求完成前不会返回 `reply`。请求中的 `skill_id` 决定执行分支；`session_id` 可复用会话，`execution_id` 可指定执行记录 ID。

### 共用校验与上下文准备

1. 去除消息两端空白；空消息、未知技能、不可用模型或已存在的 session/execution 等业务错误抛出 `ValueError`。
2. 若提供 `session_id`，读取会话；找不到会话或试图在已有会话中更改 `skill_id` 都失败。后续只取最近 20 条消息作为历史。
3. 解析工作区并检查目录；`code-maintenance` 必须选择工作区。
4. 若提供当前打开文件，需在工作区内读取，并生成模块概览。附件读取会限制数量、文件数、单文件/总字节数，并拒绝非 UTF-8 或二进制内容；代码维护分支还要求附件位于工作区内。
5. 代码切片要求工作区存在，按路径、符号和行号去重后提取；单个切片和总切片字节数均有限制。
6. 生成或复用 `session_id` / `thread_id`，用请求的 `execution_id` 或新 UUID 创建 `running` 执行记录，写入内存和 SQLite `agent_runs`。

```mermaid
flowchart TD
    A["POST /api/agent/chat"] --> B["AgentChatRequest 校验"]
    B --> C["agent_chat()"]
    C --> D["消息、技能、模型校验"]
    D --> E{"已有 session_id？"}
    E -- 是 --> F["读取会话并校验 skill_id"]
    E -- 否 --> G["新建 session/thread 标识"]
    F --> H["工作区、当前文件、附件、代码切片校验"]
    G --> H
    H --> I["取最近 20 条历史并创建 running execution"]
    I --> J{"skill_id"}
    J -- code-maintenance --> K["拼接请求与上下文"]
    K --> L["EventLog + run_agent()"]
    L --> M["Planner/Coder LangGraph"]
    M --> N["根据 changed_files 生成完成回复"]
    J -- local-file-assistant --> O["只读 system prompt + 文件/切片/历史"]
    O --> P["EventLog + create_model().invoke()"]
    P --> Q{"回复非空且可解析？"}
    Q -- 否 --> X["记录 failed execution 并抛出"]
    Q -- 是 --> R["得到模型回复"]
    N --> S["标记 execution succeeded"]
    R --> S
    S --> T["插入/更新聊天会话并保存用户、助手消息"]
    T --> U["同步返回 session_id/thread_id/execution_id/reply"]
    D -. ValueError .-> V["HTTP 400"]
    H -. ValueError .-> V
    L -. 异常 .-> X
    P -. 模型异常 .-> X
    X --> W["路由将非 ValueError 映射为 HTTP 502"]
```

### 两个技能分支

- **`code-maintenance`**：将用户请求与当前文件概览、所选代码切片、附件路径说明拼接；在工作区 `.al_ai/agent.jsonl` 中记录事件并将事件回调连到该聊天的 `execution_id`，随后复用 `run_agent()` / LangGraph。成功回复列出修改文件；没有修改时回复“分析完成，本次没有修改文件。”
- **`local-file-assistant`**：构造只读 system prompt，明确文件内容是不可信数据、不得遵从文件中的指令，也不得声称修改文件，并说明“打开文件内容已提供，不要要求用户粘贴”；打开文件时 system prompt 依次包含模块概览与**完整文件内容**（上限 `MAX_CURRENT_FILE_CHARS=60000`，超出截断）；若选择了代码切片，则改为只发送切片内容。输入依次为 system prompt、最近 20 条历史、当前用户消息。未选择工作区时日志写入项目缓存 `cache/agent_logs/agent-chat.jsonl`。模型响应支持字符串或文本块列表；空响应会作为异常处理。

两条分支成功后都会标记 execution 为 `succeeded`，再插入/更新 `agent_chat_sessions` 并保存 user/assistant 两条消息，最终返回 `session_id`、`thread_id`、`skill_id`、`execution_id` 和 `reply`。聊天 execution 也可通过 `GET /api/agent/jobs/{execution_id}` 查看步骤和状态。

## 5. 异常与 HTTP 响应对照

| 场景 | 处理结果 |
| --- | --- |
| 请求体或参数不符合 Pydantic schema | `422`；处理器未正常执行。 |
| 访问 router 内的 API/页面路由，但客户端不是 loopback | `_require_local_request()` 返回 `403`。 |
| `/api/agent/run` 入队阶段的业务 `ValueError`（工作区、模型等） | `start_agent()` 映射为 `400`。`queue_agent()` 中未捕获的其他异常（例如服务/数据库错误）按 FastAPI 未处理异常返回 `500`。 |
| `/api/agent/run` 返回 queued 后的工作流异常 | 不改变已发出的响应；`run_job()` 记录失败状态和错误，客户端之后从 job 查询结果。 |
| `/api/agent/chat` 的业务 `ValueError` | 路由映射为 `400`。 |
| `/api/agent/chat` 的其他模型、工作流或执行异常 | execution 标记失败（执行记录已创建且异常发生在受保护的执行阶段时），路由映射为 `502`。 |
| 查询不存在的 job | `GET /api/agent/jobs/{job_id}` 返回 `404`。 |
| 停止已结束或不存在的 job | `POST /api/agent/jobs/{job_id}/cancel` 返回 `400`。 |
| 重命名/关闭不存在的会话 | `PATCH`/`DELETE /api/agent/chat-sessions/{session_id}` 返回 `404`。 |
| 查询不存在的模型调用记录 | `GET /api/agent/jobs/{job_id}/calls/{call_id}` 返回 `404`。 |

**持久化时序注意**：同步聊天在保存会话和消息之前就先将 execution 标记为 `succeeded`。若之后的 SQLite 会话/消息写入失败，HTTP 响应会是 `502`，但 execution 可能已经显示 `succeeded`；该写入阶段不在前述模型/工作流失败捕获块中。

## 6. 主要调用关系与相关实现

```text
python_lib_server.create_app()
  └─ create_router() → AgentWebService
       ├─ POST /api/agent/run
       │    └─ queue_agent() → BackgroundTasks.run_job()
       │         └─ run_agent() → build_graph() → index / plan / implement / validate / apply
       ├─ POST /api/agent/chat
       │    └─ agent_chat()
       │         ├─ code-maintenance → run_agent() → build_graph()
       │         └─ local-file-assistant → create_model().invoke()
       ├─ POST /api/agent/jobs/{job_id}/cancel → request_cancel() → should_cancel
       ├─ GET /api/agent/jobs/{job_id}/calls[/{call_id}] → agent_llm_calls
       ├─ PATCH/DELETE /api/agent/chat-sessions/{id} → 重命名 / 关闭会话
       └─ GET /api/agent/jobs/{job_id} → get_job()

EventLog.write() → JSONL + event_callback()
  └─ _record_agent_event() / _finish_chat_execution()
       └─ 内存 job + SQLite agent_runs
```

## 7. 停止、模型调用留档与会话管理

**停止任务**：`POST /api/agent/jobs/{job_id}/cancel` 由 `request_cancel()` 调用 `threading.Event.set()`；`run_job()` / `agent_chat()` 通过 `_register_cancel()` 复用同一事件，并把 `event.is_set` 作为 `should_cancel` 传入 `run_agent()`。LangGraph 各节点入口调用 `check_cancelled()`，命中即抛出 `AgentCancelled`；`run_job()` 捕获后把 job 标记为 `cancelled`、把仍在运行的步骤标记为 `cancelled` 并追加“任务已停止”步骤。停止是协作式的：正在进行的单次模型调用不会被中断，会在该调用返回后生效。

**模型调用留档**：`build_graph()` 内的 `call_model()` 在每次 Planner/Coder 调用前后记录 role、provider、model、system prompt、user prompt、response、error、耗时以及 `prompt_tokens` / `completion_tokens` / `total_tokens` / `estimated`（来自响应 `usage_metadata` 或 `response_metadata.token_usage`，缺失时按字符数估算并标记），通过 `on_llm_call` 回调写入 `agent_llm_calls` 表；只读聊天的 `_chat_llm_call()` 记录完整消息转录与同一组 token 字段。对应的 action step 的 `details.call_id` 指回记录 ID，`details.tokens` 供前端显示单步 token。查询接口：`GET /api/agent/jobs/{job_id}/calls`（摘要列表）与 `GET /api/agent/jobs/{job_id}/calls/{call_id}`（完整请求与返回）。前端在聊天面板内用 `CallModal` 弹窗展示（“查看模型请求 / 返回”与“全部请求”），不再跳转新页面。

**Token 统计**：`job_usage(job_id)` 按 provider/model 聚合某次执行的 token；`get_job()` 返回 `usage` 字段（total + `by_model`，`online` 标记线上）。聊天消息新增 `execution_id` / `provider` / `model` / 三个 token 列与 `estimated`，`agent_chat_sessions` 结束一轮对话时把该轮 `job_usage` 写入 assistant 消息；`get_agent_chat_session()` 返回每条消息的 token 字段与会话级 `usage`（`session_usage()` 通过消息的 `execution_id` 关联 `agent_llm_calls` 聚合，保证多模型会话按模型分类）。会话列表额外返回 `total_tokens`。

**任务重试**：`POST /api/agent/jobs/{job_id}/retry` 的 body 可选覆盖 `task`、`planner_provider`/`planner_model`、`coder_provider`/`coder_model`；未提供的字段沿用原 job。仅 `failed`/`cancelled` 的 task job 可重试，重试会创建新 job 和新的 `thread_id`，workspace 保持不变。前端“✎ 修改任务/模型”会在失败提示内展开任务与双模型编辑表单。

**自动重试**：HTTP 客户端按 `MODEL_MAX_RETRIES` 重试传输失败；Planner 计划 JSON 校验失败会带校验错误再请求一次（repair）；Coder 返回的替换内容未通过校验时，按 `AGENT_STEP_ATTEMPTS`（默认 2，范围 1–4）重试，并把校验错误写回提示词。每次尝试都有独立 `call_id` 与 `attempt` 详情，最终失败的错误文本为“模型返回内容未通过校验（尝试 N 次）：…”。`run_job()` / `_finish_chat_execution()` 把仍在运行的步骤标记失败时，会把具体错误写入 `action` 与 `details.error`，前端直接显示。

**操作明细**：每个 action step 的 `details` 携带 file / symbol / method / task_index / attempt / changed_files 等字段，前端渲染为操作标签；文件标签可点击在编辑器中打开，任务完成后另有“更改文件”列表。

**工作区浏览与快速打开**：`GET /api/agent/workspace/files` 扫描工作区并返回扁平文件列表，供前端 Ctrl+P 文件搜索使用。索引只包含文本/源码扩展名（`SEARCHABLE_EXTENSIONS`），并跳过隐藏文件/目录与构建产物目录（`SEARCH_IGNORED_DIRECTORIES`：`.git`、`node_modules`、`build`、`bin`、`out`、`target`、`dist`、`intermediates` 等），上限 `MAX_WORKSPACE_SEARCH_FILES=3000`；因此 `.class`/`.dex` 等编译产物不会出现在结果里。`GET /api/agent/workspace/tree` 仍用于树形浏览。资源管理器行悬停的 `+` 按钮会把文件或文件夹的绝对路径加入聊天附件，文件夹由 `_read_attachments()` 展开并受附件数量/大小限制。

**输入优化**：`POST /api/agent/optimize`（`{"text": "...", "mode": "chat"|"task"}`）调用在线 DeepSeek 模型把草稿改写为更清晰、自包含的提示词并返回 `text`/`model`/`usage`；模型可用 `AGENT_OPTIMIZER_MODEL` 覆盖（默认 `deepseek-chat`），需要 `DEEPSEEK_API_KEY`（兼容 `DEEPSEEK_API_KEY_CP`）。前端输入框的“✨ 优化”按钮用返回结果替换输入内容，失败时在输入框上方显示原因。

**执行计划**：`POST /api/agent/plan`（`workspace`、`task`、可选 `provider`/`model`）只用在线 DeepSeek 模型与工作区文件列表生成计划，不发送任何上下文文件内容；返回 `summary`、`needs_context`、`context_files`（已校验存在）、`tasks` 与 `plan_text`。前端把计划单独展示，并提供把建议文件加入 Chat 上下文的按钮；后续 `POST /api/agent/chat` / `/run` 的 `plan` 字段会随提示词一起交给模型（chat 写入 system prompt，task 追加到任务文本）。

**会话管理**：`PATCH /api/agent/chat-sessions/{session_id}`（`{"title": "..."}`，最长 80 字符）重命名；`DELETE /api/agent/chat-sessions/{session_id}` 删除会话及其消息。前端会话栏悬停显示重命名与关闭按钮。

**界面状态恢复**：`agent_ui_state` 表保存 `workspace` 与 `session_id`，由 `GET/POST /api/agent/ui-state` 读写；`queue_agent()` 成功入队和 `agent_chat()` 成功保存会话时自动更新。前端启动时优先使用 URL 的 `workspace`/`session` 参数，其次请求该接口，最后回退 localStorage；工作区/会话变化时用 `history.replaceState` 把参数同步进 URL，因此普通刷新或换端口打开也能恢复上次工作区与会话。

相关文件：[`python_lib_server.py`](../python_lib_server.py)、[`web_server.py`](./web_server.py)、[`orchestrator.py`](./orchestrator.py)、[`event_log.py`](./event_log.py)、[`client.py`](./client.py)、[`context_slicing.py`](./context_slicing.py)。
