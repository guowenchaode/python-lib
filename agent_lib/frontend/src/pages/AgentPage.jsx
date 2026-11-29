import { useEffect, useMemo, useRef, useState } from "react";
import { requestJson } from "../api.js";
import { copyText } from "../clipboard.js";
import { formatDateTime } from "../formatDateTime.js";
import { formatDuration } from "../formatDuration.js";
import { highlightSource, languageOfPath } from "../highlight.js";
import ActionSteps from "../components/ActionSteps.jsx";
import ActivityBar from "../components/ActivityBar.jsx";
import FileSlicePicker from "../components/FileSlicePicker.jsx";
import MessageContent from "../components/MessageContent.jsx";
import SliceOutline from "../components/SliceOutline.jsx";
import QuickOpen from "../components/QuickOpen.jsx";
import CallModal from "../components/CallModal.jsx";
import Splitter, { usePanelSize } from "../components/Splitter.jsx";
import StatusBar from "../components/StatusBar.jsx";
import TokenUsage from "../components/TokenUsage.jsx";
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

function modelKey(provider, model) {
  return `${provider}::${model}`;
}

function splitModelKey(value) {
  const index = value.indexOf("::");
  if (index < 0) return { provider: "ollama", model: value };
  return { provider: value.slice(0, index), model: value.slice(index + 2) };
}

function buildModelOptions(localModels, remoteModels) {
  return [
    ...localModels.map((model) => ({
      provider: "ollama",
      model,
      label: `${model} · 本地`,
    })),
    ...remoteModels.map((model) => ({
      provider: "deepseek",
      model,
      label: `${model} · 线上`,
    })),
  ];
}

function resolveModelSelection(options, preferred, current, fallbackModel) {
  const candidates = [preferred, current].filter(Boolean);
  for (const candidate of candidates) {
    const match = options.find(
      (option) => option.provider === candidate.provider && option.model === candidate.model,
    );
    if (match) return match;
  }
  return (
    options.find((option) => option.model === fallbackModel) ||
    options[0] || { provider: "ollama", model: "" }
  );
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
        {kind === "chat" && item.total_tokens > 0
          ? ` · ${Number(item.total_tokens).toLocaleString()} tokens`
          : ""}
      </small>
    </button>
  );
}

export default function AgentPage() {
  const [models, setModels] = useState([]);
  const [deepseekModels, setDeepseekModels] = useState([]);
  const [plannerProvider, setPlannerProvider] = useState("ollama");
  const [plannerModel, setPlannerModel] = useState("");
  const [coderProvider, setCoderProvider] = useState("ollama");
  const [coderModel, setCoderModel] = useState("");
  const [composerConfigOpen, setComposerConfigOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(() => {
    try {
      return window.localStorage.getItem("agent.ui.history-open") !== "0";
    } catch {
      return true;
    }
  });
  const [sessionPage, setSessionPage] = useState(1);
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
  const [slices, setSlices] = useState([]);
  const [slicesLoading, setSlicesLoading] = useState(false);
  const [slicesError, setSlicesError] = useState("");
  const [slicesOpen, setSlicesOpen] = useState(true);
  const [slicesVersion, setSlicesVersion] = useState(0);
  const [renamingSessionId, setRenamingSessionId] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [callView, setCallView] = useState(null);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [sessionUsage, setSessionUsage] = useState(null);
  const [copiedMessageKey, setCopiedMessageKey] = useState(null);
  const [clock, setClock] = useState(Date.now());
  const [retryBusy, setRetryBusy] = useState(false);
  const editorScrollRef = useRef(null);
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [chatVisible, setChatVisible] = useState(true);
  const [activeSection, setActiveSection] = useState("explorer");

  const sidebar = usePanelSize("agent.ui.sidebar-width", 286, { min: 190, max: 560 });
  const chatPane = usePanelSize("agent.ui.chat-width", 452, { min: 330, max: 900 });
  const historyPane = usePanelSize("agent.ui.history-height", 208, { min: 90, max: 560 });
  const historyRail = usePanelSize("agent.ui.history-rail-width", 196, { min: 140, max: 340 });
  const chatEndRef = useRef(null);

  const sessionPageSize = 8;
  const sessionPageCount = Math.max(1, Math.ceil(chatSessions.length / sessionPageSize));
  const pagedSessions = chatSessions.slice(
    (sessionPage - 1) * sessionPageSize,
    sessionPage * sessionPageSize,
  );
  const isExecuting = Boolean(activeJobId) || jobSubmitting || chatSending;
  const availableModels = buildModelOptions(models, deepseekModels);

  async function refreshModels(preferred = {}) {
    setModelStatus("正在读取模型列表…");
    setModelError(false);
    try {
      const [localResult, remoteResult] = await Promise.all([
        requestJson("/api/agent/models?provider=ollama"),
        requestJson("/api/agent/models?provider=deepseek"),
      ]);
      const localModels = localResult.models;
      const remoteModels = remoteResult.models;
      const options = buildModelOptions(localModels, remoteModels);
      const planner = resolveModelSelection(
        options,
        preferred.planner,
        { provider: plannerProvider, model: plannerModel },
        preferredPlanner,
      );
      const coder = resolveModelSelection(
        options,
        preferred.coder,
        { provider: coderProvider, model: coderModel },
        preferredCoder,
      );
      setModels(localModels);
      setDeepseekModels(remoteModels);
      setPlannerProvider(planner.provider);
      setPlannerModel(planner.model);
      setCoderProvider(coder.provider);
      setCoderModel(coder.model);
      setTestModel((current) => localModels.includes(current) ? current : localModels[0] || "");
      setModelStatus(`本地 ${localModels.length} 个 · 线上 ${remoteModels.length} 个`);
      setModelError(options.length === 0);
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
    } else {
      // Restore the previous workspace and chat session.
      let storedWorkspace = "";
      let storedSession = "";
      try {
        storedWorkspace = window.localStorage.getItem("agent.ui.last-workspace") || "";
        storedSession = window.localStorage.getItem("agent.ui.last-session-id") || "";
      } catch {
        /* storage unavailable */
      }
      if (storedWorkspace) setWorkspace(storedWorkspace);
      if (storedSession) {
        loadChatSession(storedSession).catch(() => {
          try {
            window.localStorage.removeItem("agent.ui.last-session-id");
          } catch {
            /* ignore */
          }
        });
      }
    }
  }, []);

  useEffect(() => {
    function handleShortcut(event) {
      if (!event.ctrlKey || event.metaKey) return;
      const key = event.key.toLowerCase();
      if (key === "p" && !event.altKey && !event.shiftKey) {
        // Browsers map Ctrl+P to print; the file search takes over here.
        event.preventDefault();
        setQuickOpenVisible((visible) => !visible);
        return;
      }
      if (key !== "b") return;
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
    setSessionPage((page) => Math.min(page, sessionPageCount));
  }, [sessionPageCount]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agent.ui.history-open", historyOpen ? "1" : "0");
    } catch {
      /* ignore storage failures so the toggle keeps working */
    }
  }, [historyOpen]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: "end" });
  }, [chatMessages, activeJob?.action_steps?.length, activeJob?.status, chatError, jobError]);

  useEffect(() => {
    try {
      window.localStorage.setItem("agent.ui.last-workspace", workspace);
    } catch {
      /* ignore storage failures */
    }
  }, [workspace]);

  useEffect(() => {
    if (!activeJobId) return undefined;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeJobId, activeJob?.status]);

  useEffect(() => {
    let cancelled = false;
    setSlices([]);
    setSlicesError("");
    if (!preview?.path || !workspace.trim()) {
      setSlicesLoading(false);
      return undefined;
    }
    setSlicesLoading(true);
    const query = new URLSearchParams({
      workspace: workspace.trim(),
      path: preview.path,
    });
    requestJson(`/api/agent/workspace/slices?${query.toString()}`)
      .then((result) => {
        if (!cancelled) setSlices(result.slices || []);
      })
      .catch((error) => {
        if (!cancelled) setSlicesError(error.message);
      })
      .finally(() => {
        if (!cancelled) setSlicesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [preview?.path, workspace, slicesVersion]);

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
      try {
        window.localStorage.setItem("agent.ui.last-session-id", session.id);
      } catch {
        /* ignore storage failures */
      }
      setChatMessages(session.messages);
      setSessionUsage(session.usage || null);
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
      await refreshModels({
        planner: { provider: session.provider, model: session.model },
        coder: {
          provider: session.coder_provider || "ollama",
          model: session.coder_model,
        },
      });
      setJobError("");
      setChatError("");
    } catch (error) {
      setChatError(error.message);
      if (error.message.includes("not found")) {        try {
          window.localStorage.removeItem("agent.ui.last-session-id");
        } catch {
          /* ignore storage failures */
        }
      }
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
      setCoderProvider(job.coder_provider || "ollama");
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
    setSessionUsage(null);
    setChatInput("");
    setChatError("");
    setJobError("");
    setContextSlices([]);
    setActiveJobId(null);
    setActiveJob(null);
    setComposerMode("chat");
    setSessionPage(1);
    try {
      window.localStorage.removeItem("agent.ui.last-session-id");
    } catch {
      /* ignore storage failures */
    }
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

  function addTreeEntryToContext(entry) {
    const root = workspace.trim();
    if (!root) return;
    const separator = root.includes("\\") ? "\\" : "/";
    const absolute = `${root.replace(/[\\/]+$/, "")}${separator}${entry.path.replace(/^[\\/]+/, "")}`;
    setAttachments((current) => {
      if (current.some((item) => item.toLowerCase() === absolute.toLowerCase())) {
        return current;
      }
      if (current.length >= 20) {
        setChatError("最多添加 20 个附件（文件或文件夹）。");
        return current;
      }
      setChatError("");
      return [...current, absolute];
    });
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

  async function stopActiveJob() {
    if (!activeJobId) return;
    try {
      await requestJson(`/api/agent/jobs/${encodeURIComponent(activeJobId)}/cancel`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    } catch (error) {
      setJobError(error.message);
    }
  }

  async function retryActiveJob() {
    if (!activeJob?.id) return;
    setRetryBusy(true);
    setJobError("");
    try {
      const queued = await requestJson(
        `/api/agent/jobs/${encodeURIComponent(activeJob.id)}/retry`,
        { method: "POST", body: JSON.stringify({}) },
      );
      const now = new Date().toISOString();
      setActiveJob({
        ...activeJob,
        id: queued.job_id,
        thread_id: queued.thread_id || activeJob.thread_id,
        status: "queued",
        error: null,
        changed_files: [],
        action_steps: [],
        current_action: "等待后台执行",
        created_at: now,
        updated_at: now,
        usage: null,
      });
      setActiveJobId(queued.job_id);
      await refreshAgentHistory();
    } catch (error) {
      setJobError(error.message);
    } finally {
      setRetryBusy(false);
    }
  }

  function finishActiveJob() {
    setActiveJobId(null);
    setActiveJob(null);
    setJobError("");
    setComposerMode("chat");
  }

  function jumpToLine(line) {
    const container = editorScrollRef.current;
    if (!container) return;
    const target = container.querySelector(`[data-line="${line}"]`);
    if (target) target.scrollIntoView({ block: "center" });
  }

  function refreshSlices() {
    setSlicesVersion((version) => version + 1);
  }

  async function copyMessage(key, content) {
    const copied = await copyText(content);
    if (!copied) return;
    setCopiedMessageKey(key);
    window.setTimeout(() => setCopiedMessageKey(null), 1200);
  }

  function beginRename(item) {
    setRenamingSessionId(item.id);
    setRenameDraft(item.title || "");
  }

  async function submitRename(event, sessionId) {
    event.preventDefault();
    const title = renameDraft.trim();
    if (!title) return;
    try {
      const updated = await requestJson(
        `/api/agent/chat-sessions/${encodeURIComponent(sessionId)}`,
        { method: "PATCH", body: JSON.stringify({ title }) },
      );
      setChatSessions((current) =>
        current.map((item) =>
          item.id === sessionId ? { ...item, title: updated.title } : item,
        ),
      );
      setRenamingSessionId(null);
    } catch (error) {
      setChatError(error.message);
    }
  }

  async function closeSession(item) {
    if (!window.confirm(`关闭会话「${item.title || "未命名"}」？本地聊天记录会被删除。`)) {
      return;
    }
    try {
      await requestJson(`/api/agent/chat-sessions/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
      });
      setChatSessions((current) => current.filter((session) => session.id !== item.id));
      if (chatSessionId === item.id) startNewChat();
      if (renamingSessionId === item.id) setRenamingSessionId(null);
    } catch (error) {
      setChatError(error.message);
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
      coder_provider: coderProvider,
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
          coder_provider: coderProvider,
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
      setSessionPage(1);
      await refreshAgentHistory();
    } catch (error) {
      setActiveJobId(null);
      setActiveJob(null);
      setChatError(error.message);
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
          coder_provider: coderProvider,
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
        coder_provider: coderProvider,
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

  const language = languageOfPath(preview?.path);
  const highlightedLines = useMemo(
    () => (preview?.content ? highlightSource(preview.content, language) : null),
    [preview?.content, language],
  );
  const sliceRanges = useMemo(
    () =>
      slices
        .filter((slice) => slice.start_line && slice.end_line)
        .map((slice) => ({
          start: slice.start_line,
          end: slice.end_line,
          kind: slice.kind,
        })),
    [slices],
  );
  const sliceLineSet = useMemo(() => {
    const lines = new Set();
    for (const range of sliceRanges) {
      const end = Math.min(range.end, range.start + 3000);
      for (let line = range.start; line <= end; line += 1) lines.add(line);
    }
    return lines;
  }, [sliceRanges]);

  const activeActivity = activeSection === "chat"
    ? (chatVisible ? "chat" : "")
    : (sidebarVisible ? activeSection : "");

  const executionElapsed = (() => {
    if (!activeJob?.created_at) return null;
    const start = Date.parse(activeJob.created_at);
    if (!Number.isFinite(start)) return null;
    const running = !terminalStatuses.has(activeJob.status);
    const endTimestamp = running
      ? clock
      : Date.parse(activeJob.updated_at || activeJob.created_at);
    const end = Number.isFinite(endTimestamp) ? endTimestamp : clock;
    return Math.max(0, end - start);
  })();

  const streamError =
    chatError ||
    (jobError && (!activeJob || activeJob.status === "running") ? jobError : "");

  const breadcrumbSegments = (preview?.path || "")
    .split(/[\\/]/)
    .filter(Boolean);

  return (
    <main
      className={`agent-workbench${sidebarVisible ? "" : " sidebar-hidden"}${chatVisible ? "" : " chat-hidden"}`}
      style={{
        "--sidebar-width": `${sidebar.size}px`,
        "--chat-width": `${chatPane.size + (historyOpen ? historyRail.size + 5 : 0)}px`,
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
                <WorkspaceTree
                  workspace={workspace}
                  onOpenFile={openWorkspaceFile}
                  onAdd={addTreeEntryToContext}
                />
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
                onClick={() => setQuickOpenVisible(true)}
                disabled={!workspace.trim()}
                title="搜索文件 (Ctrl+P)"
              >
                ⌕ 搜索
              </button>
              <button
                type="button"
                className="editor-action"
                onClick={() => preview?.path && openWorkspaceFile(preview.path)}
                disabled={!preview}
                title="重新加载当前文件"
              >
                ↻ 刷新
              </button>
              <button
                type="button"
                className={`editor-action${slicesOpen ? " active" : ""}`}
                onClick={() => setSlicesOpen((open) => !open)}
                disabled={!preview}
                title="显示/隐藏代码切片面板"
              >
                切片
              </button>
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
                  <li><kbd>Ctrl</kbd>+<kbd>P</kbd> 搜索文件</li>
                  <li><kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> 显示/隐藏聊天面板</li>
                  <li>拖动面板之间的分隔条即可调整宽度，双击恢复默认</li>
                </ul>
              </div>
            )}

            {preview && !previewLoading && (
              <div className="editor-code">
                <div className="editor-scroll" tabIndex={0} ref={editorScrollRef}>
                  <pre aria-label={preview.path}>
                    {preview.content.split("\n").map((line, index) => {
                      const lineNumber = index + 1;
                      const tokens = highlightedLines?.[index];
                      const inSlice = sliceLineSet.has(lineNumber);
                      return (
                        <span
                          className={`source-line${inSlice ? " slice-line" : ""}`}
                          key={index}
                          data-line={lineNumber}
                        >
                          <span className="line-number">{lineNumber}</span>
                          <span className="line-content">
                            {tokens
                              ? tokens.map((token, tokenIndex) =>
                                  token.type ? (
                                    <span className={`tok-${token.type}`} key={tokenIndex}>
                                      {token.text}
                                    </span>
                                  ) : (
                                    <span key={tokenIndex}>{token.text}</span>
                                  ),
                                )
                              : (line || " ")}
                          </span>
                        </span>
                      );
                    })}
                  </pre>
                </div>
                {slicesOpen && (
                  <SliceOutline
                    path={preview.path}
                    slices={slices}
                    selectedSlices={contextSlices}
                    loading={slicesLoading}
                    error={slicesError}
                    onToggle={toggleContextSlice}
                    onJump={jumpToLine}
                    onRefresh={refreshSlices}
                  />
                )}
                <div className="editor-minimap" aria-hidden="true">
                  <div className="minimap-viewport" />
                  {sliceRanges.map((range, index) => (
                    <span
                      className={`minimap-slice ${range.kind}`}
                      key={`${range.start}-${range.end}-${index}`}
                      style={{
                        top: `${8 + (range.start - 1) * 2}px`,
                        height: `${Math.max(2, Math.min(400, (range.end - range.start + 1) * 2))}px`,
                      }}
                    />
                  ))}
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
                    className={`icon-button${historyOpen ? " active" : ""}`}
                    title={historyOpen ? "隐藏会话历史" : "显示会话历史"}
                    aria-label="切换会话历史"
                    aria-pressed={historyOpen}
                    onClick={() => setHistoryOpen((open) => !open)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2 4h12M2 8h12M2 12h12" />
                    </svg>
                  </button>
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
                <section className="chat-messages" aria-live="polite">
                  {chatMessages.map((item, index) => {
                    const messageKey = `${item.created_at}-${index}`;
                    return (
                      <article
                        className={`chat-message ${item.role}`}
                        key={messageKey}
                      >
                        <div className="message-heading">
                          <span className="message-role">
                            {item.role === "assistant" ? "Agent" : "You"}
                          </span>
                          <span className="message-meta">
                            {item.model && (
                              <span
                                className={`model-chip${item.online ? " online" : ""}`}
                                title={`${item.provider || "ollama"} / ${item.model}`}
                              >
                                {item.online ? "☁ 线上" : "⌂ 本地"} {item.model}
                              </span>
                            )}
                            {item.total_tokens > 0 && (
                              <span
                                className="token-chip"
                                title={`输入 ${Number(item.prompt_tokens || 0).toLocaleString()} · 输出 ${Number(item.completion_tokens || 0).toLocaleString()}${item.estimated ? "（估算）" : ""}`}
                              >
                                {item.estimated ? "≈ " : ""}
                                {Number(item.total_tokens).toLocaleString()} tokens
                              </span>
                            )}
                            <small>{formatDateTime(item.created_at)} · {item.client_ip}</small>
                            <button
                              type="button"
                              className="message-copy"
                              title="复制消息内容"
                              aria-label="复制消息内容"
                              onClick={() => copyMessage(messageKey, item.content)}
                            >
                              {copiedMessageKey === messageKey ? "✓" : "⧉"}
                            </button>
                          </span>
                        </div>
                        <MessageContent content={item.content} workspace={workspace} />
                      </article>
                    );
                  })}

                  {activeJob && (
                    <section className="inline-execution" aria-label="执行过程">
                      <div className="inline-execution-heading">
                        <span>执行过程</span>
                        <span className="inline-execution-actions">
                          {executionElapsed !== null && (
                            <span
                              className="execution-timer"
                              title="从任务开始到结束（或现在）的耗时"
                            >
                              ⏱ {formatDuration(executionElapsed)}
                            </span>
                          )}
                          <button
                            type="button"
                            className="call-link"
                            onClick={() => setCallView({ jobId: activeJob.id })}
                          >
                            全部请求
                          </button>
                          {isExecuting && (
                            <button
                              type="button"
                              className="inline-stop"
                              onClick={stopActiveJob}
                              title="停止当前任务"
                            >
                              ■ 停止
                            </button>
                          )}
                          <span className={`job-badge ${activeJob.status}`}>
                            {activeJob.status}
                          </span>
                        </span>
                      </div>
                      {activeJob.usage?.total_tokens > 0 && (
                        <TokenUsage
                          usage={activeJob.usage}
                          label="本次执行 token"
                          compact
                        />
                      )}
                      <ActionSteps
                        job={activeJob}
                        now={clock}
                        onOpenCall={(callId) =>
                          setCallView({ jobId: activeJob.id, callId })
                        }
                        onOpenFile={(file) =>
                          openWorkspaceFile(
                            file,
                            activeJob.workspace || workspace,
                          )
                        }
                      />
                      {activeJob.changed_files?.length > 0 && (
                        <div className="execution-changes">
                          <span>更改文件</span>
                          {activeJob.changed_files.map((file) => (
                            <button
                              type="button"
                              key={file}
                              title={`打开 ${file}`}
                              onClick={() =>
                                openWorkspaceFile(
                                  file,
                                  activeJob.workspace || workspace,
                                )
                              }
                            >
                              {file}
                            </button>
                          ))}
                        </div>
                      )}
                      {(activeJob.status === "failed" ||
                        activeJob.status === "cancelled") && (
                        <div className="execution-retry">
                          <p>
                            {activeJob.status === "failed"
                              ? "执行未能完成，是否重试？"
                              : "执行已停止，是否重新执行？"}
                          </p>
                          <div className="execution-retry-actions">
                            {activeJob.execution_type === "task" ? (
                              <button
                                type="button"
                                className="retry-button"
                                onClick={retryActiveJob}
                                disabled={retryBusy || isExecuting}
                              >
                                {retryBusy ? "重试中…" : "↻ 重试"}
                              </button>
                            ) : (
                              <span className="retry-hint">
                                聊天请求失败，请修改后重新发送消息。
                              </span>
                            )}
                            <button
                              type="button"
                              className="secondary"
                              onClick={finishActiveJob}
                            >
                              结束执行
                            </button>
                          </div>
                        </div>
                      )}
                    </section>
                  )}

                  {streamError && (
                    <article className="chat-message system-notice">
                      <div className="message-heading">
                        <span className="message-role">系统提示</span>
                        <button
                          type="button"
                          className="message-copy"
                          title="关闭提示"
                          aria-label="关闭提示"
                          onClick={() => {
                            setChatError("");
                            setJobError("");
                          }}
                        >
                          ×
                        </button>
                      </div>
                      <p>{streamError}</p>
                    </article>
                  )}

                  {!chatMessages.length && !activeJob && !streamError && (
                    <p className="chat-empty">
                      输入消息开始对话；切换到 Agent 模式可运行 Planner → Coder 工作流。
                    </p>
                  )}
                  <div ref={chatEndRef} />
                </section>
              </div>

              <form
                className="chat-composer"
                onSubmit={composerMode === "task" ? submitAgentTask : sendAgentChat}
              >
                {sessionUsage?.total_tokens > 0 && (
                  <TokenUsage usage={sessionUsage} label="会话 token" />
                )}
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

                {composerConfigOpen && (
                  <div className="composer-advanced">
                    <p className="config-status">
                      本地模型走 Ollama；线上模型走 DeepSeek API（需设置 DEEPSEEK_API_KEY）。
                      模型请求超时可设置 OLLAMA_TIMEOUT / DEEPSEEK_TIMEOUT（秒）。
                    </p>
                    {(plannerProvider === "deepseek" || coderProvider === "deepseek") && (
                      <p className="remote-warning">
                        DeepSeek 会接收消息、所选文件内容以及代码切片。
                      </p>
                    )}
                    <div className="model-test-row">
                      <select
                        value={testModel}
                        disabled={isExecuting}
                        onChange={(event) => setTestModel(event.target.value)}
                      >
                        {models.map((model) => <option key={model}>{model}</option>)}
                      </select>
                      <button
                        type="button"
                        onClick={runModelTest}
                        disabled={isExecuting || testBusy || !testModel}
                      >
                        {testBusy ? "测试中…" : "测试本地模型"}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => refreshModels()}
                        title="刷新模型列表"
                        disabled={isExecuting}
                      >
                        ↻
                      </button>
                    </div>
                    {testStatus && <p className="config-status">{testStatus}</p>}
                    {modelReply && <pre className="model-reply">{modelReply}</pre>}
                    {modelError && <p className="config-status error">{modelStatus}</p>}
                  </div>
                )}

                <div className="composer-box">
                  <div className="composer-modes">
                    <button
                      type="button"
                      className={composerMode === "chat" ? "selected" : ""}
                      disabled={isExecuting}
                      onClick={() => setComposerMode("chat")}
                    >
                      Chat
                    </button>
                    <button
                      type="button"
                      className={composerMode === "task" ? "selected" : ""}
                      disabled={isExecuting}
                      onClick={() => setComposerMode("task")}
                    >
                      Agent
                    </button>
                    <button
                      type="button"
                      className={`composer-config${composerConfigOpen ? " active" : ""}`}
                      title={composerConfigOpen ? "收起模型设置" : "更多模型设置"}
                      aria-label="更多模型设置"
                      aria-expanded={composerConfigOpen}
                      onClick={() => setComposerConfigOpen((open) => !open)}
                    >
                      ⚙
                    </button>
                  </div>
                  <div className="composer-models">
                    <label>
                      <span>Skill</span>
                      <select
                        value={skillId}
                        disabled={isExecuting}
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
                    <label>
                      <span>思考模型</span>
                      <select
                        value={availableModels.length ? modelKey(plannerProvider, plannerModel) : ""}
                        disabled={isExecuting || !availableModels.length}
                        onChange={(event) => {
                          const next = splitModelKey(event.target.value);
                          setPlannerProvider(next.provider);
                          setPlannerModel(next.model);
                        }}
                      >
                        {!availableModels.length && <option value="">无可用模型</option>}
                        {availableModels.map((option) => (
                          <option
                            key={modelKey(option.provider, option.model)}
                            value={modelKey(option.provider, option.model)}
                          >
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>执行模型</span>
                      <select
                        value={availableModels.length ? modelKey(coderProvider, coderModel) : ""}
                        disabled={isExecuting || !availableModels.length}
                        onChange={(event) => {
                          const next = splitModelKey(event.target.value);
                          setCoderProvider(next.provider);
                          setCoderModel(next.model);
                        }}
                      >
                        {!availableModels.length && <option value="">无可用模型</option>}
                        {availableModels.map((option) => (
                          <option
                            key={modelKey(option.provider, option.model)}
                            value={modelKey(option.provider, option.model)}
                          >
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {modelError && (
                    <p className="composer-model-error">
                      {modelStatus}
                      <button type="button" onClick={() => refreshModels()} disabled={isExecuting}>
                        重试
                      </button>
                    </p>
                  )}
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
                        ? "执行过程会实时显示在消息流中"
                        : "Enter 发送 · Shift+Enter 换行"}
                    </span>
                    <div className="composer-actions">
                      {isExecuting && activeJobId && (
                        <button
                          type="button"
                          className="composer-stop"
                          onClick={stopActiveJob}
                          title="停止当前任务"
                        >
                          ■ 停止
                        </button>
                      )}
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
                      <button
                        type="submit"
                        className="composer-send"
                        title="发送"
                        disabled={composerMode === "task"
                          ? isExecuting
                          : chatSending || !plannerModel}
                      >
                        {composerMode === "task"
                          ? (isExecuting ? "执行中…" : "运行 Agent")
                          : (chatSending ? "处理中…" : "发送")}
                      </button>
                    </div>
                  </div>
                </div>
              </form>

              {historyOpen && (
                <div className="chat-history-pane">
                  <Splitter
                    axis="x"
                    label="调整会话历史宽度"
                    onDelta={(delta) => historyRail.resizeBy(-delta)}
                    onReset={historyRail.reset}
                  />
                  <section
                    className="chat-history-rail"
                    style={{ width: `${historyRail.size}px` }}
                    aria-label="会话历史"
                  >
                    <div className="rail-header">
                      <span>会话历史</span>
                      <span className="rail-count">{chatSessions.length}</span>
                    </div>
                    {chatHistoryError && (
                      <p className="rail-empty error">{chatHistoryError}</p>
                    )}
                    <div className="rail-list">
                      {pagedSessions.map((item) => (
                        <div
                          className={`rail-session${chatSessionId === item.id ? " active" : ""}`}
                          key={item.id}
                        >
                          {renamingSessionId === item.id ? (
                            <form
                              className="rail-rename"
                              onSubmit={(event) => submitRename(event, item.id)}
                            >
                              <input
                                autoFocus
                                value={renameDraft}
                                maxLength={80}
                                onChange={(event) => setRenameDraft(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === "Escape") {
                                    event.preventDefault();
                                    setRenamingSessionId(null);
                                  }
                                }}
                                aria-label="会话名称"
                              />
                              <button type="submit" title="保存">✓</button>
                              <button
                                type="button"
                                title="取消"
                                onClick={() => setRenamingSessionId(null)}
                              >
                                ×
                              </button>
                            </form>
                          ) : (
                            <>
                              <SessionButton
                                item={item}
                                kind="chat"
                                active={chatSessionId === item.id}
                                onClick={() => loadChatSession(item.id)}
                              />
                              <div className="rail-session-actions">
                                <button
                                  type="button"
                                  title="重命名会话"
                                  aria-label={`重命名 ${item.title}`}
                                  onClick={() => beginRename(item)}
                                >
                                  ✎
                                </button>
                                <button
                                  type="button"
                                  title="关闭会话"
                                  aria-label={`关闭 ${item.title}`}
                                  onClick={() => closeSession(item)}
                                >
                                  ×
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      ))}
                      {!chatSessions.length && (
                        <p className="rail-empty">暂无聊天会话</p>
                      )}
                    </div>
                    <div className="rail-pager">
                      <button
                        type="button"
                        title="上一页"
                        aria-label="上一页"
                        disabled={sessionPage <= 1}
                        onClick={() => setSessionPage((page) => Math.max(1, page - 1))}
                      >
                        ‹
                      </button>
                      <span className="rail-page">{sessionPage} / {sessionPageCount}</span>
                      <button
                        type="button"
                        title="下一页"
                        aria-label="下一页"
                        disabled={sessionPage >= sessionPageCount}
                        onClick={() => setSessionPage((page) => Math.min(sessionPageCount, page + 1))}
                      >
                        ›
                      </button>
                    </div>
                  </section>
                </div>
              )}
            </aside>
          </>
        )}
      </div>

      {quickOpenVisible && (
        <QuickOpen
          workspace={workspace}
          onOpen={(path) => {
            setQuickOpenVisible(false);
            openWorkspaceFile(path);
          }}
          onClose={() => setQuickOpenVisible(false)}
        />
      )}

      {callView && (
        <CallModal
          jobId={callView.jobId}
          callId={callView.callId || null}
          onClose={() => setCallView(null)}
          onSelect={(callId) =>
            setCallView((current) => (current ? { ...current, callId } : current))
          }
        />
      )}

      <StatusBar
        workspace={workspace}
        preview={preview}
        job={activeJob}
        plannerProvider={plannerProvider}
        plannerModel={plannerModel}
        coderProvider={coderProvider}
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
