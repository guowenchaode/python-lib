import { useEffect, useMemo, useState } from "react";
import { requestJson } from "../api.js";
import { formatDateTime } from "../formatDateTime.js";
import ActionSteps from "../components/ActionSteps.jsx";
import ActivityBar from "../components/ActivityBar.jsx";
import FileSlicePicker from "../components/FileSlicePicker.jsx";
import MessageContent from "../components/MessageContent.jsx";
import Splitter, { usePanelSize } from "../components/Splitter.jsx";
import StatusBar from "../components/StatusBar.jsx";
import WorkspaceTree from "../components/WorkspaceTree.jsx";

const preferredPlanner = "deepseek-r1:8b";
const preferredCoder = "qwen2.5-coder:1.5b";
const terminalStatuses = new Set(["succeeded", "failed", "cancelled"]);
const maxContextSlices = 30;

function workspaceFileUrl(workspace, path) {
  const query = new URLSearchParams({ workspace, path });
  return `/api/agent/workspace/file?${query.toString()}`;
}

function fileNameOf(path) {
  if (!path) return "";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function extensionOf(path) {
  if (!path) return "";
  return (path.split(".").pop() || "").toLowerCase();
}

function folderNameOf(path) {
  if (!path) return "";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function SessionButton({ item, active, onClick, kind }) {
  const title = kind === "task" ? item.task : item.title;
  return (
    <button
      type="button"
      className={`session-item${active ? " active" : ""}`}
      onClick={onClick}
      title={title || "新建会话"}
    >
      <strong>{title || "新建会话"}</strong>
      <small>
        {formatDateTime(item.updated_at || item.created_at)}
        {item.client_ip ? ` · ${item.client_ip}` : ""}
        {kind === "task" ? ` · ${item.status}` : ` · ${item.skill_id}`}
      </small>
    </button>
  );
}

export default function AgentPage() {
  const [models, setModels] = useState([]);
  const [plannerModels, setPlannerModels] = useState([]);
  const [plannerProvider, setPlannerProvider] = useState("ollama");
  const [plannerModel, setPlannerModel] = useState("");
  const [coderModel, setCoderModel] = useState("");
  const [modelOptionsOpen, setModelOptionsOpen] = useState(false);
  const [testModel, setTestModel] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [modelStatus, setModelStatus] = useState("正在加载模型…");
  const [modelError, setModelError] = useState(false);
  const [testStatus, setTestStatus] = useState("");
  const [modelReply, setModelReply] = useState("");
  const [skills, setSkills] = useState([]);
  const [skillId, setSkillId] = useState("local-file-assistant");
  const [attachments, setAttachments] = useState([]);
  const [contextSlices, setContextSlices] = useState([]);
  const [chatSessionId, setChatSessionId] = useState(null);
  const [chatSessions, setChatSessions] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [composerMode, setComposerMode] = useState("chat");
  const [chatError, setChatError] = useState("");
  const [chatHistoryError, setChatHistoryError] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [jobSubmitting, setJobSubmitting] = useState(false);
  const [jobError, setJobError] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [agentHistory, setAgentHistory] = useState([]);
  const [historyError, setHistoryError] = useState("");
  const [activeJob, setActiveJob] = useState(null);
  const [activeJobId, setActiveJobId] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [chatVisible, setChatVisible] = useState(true);
  const [activeSection, setActiveSection] = useState("explorer");

  const sidebar = usePanelSize("agent.ui.sidebar-width", 286, { min: 190, max: 560 });
  const chatPane = usePanelSize("agent.ui.chat-width", 452, { min: 330, max: 900 });
  const historyPane = usePanelSize("agent.ui.history-height", 208, { min: 90, max: 560 });

  async function refreshModels(provider = plannerProvider, preferredModel = "") {
    setModelStatus("正在读取模型列表…");
    setModelError(false);
    try {
      const [plannerResult, coderResult] = await Promise.all([
        requestJson(`/api/agent/models?provider=${provider}`),
        requestJson("/api/agent/models?provider=ollama"),
      ]);
      const availablePlannerModels = plannerResult.models;
      const installed = coderResult.models;
      setPlannerModels(availablePlannerModels);
      setModels(installed);
      setPlannerModel((current) =>
        availablePlannerModels.includes(preferredModel) ? preferredModel :
          availablePlannerModels.includes(current) ? current :
            availablePlannerModels.includes(preferredPlanner) ? preferredPlanner :
              availablePlannerModels[0] || "",
      );
      setCoderModel((current) =>
        installed.includes(current) ? current :
          installed.includes(preferredCoder) ? preferredCoder : installed[0] || "",
      );
      setTestModel((current) => installed.includes(current) ? current : installed[0] || "");
      setModelStatus(
        `Planner/Chat ${availablePlannerModels.length} 个 · Coder ${installed.length} 个`,
      );
      setModelError(availablePlannerModels.length === 0 || installed.length === 0);
    } catch (error) {
      setModelStatus(error.message);
      setModelError(true);
    }
  }

  async function refreshAgentHistory() {
    try {
      const { sessions } = await requestJson("/api/agent/history");
      setAgentHistory(sessions);
      setHistoryError("");
    } catch (error) {
      setHistoryError(error.message);
    }
  }

  async function refreshChatSessions() {
    try {
      const { sessions } = await requestJson("/api/agent/chat-sessions");
      setChatSessions(sessions);
      setChatHistoryError("");
    } catch (error) {
      setChatHistoryError(error.message);
    }
  }

  async function refreshSkills() {
    try {
      const { skills: available } = await requestJson("/api/agent/skills");
      setSkills(available);
      if (!available.some((skill) => skill.id === skillId) && available.length) {
        setSkillId(available[0].id);
      }
    } catch (error) {
      setChatError(error.message);
    }
  }

  useEffect(() => {
    refreshModels();
    refreshAgentHistory();
    refreshChatSessions();
    refreshSkills();
    // Deep link: /agent/?workspace=D:\repo&file=path\to\file.py
    const query = new URLSearchParams(window.location.search);
    const linkedWorkspace = query.get("workspace");
    if (linkedWorkspace) {
      setWorkspace(linkedWorkspace);
      const linkedFile = query.get("file");
      if (linkedFile) openWorkspaceFile(linkedFile, linkedWorkspace);
    }
  }, []);

  useEffect(() => {
    function handleShortcut(event) {
      if (!event.ctrlKey || event.metaKey) return;
      if (event.key.toLowerCase() !== "b") return;
      event.preventDefault();
      if (event.altKey) {
        setActiveSection("chat");
        setChatVisible((visible) => !visible);
      } else {
        setSidebarVisible((visible) => !visible);
      }
    }
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  useEffect(() => {
    if (!activeJobId) return undefined;
    let cancelled = false;
    let timer;
    let notFoundAttempts = 0;

    async function refreshExecution() {
      try {
        const job = await requestJson(`/api/agent/jobs/${encodeURIComponent(activeJobId)}`);
        if (cancelled) return;
        setActiveJob(job);
        if (terminalStatuses.has(job.status)) {
          setActiveJobId(null);
          setJobSubmitting(false);
          await refreshAgentHistory();
          if (job.status === "succeeded") {
            setJobError("");
            if (preview?.path) {
              const changed = job.changed_files || [];
              if (!changed.length || changed.includes(preview.path)) {
                await openWorkspaceFile(preview.path);
              }
            }
          } else {
            setJobError(job.error || "Agent 任务失败。");
          }
          return;
        }
        timer = window.setTimeout(refreshExecution, 900);
      } catch (error) {
        if (cancelled) return;
        if (error.message === "Agent job not found" && notFoundAttempts < 10) {
          notFoundAttempts += 1;
          timer = window.setTimeout(refreshExecution, 300);
          return;
        }
        setJobError(`无法读取执行进度：${error.message}`);
        setActiveJobId(null);
        setJobSubmitting(false);
      }
    }

    refreshExecution();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeJobId]);

  async function loadChatSession(id) {
    try {
      const session = await requestJson(`/api/agent/chat-sessions/${encodeURIComponent(id)}`);
      setChatSessionId(session.id);
      setChatMessages(session.messages);
      setSkillId(session.skill_id);
      setComposerMode("chat");
      const sessionWorkspace = session.workspace || "";
      setWorkspace(sessionWorkspace);
      setAttachments(session.attachments);
      setContextSlices(session.context_slices || []);
      setPreview(null);
      if (session.current_file) {
        await openWorkspaceFile(session.current_file, sessionWorkspace);
      }
      setCoderModel(session.coder_model);
      setPlannerProvider(session.provider);
      setPlannerModel(session.model);
      if (session.last_execution_id) {
        const execution = await requestJson(
          `/api/agent/jobs/${encodeURIComponent(session.last_execution_id)}`,
        );
        setActiveJob(execution);
        setActiveJobId(
          terminalStatuses.has(execution.status) ? null : execution.id,
        );
      } else {
        setActiveJobId(null);
        setActiveJob(null);
      }
      if (session.provider !== plannerProvider) {
        await refreshModels(session.provider, session.model);
      }
      setChatError("");
    } catch (error) {
      setChatError(error.message);
    }
  }

  async function loadAgentRun(id) {
    try {
      const job = await requestJson(`/api/agent/jobs/${encodeURIComponent(id)}`);
      setActiveJob(job);
      setActiveJobId(terminalStatuses.has(job.status) ? null : job.id);
      setWorkspace(job.workspace);
      setPreview(null);
      setPlannerProvider(job.planner_provider);
      setPlannerModel(job.planner_model);
      setCoderModel(job.coder_model);
      setComposerMode("task");
      setJobError(job.error || "");
      if (job.status === "succeeded" && job.changed_files?.length) {
        await openWorkspaceFile(job.changed_files[0], job.workspace);
      }
    } catch (error) {
      setJobError(error.message);
    }
  }

  function startNewChat() {
    setChatSessionId(null);
    setChatMessages([]);
    setChatInput("");
    setChatError("");
    setContextSlices([]);
    setActiveJobId(null);
    setActiveJob(null);
    setComposerMode("chat");
  }

  async function browseFolder() {
    setPickerBusy(true);
    try {
      const result = await requestJson("/api/agent/pick-folder", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (result.workspace) {
        setWorkspace(result.workspace);
        setPreview(null);
      }
    } catch (error) {
      setJobError(error.message);
    } finally {
      setPickerBusy(false);
    }
  }

  async function pickAttachments(kind) {
    try {
      const { attachments: selected } = await requestJson("/api/agent/pick-attachments", {
        method: "POST",
        body: JSON.stringify({ kind }),
      });
      setAttachments((current) => [...new Set([...current, ...selected])]);
    } catch (error) {
      setChatError(error.message);
    }
  }

  async function openWorkspaceFile(path, workspacePath = workspace) {
    if (!workspacePath.trim()) return;
    setPreviewLoading(true);
    setPreviewError("");
    try {
      const file = await requestJson(workspaceFileUrl(workspacePath.trim(), path));
      setPreview(file);
    } catch (error) {
      setPreviewError(error.message);
    } finally {
      setPreviewLoading(false);
    }
  }

  function toggleContextSlice(slice) {
    const key = `${slice.path}:${slice.symbol}:${slice.line ?? ""}`;
    const exists = contextSlices.some(
      (item) => `${item.path}:${item.symbol}:${item.line ?? ""}` === key,
    );
    if (exists) {
      setContextSlices((current) =>
        current.filter(
          (item) => `${item.path}:${item.symbol}:${item.line ?? ""}` !== key,
        ),
      );
      return;
    }
    if (contextSlices.length >= maxContextSlices) {
      setChatError(`每个会话最多添加 ${maxContextSlices} 个代码切片。`);
      return;
    }
    setChatError("");
    setContextSlices((current) => [...current, slice]);
  }

  async function sendAgentChat(event) {
    event.preventDefault();
    const message = chatInput.trim();
    if (!message || !plannerModel) {
      setChatError("请选择 Planner/Chat 模型并输入消息。");
      return;
    }
    if (skillId === "code-maintenance" && !workspace.trim()) {
      setChatError("代码维护技能需要先选择 workspace。");
      return;
    }
    setChatSending(true);
    setChatError("");
    const executionId = window.crypto.randomUUID();
    setActiveJob({
      id: executionId,
      thread_id: chatSessionId || "new-session",
      task: message,
      workspace: workspace.trim(),
      planner_provider: plannerProvider,
      planner_model: plannerModel,
      coder_model: coderModel,
      status: "running",
      current_action: "正在处理聊天请求",
      action_steps: [],
    });
    setActiveJobId(executionId);
    try {
      const result = await requestJson("/api/agent/chat", {
        method: "POST",
        body: JSON.stringify({
          session_id: chatSessionId,
          execution_id: executionId,
          skill_id: skillId,
          message,
          provider: plannerProvider,
          model: plannerModel,
          coder_model: coderModel,
          workspace: workspace.trim() || null,
          attachments,
          current_file: preview?.path || null,
          context_slices: contextSlices,
        }),
      });
      setChatInput("");
      setChatSessionId(result.session_id);
      await loadChatSession(result.session_id);
      await refreshChatSessions();
      await refreshAgentHistory();
    } catch (error) {
      setChatError(error.message);
      try {
        const execution = await requestJson(
          `/api/agent/jobs/${encodeURIComponent(executionId)}`,
        );
        setActiveJob(execution);
        setActiveJobId(null);
      } catch (progressError) {
        setActiveJobId(null);
        setActiveJob(null);
        setChatError(`${error.message} · 进度读取失败：${progressError.message}`);
      }
    } finally {
      setChatSending(false);
    }
  }

  async function submitAgentTask(event) {
    event.preventDefault();
    const task = chatInput.trim();
    if (!workspace.trim() || !task || !plannerModel || !coderModel) {
      setJobError("执行任务需要 workspace、任务描述，以及 Planner 和 Coder 模型。");
      return;
    }
    setJobSubmitting(true);
    setJobError("");
    setComposerMode("task");
    try {
      const job = await requestJson("/api/agent/run", {
        method: "POST",
        body: JSON.stringify({
          workspace: workspace.trim(),
          task,
          planner_provider: plannerProvider,
          planner_model: plannerModel,
          coder_model: coderModel,
        }),
      });
      setChatInput("");
      setActiveJob({
        ...job,
        id: job.job_id,
        task,
        workspace,
        planner_provider: plannerProvider,
        planner_model: plannerModel,
        coder_model: coderModel,
        action_steps: [],
      });
      setActiveJobId(job.job_id);
      await refreshAgentHistory();
    } catch (error) {
      setJobError(error.message);
      setJobSubmitting(false);
    }
  }

  async function runModelTest() {
    setTestBusy(true);
    setTestStatus("正在向所选模型发送测试请求…");
    setModelReply("");
    try {
      const result = await requestJson("/api/agent/test-model", {
        method: "POST",
        body: JSON.stringify({ model: testModel, provider: "ollama" }),
      });
      setModelReply(`${result.model}\n\n${result.reply}`);
      setTestStatus("模型连接成功。");
    } catch (error) {
      setTestStatus(error.message);
    } finally {
      setTestBusy(false);
    }
  }

  function handleActivitySelect(id) {
    if (id === "chat") {
      setChatVisible((visible) => (activeSection === "chat" ? !visible : true));
      setActiveSection("chat");
      return;
    }
    setSidebarVisible((visible) => (activeSection === id ? !visible : true));
    setActiveSection(id);
  }

  function showSidebarSection(id) {
    setActiveSection(id);
    setSidebarVisible(true);
  }

  const minimapLines = useMemo(() => {
    if (!preview?.content) return [];
    return preview.content
      .split("\n")
      .slice(0, 2500)
      .map((line) => {
        const expanded = line.replace(/\t/g, "    ");
        const indent = expanded.length - expanded.trimStart().length;
        return {
          indent: Math.min(34, indent * 0.55),
          width: Math.max(2, Math.min(62, expanded.trim().length * 0.62)),
        };
      });
  }, [preview]);

  const activeActivity = activeSection === "chat"
    ? (chatVisible ? "chat" : "")
    : (sidebarVisible ? activeSection : "");

  const breadcrumbSegments = (preview?.path || "")
    .split(/[\\/]/)
    .filter(Boolean);

  return (
    <main
      className={`agent-workbench${sidebarVisible ? "" : " sidebar-hidden"}${chatVisible ? "" : " chat-hidden"}`}
      style={{
        "--sidebar-width": `${sidebar.size}px`,
        "--chat-width": `${chatPane.size}px`,
      }}
    >
      <div className="workbench-body">
        <ActivityBar active={activeActivity} onSelect={handleActivitySelect} />

        {sidebarVisible && (
          <>
            <aside className="workbench-sidebar" aria-label="资源管理器">
              <section className="sidebar-section explorer-section">
                <div className="sidebar-heading">
                  <h2>资源管理器</h2>
                  <div className="sidebar-heading-actions">
                    <button
                      type="button"
                      className="icon-button"
                      title="选择工作区文件夹"
                      aria-label="选择工作区文件夹"
                      onClick={browseFolder}
                      disabled={pickerBusy}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M1.5 4.2h5l1.4 1.6h6.6v7.5h-13Z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      title="收起侧边栏 (Ctrl+B)"
                      aria-label="收起侧边栏"
                      onClick={() => setSidebarVisible(false)}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M6 3 3 8l3 5" />
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="workspace-root">
                  <input
                    aria-label="Workspace folder"
                    value={workspace}
                    onChange={(event) => {
                      setWorkspace(event.target.value);
                      setPreview(null);
                    }}
                    placeholder="Workspace folder path"
                    spellCheck="false"
                  />
                  <button
                    type="button"
                    className="secondary"
                    onClick={browseFolder}
                    disabled={pickerBusy}
                    title="浏览文件夹"
                  >
                    浏览
                  </button>
                </div>
                <WorkspaceTree workspace={workspace} onOpenFile={openWorkspaceFile} />
              </section>

              <Splitter
                axis="y"
                label="调整执行历史高度"
                onDelta={(delta) => historyPane.resizeBy(-delta)}
                onReset={historyPane.reset}
              />

              <section
                className="sidebar-section history-section"
                style={{ height: `${historyPane.size}px` }}
                aria-label="执行历史"
              >
                <div className="sidebar-heading">
                  <h2>执行历史</h2>
                  <span className="sidebar-count">{agentHistory.length}</span>
                </div>
                {historyError && <p className="sidebar-message error">{historyError}</p>}
                <div className="history-list">
                  {agentHistory.map((item) => (
                    <SessionButton
                      key={item.id}
                      item={item}
                      kind="task"
                      active={activeJob?.id === item.id}
                      onClick={() => loadAgentRun(item.id)}
                    />
                  ))}
                  {!agentHistory.length && (
                    <p className="sidebar-message">暂无执行任务</p>
                  )}
                </div>
              </section>
            </aside>

            <Splitter
              axis="x"
              label="调整侧边栏宽度"
              onDelta={sidebar.resizeBy}
              onReset={sidebar.reset}
            />
          </>
        )}

        <section className="editor-main" aria-label="编辑器">
          <div className="editor-tabbar" role="tablist">
            <div
              className="editor-tab active"
              role="tab"
              aria-selected="true"
              title={preview?.path || "欢迎"}
            >
              <span className={`file-dot ${extensionOf(preview?.path) || "plain"}`} />
              <span className="editor-tab-name">
                {preview ? fileNameOf(preview.path) : "欢迎"}
              </span>
              {preview && (
                <span className="editor-tab-meta">
                  {preview.size.toLocaleString()} B
                </span>
              )}
              {preview && (
                <button
                  type="button"
                  className="editor-tab-close"
                  title="关闭文件"
                  aria-label="关闭文件"
                  onClick={() => setPreview(null)}
                >
                  ×
                </button>
              )}
            </div>
            <div className="editor-tab-fill" />
            <div className="editor-tab-actions">
              <button
                type="button"
                className="editor-action"
                onClick={browseFolder}
                disabled={pickerBusy}
                title="选择工作区文件夹"
              >
                打开文件夹
              </button>
            </div>
          </div>

          <div className="editor-breadcrumbs" aria-label="面包屑">
            <span className="breadcrumb-root">
              {folderNameOf(workspace) || "未选择工作区"}
            </span>
            {breadcrumbSegments.map((segment, index) => (
              <span className="breadcrumb-segment" key={`${segment}-${index}`}>
                <span className="breadcrumb-sep">›</span>
                {segment}
              </span>
            ))}
          </div>

          <div className="editor-surface">
            {previewError && <p className="editor-error">{previewError}</p>}
            {previewLoading && <p className="editor-muted editor-message">正在加载文件…</p>}

            {!preview && !previewLoading && (
              <div className="editor-welcome">
                <h1>python-lib</h1>
                <p className="welcome-subtitle">本地 AI 代码工作台 · Ollama 驱动</p>
                <p className={`model-health${modelError ? " error" : ""}`}>{modelStatus}</p>
                <div className="welcome-actions">
                  <button type="button" onClick={browseFolder} disabled={pickerBusy}>
                    打开文件夹
                  </button>
                  <button
                    type="button"
                    className="link"
                    onClick={() => showSidebarSection("history")}
                  >
                    查看执行历史
                  </button>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setActiveSection("chat");
                      setChatVisible(true);
                    }}
                  >
                    打开 Copilot Chat
                  </button>
                </div>
                <ul className="welcome-shortcuts">
                  <li><kbd>Ctrl</kbd>+<kbd>B</kbd> 显示/隐藏侧边栏</li>
                  <li><kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> 显示/隐藏聊天面板</li>
                  <li>拖动面板之间的分隔条即可调整宽度，双击恢复默认</li>
                </ul>
              </div>
            )}

            {preview && !previewLoading && (
              <div className="editor-code">
                <div className="editor-scroll" tabIndex={0}>
                  <pre aria-label={preview.path}>
                    {preview.content.split("\n").map((line, index) => (
                      <span className="source-line" key={index}>
                        <span className="line-number">{index + 1}</span>
                        <span className="line-content">{line || " "}</span>
                      </span>
                    ))}
                  </pre>
                </div>
                <div className="editor-minimap" aria-hidden="true">
                  <div className="minimap-viewport" />
                  {minimapLines.map((line, index) => (
                    <span
                      className="minimap-line"
                      key={index}
                      style={{ marginLeft: line.indent, width: line.width }}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>

        {chatVisible && (
          <>
            <Splitter
              axis="x"
              label="调整聊天面板宽度"
              onDelta={(delta) => chatPane.resizeBy(-delta)}
              onReset={chatPane.reset}
            />

            <aside className="agent-chat-pane" aria-label="Copilot Chat">
              <header className="chat-header">
                <div className="chat-header-title">
                  <svg className="chat-header-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 2.8l1.7 5.1 5.1 1.7-5.1 1.7L12 16.4l-1.7-5.1L5.2 9.6l5.1-1.7Z" />
                    <path d="M18.4 15.2l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" />
                  </svg>
                  <span>COPILOT CHAT</span>
                </div>
                <div className="chat-header-actions">
                  <button
                    type="button"
                    className="icon-button"
                    title="新建会话"
                    aria-label="新建会话"
                    onClick={startNewChat}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M8 3v10M3 8h10" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title="隐藏聊天面板 (Ctrl+Alt+B)"
                    aria-label="隐藏聊天面板"
                    onClick={() => setChatVisible(false)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M10 3l5 5-5 5" />
                    </svg>
                  </button>
                </div>
              </header>

              <div className="chat-scroll">
                <section className="chat-block">
                  <div className="chat-block-heading">
                    <h3>会话历史</h3>
                    <button type="button" className="chat-link" onClick={startNewChat}>
                      + 新建
                    </button>
                  </div>
                  {chatHistoryError && <p className="sidebar-message error">{chatHistoryError}</p>}
                  <div className="chat-session-list">
                    {chatSessions.map((item) => (
                      <SessionButton
                        key={item.id}
                        item={item}
                        kind="chat"
                        active={chatSessionId === item.id}
                        onClick={() => loadChatSession(item.id)}
                      />
                    ))}
                    {!chatSessions.length && (
                      <p className="sidebar-message">暂无聊天会话</p>
                    )}
                  </div>
                </section>

                {activeJob && (
                  <section className="chat-block chat-execution">
                    <div className="chat-block-heading">
                      <h3>执行步骤</h3>
                      <span className={`job-badge ${activeJob.status}`}>
                        {activeJob.status}
                      </span>
                    </div>
                    <p className="chat-block-hint">
                      显示可观察的计划、模型调用、检查与文件写入记录。
                    </p>
                    <div className="chat-steps">
                      <ActionSteps job={activeJob} />
                    </div>
                  </section>
                )}

                <section className="chat-block">
                  <div className="chat-block-heading">
                    <h3>模型与技能</h3>
                    <button
                      type="button"
                      className="icon-button model-options-toggle"
                      title={modelOptionsOpen ? "隐藏模型选项" : "显示模型选项"}
                      aria-label="模型选项"
                      aria-expanded={modelOptionsOpen}
                      onClick={() => setModelOptionsOpen((open) => !open)}
                    >
                      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none">
                        <path d="M3 4h10M3 8h10M3 12h10" />
                        <path d="M6 4v0M10 8v0M7 12v0" strokeWidth="3" strokeLinecap="round" />
                      </svg>
                    </button>
                  </div>
                  <label className="skill-config">
                    <span>Skill</span>
                    <select
                      value={skillId}
                      onChange={(event) => {
                        if (chatSessionId) startNewChat();
                        setSkillId(event.target.value);
                      }}
                    >
                      {skills.map((skill) => (
                        <option key={skill.id} value={skill.id}>{skill.name}</option>
                      ))}
                    </select>
                  </label>
                  {modelOptionsOpen && (
                    <div className="model-options">
                      {plannerProvider === "deepseek" && (
                        <p className="remote-warning">
                          DeepSeek 会接收消息和所选文件内容。
                        </p>
                      )}
                      <div className="config-grid">
                        <label>
                          Planner / Chat provider
                          <select
                            value={plannerProvider}
                            onChange={(event) => {
                              const provider = event.target.value;
                              setPlannerProvider(provider);
                              setPlannerModel("");
                              refreshModels(provider);
                            }}
                          >
                            <option value="ollama">Ollama</option>
                            <option value="deepseek">DeepSeek API</option>
                          </select>
                        </label>
                        <label>
                          Planner / Chat model
                          <select
                            value={plannerModel}
                            onChange={(event) => setPlannerModel(event.target.value)}
                          >
                            {plannerModels.map((model) => <option key={model}>{model}</option>)}
                          </select>
                        </label>
                        <label>
                          Coder (Ollama)
                          <select
                            value={coderModel}
                            onChange={(event) => setCoderModel(event.target.value)}
                          >
                            {models.map((model) => <option key={model}>{model}</option>)}
                          </select>
                        </label>
                      </div>
                      <details className="model-test">
                        <summary>模型连接测试</summary>
                        <div className="model-test-row">
                          <select
                            value={testModel}
                            onChange={(event) => setTestModel(event.target.value)}
                          >
                            {models.map((model) => <option key={model}>{model}</option>)}
                          </select>
                          <button
                            type="button"
                            onClick={runModelTest}
                            disabled={testBusy || !testModel}
                          >
                            {testBusy ? "测试中…" : "测试"}
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => refreshModels()}
                            title="刷新模型列表"
                          >
                            ↻
                          </button>
                        </div>
                        {testStatus && <p className="config-status">{testStatus}</p>}
                        {modelReply && <pre className="model-reply">{modelReply}</pre>}
                      </details>
                      {modelError && <p className="config-status error">{modelStatus}</p>}
                    </div>
                  )}
                </section>

                <section className="chat-messages" aria-live="polite">
                  {chatMessages.map((item, index) => (
                    <article
                      className={`chat-message ${item.role}`}
                      key={`${item.created_at}-${index}`}
                    >
                      <div className="message-heading">
                        <span className="message-role">
                          {item.role === "assistant" ? "Agent" : "You"}
                        </span>
                        <small>{formatDateTime(item.created_at)} · {item.client_ip}</small>
                      </div>
                      <MessageContent content={item.content} workspace={workspace} />
                    </article>
                  ))}
                  {!chatMessages.length && (
                    <p className="chat-empty">
                      发送消息开始聊天；切换到“执行任务”运行 Planner → Coder 工作流。
                    </p>
                  )}
                </section>
              </div>

              <form
                className="chat-composer"
                onSubmit={composerMode === "task" ? submitAgentTask : sendAgentChat}
              >
                {preview?.path && (
                  <div className="composer-context">
                    <span className="context-chip" title={preview.path}>
                      当前模块概览已加入上下文 · {fileNameOf(preview.path)}
                    </span>
                  </div>
                )}
                {preview?.path && (
                  <FileSlicePicker
                    workspace={workspace.trim()}
                    path={preview.path}
                    selectedSlices={contextSlices}
                    onToggle={toggleContextSlice}
                  />
                )}
                {contextSlices.length > 0 && (
                  <div className="composer-context">
                    {contextSlices.map((slice) => (
                      <button
                        type="button"
                        className="context-chip removable"
                        key={`${slice.path}:${slice.symbol}:${slice.line ?? ""}`}
                        title={`移除 ${slice.path} · ${slice.symbol}`}
                        onClick={() => toggleContextSlice(slice)}
                      >
                        {slice.symbol} ×
                      </button>
                    ))}
                  </div>
                )}
                {attachments.length > 0 && (
                  <div className="composer-context">
                    {attachments.map((path) => (
                      <button
                        type="button"
                        className="context-chip removable"
                        key={path}
                        title={`移除 ${path}`}
                        onClick={() => setAttachments((current) =>
                          current.filter((item) => item !== path))}
                      >
                        {path.split(/[\\/]/).pop()} ×
                      </button>
                    ))}
                  </div>
                )}

                <div className="composer-box">
                  <div className="composer-modes">
                    <button
                      type="button"
                      className={composerMode === "chat" ? "selected" : ""}
                      onClick={() => setComposerMode("chat")}
                    >
                      Chat
                    </button>
                    <button
                      type="button"
                      className={composerMode === "task" ? "selected" : ""}
                      onClick={() => setComposerMode("task")}
                    >
                      执行任务
                    </button>
                    {composerMode === "chat" && (
                      <>
                        <button
                          type="button"
                          className="composer-attach"
                          title="添加文件"
                          onClick={() => pickAttachments("files")}
                        >
                          + 文件
                        </button>
                        <button
                          type="button"
                          className="composer-attach"
                          title="添加文件夹"
                          onClick={() => pickAttachments("folder")}
                        >
                          + 目录
                        </button>
                      </>
                    )}
                  </div>
                  <textarea
                    aria-label={composerMode === "task" ? "执行任务描述" : "聊天消息"}
                    value={chatInput}
                    onChange={(event) => setChatInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.currentTarget.form.requestSubmit();
                      }
                    }}
                    placeholder={composerMode === "task"
                      ? "描述要由 Planner 规划、Coder 实现的任务…"
                      : "输入消息；可询问所选文件内容…"}
                  />
                  <div className="composer-footer">
                    <span className="composer-hint">
                      {composerMode === "task"
                        ? "执行过程会实时显示在执行步骤中"
                        : "Enter 发送 · Shift+Enter 换行"}
                    </span>
                    <button
                      type="submit"
                      className="composer-send"
                      title="发送"
                      disabled={composerMode === "task"
                        ? jobSubmitting || Boolean(activeJobId)
                        : chatSending || !plannerModel}
                    >
                      {composerMode === "task"
                        ? (jobSubmitting || activeJobId ? "执行中…" : "运行 Agent")
                        : (chatSending ? "处理中…" : "发送")}
                    </button>
                  </div>
                </div>
                {chatError && <p className="chat-error">{chatError}</p>}
                {jobError && <p className="chat-error">{jobError}</p>}
              </form>
            </aside>
          </>
        )}
      </div>

      <StatusBar
        workspace={workspace}
        preview={preview}
        job={activeJob}
        plannerModel={plannerModel}
        coderModel={coderModel}
        modelError={modelError}
        chatVisible={chatVisible}
        sidebarVisible={sidebarVisible}
        onToggleChat={() => setChatVisible((visible) => !visible)}
        onToggleSidebar={() => setSidebarVisible((visible) => !visible)}
      />
    </main>
  );
}
