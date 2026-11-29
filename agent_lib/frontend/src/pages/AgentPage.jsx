import { useEffect, useMemo, useRef, useState } from "react";
import { requestJson } from "../api.js";
import { copyText } from "../clipboard.js";
import { formatDateTime } from "../formatDateTime.js";
import { formatDuration } from "../formatDuration.js";
import { highlightSource, languageOfPath } from "../highlight.js";
import ActionSteps from "../components/ActionSteps.jsx";
import ActivityBar from "../components/ActivityBar.jsx";
import FileSlicePicker from "../components/FileSlicePicker.jsx";
import ExecutionFlow from "../components/ExecutionFlow.jsx";
import MessageContent from "../components/MessageContent.jsx";
import MessagePopup from "../components/MessagePopup.jsx";
import SliceOutline from "../components/SliceOutline.jsx";
import QuickOpen from "../components/QuickOpen.jsx";
import CallModal from "../components/CallModal.jsx";
import Splitter, { usePanelSize } from "../components/Splitter.jsx";
import StatusBar from "../components/StatusBar.jsx";
import TokenUsage from "../components/TokenUsage.jsx";
import WorkspaceTree from "../components/WorkspaceTree.jsx";

const preferredPlanner = { provider: "deepseek", model: "deepseek-reasoner" };
const preferredCoder = { provider: "ollama", model: "qwen2.5-coder:1.5b" };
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

function resolveModelSelection(options, preferred, current, fallback) {
  const fallbackPreference =
    typeof fallback === "string" ? { model: fallback } : fallback;
  const candidates = [preferred, current, fallbackPreference].filter(Boolean);
  for (const candidate of candidates) {
    const match = options.find(
      (option) =>
        option.provider === candidate.provider &&
        option.model === candidate.model,
    );
    if (match) return match;
  }
  return (
    options.find((option) => option.model === fallbackPreference?.model) ||
    options[0] ||
    { provider: "ollama", model: "" }
  );
}

function syncUrl({ workspace, session }) {
  if (typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (workspace) params.set("workspace", workspace);
  else params.delete("workspace");
  if (session) params.set("session", session);
  else params.delete("session");
  params.delete("file");
  const search = params.toString();
  const next = `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
  window.history.replaceState(null, "", next);
}

function persistUiState(payload) {
  requestJson("/api/agent/ui-state", {
    method: "POST",
    body: JSON.stringify(payload),
  }).catch(() => {
    /* local restore still works if the server rejects the update */
  });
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
  const [plannerProvider, setPlannerProvider] = useState("deepseek");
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
  const [chatSessionTitle, setChatSessionTitle] = useState("");
  const [chatSessions, setChatSessions] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [composerMode, setComposerMode] = useState("chat");
  const [chatError, setChatError] = useState("");
  const [chatHistoryError, setChatHistoryError] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [messageQueue, setMessageQueue] = useState([]);
  const [inputHistory, setInputHistory] = useState([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyDraftRef = useRef("");
  const [jobSubmitting, setJobSubmitting] = useState(false);
  const [jobError, setJobError] = useState("");
  const [testBusy, setTestBusy] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [agentHistory, setAgentHistory] = useState([]);
  const [historyError, setHistoryError] = useState("");
  const [activeJob, setActiveJob] = useState(null);
  const [activeJobId, setActiveJobId] = useState(null);
  const [preview, setPreview] = useState(null);
  const [contextFile, setContextFile] = useState("");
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
  const [messageModal, setMessageModal] = useState(null);
  const [optimizeBusy, setOptimizeBusy] = useState(false);
  const [optimizeStatus, setOptimizeStatus] = useState(null);
  const chatInputRef = useRef(null);
  const [clock, setClock] = useState(Date.now());
  const [retryBusy, setRetryBusy] = useState(false);
  const [retryEditing, setRetryEditing] = useState(false);
  const [retryTask, setRetryTask] = useState("");
  const [retryPlanner, setRetryPlanner] = useState("");
  const [retryCoder, setRetryCoder] = useState("");
  const [executionDetailOpen, setExecutionDetailOpen] = useState(false);
  const [chatMaximized, setChatMaximized] = useState(false);
  const [autoPlan, setAutoPlan] = useState(() => {
    try {
      const stored = window.localStorage.getItem("agent.ui.auto-plan");
      return stored === null ? true : stored === "1";
    } catch {
      return true;
    }
  });
  const [flowVisible, setFlowVisible] = useState(false);
  const [taskConcurrency, setTaskConcurrency] = useState(() => {
    try {
      const stored = Number(window.localStorage.getItem("agent.ui.task-concurrency"));
      return stored >= 1 && stored <= 8 ? stored : 3;
    } catch {
      return 3;
    }
  });
  const [planPreview, setPlanPreview] = useState(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState("");
  const [modelTestResults, setModelTestResults] = useState({});
  const [modelTestBusy, setModelTestBusy] = useState({});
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

    // Deep link: /agent/?workspace=D:\repo&file=path\to\file.py&session=<id>
    const query = new URLSearchParams(window.location.search);
    const linkedWorkspace = query.get("workspace");
    const linkedSession = query.get("session");
    const linkedFile = query.get("file");

    async function restoreUiState() {
      if (linkedSession) {
        await loadChatSession(linkedSession);
        return;
      }
      if (linkedWorkspace) {
        setWorkspace(linkedWorkspace);
        if (linkedFile) openWorkspaceFile(linkedFile, linkedWorkspace);
        return;
      }
      try {
        const state = await requestJson("/api/agent/ui-state");
        if (state.workspace) setWorkspace(state.workspace);
        if (state.session_id) {
          await loadChatSession(state.session_id);
          return;
        }
        if (state.workspace) return;
      } catch {
        /* fall back to localStorage below */
      }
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

    restoreUiState();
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
    if (!activeJob) return;
    setRetryTask(activeJob.task || "");
    setRetryPlanner(
      modelKey(activeJob.planner_provider || "ollama", activeJob.planner_model || ""),
    );
    setRetryCoder(
      modelKey(activeJob.coder_provider || "ollama", activeJob.coder_model || ""),
    );
    setRetryEditing(false);
    setExecutionDetailOpen(!terminalStatuses.has(activeJob.status));
  }, [activeJob?.id, activeJob?.status]);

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
    const trimmed = workspace.trim();
    if (!trimmed) return undefined;
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem("agent.ui.last-workspace", trimmed);
      } catch {
        /* ignore storage failures */
      }
      persistUiState({ workspace: trimmed });
      syncUrl({ workspace: trimmed, session: chatSessionId });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [workspace, chatSessionId]);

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
    if (!contextFile || !workspace.trim()) {
      setSlicesLoading(false);
      return undefined;
    }
    setSlicesLoading(true);
    const query = new URLSearchParams({
      workspace: workspace.trim(),
      path: contextFile,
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
  }, [contextFile, workspace, slicesVersion]);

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
      setChatSessionTitle(session.title || "未命名会话");
      setChatMessages(session.messages);
      setSessionUsage(session.usage || null);
      setSkillId(session.skill_id);
      setComposerMode("chat");
      const sessionWorkspace = session.workspace || "";
      setWorkspace(sessionWorkspace);
      try {
        window.localStorage.setItem("agent.ui.last-session-id", session.id);
      } catch {
        /* ignore storage failures */
      }
      persistUiState({
        workspace: sessionWorkspace,
        session_id: session.id,
      });
      syncUrl({ workspace: sessionWorkspace, session: session.id });
      setAttachments(session.attachments);
      setContextSlices(session.context_slices || []);
      setPreview(null);
      setContextFile("");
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
      setMessageQueue([]);
      setWorkspace(job.workspace);
      setPreview(null);
      setContextFile("");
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
    setChatSessionTitle("");
    setMessageQueue([]);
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
    persistUiState({ session_id: "" });
    syncUrl({ workspace: workspace.trim(), session: null });
  }

  async function clearChatView() {
    if (
      isExecuting &&
      !window.confirm("任务仍在执行，清空页面消息后后台任务会继续运行。确定清空？")
    ) {
      return;
    }
    if (chatSessionId) {
      try {
        await requestJson(
          `/api/agent/chat-sessions/${encodeURIComponent(chatSessionId)}/clear`,
          { method: "POST", body: JSON.stringify({}) },
        );
      } catch (error) {
        setChatError(error.message);
        return;
      }
    }
    setChatMessages([]);
    setSessionUsage(null);
    setChatError("");
    setJobError("");
    setOptimizeStatus(null);
    setActiveJob(null);
    setActiveJobId(null);
    setFlowVisible(false);
    setExecutionDetailOpen(false);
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
        setContextFile("");
      }
    } catch (error) {
      setJobError(error.message);
    } finally {
      setPickerBusy(false);
    }
  }

  function addPlanFiles(files) {
    const root = workspace.trim();
    if (!root) return;
    const separator = root.includes("\\") ? "\\" : "/";
    setAttachments((current) => {
      const next = [...current];
      for (const file of files || []) {
        const absolute = `${root.replace(/[\\/]+$/, "")}${separator}${file.replace(/^[\\/]+/, "")}`;
        if (
          next.length < 20 &&
          !next.some((item) => item.toLowerCase() === absolute.toLowerCase())
        ) {
          next.push(absolute);
        }
      }
      return next;
    });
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
      setContextFile(file.path || path);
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

  async function refreshActiveJob() {
    if (!activeJobId) return;
    try {
      const job = await requestJson(
        `/api/agent/jobs/${encodeURIComponent(activeJobId)}`,
      );
      setActiveJob((current) => ({
        ...(current || {}),
        ...job,
        action_steps: job.action_steps || [],
      }));
    } catch (error) {
      setJobError(error.message);
    }
  }

  async function retryActiveJob(overrides = null) {
    if (!activeJob?.id) return;
    setRetryBusy(true);
    setJobError("");
    try {
      const payload = overrides
        ? {
            task: overrides.task.trim(),
            planner_provider: overrides.planner.provider,
            planner_model: overrides.planner.model,
            coder_provider: overrides.coder.provider,
            coder_model: overrides.coder.model,
          }
        : { resume_failed: true };
      const queued = await requestJson(
        `/api/agent/jobs/${encodeURIComponent(activeJob.id)}/retry`,
        { method: "POST", body: JSON.stringify(payload) },
      );
      const now = new Date().toISOString();
      setActiveJob({
        ...activeJob,
        ...(overrides
          ? {
              task: overrides.task.trim(),
              planner_provider: overrides.planner.provider,
              planner_model: overrides.planner.model,
              coder_provider: overrides.coder.provider,
              coder_model: overrides.coder.model,
            }
          : {}),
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
      if (overrides) {
        setPlannerProvider(overrides.planner.provider);
        setPlannerModel(overrides.planner.model);
        setCoderProvider(overrides.coder.provider);
        setCoderModel(overrides.coder.model);
        setRetryEditing(false);
      }
      setActiveJobId(queued.job_id);
      setFlowVisible(true);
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
      if (chatSessionId === sessionId) {
        setChatSessionTitle(updated.title);
      }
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

  async function optimizeChatInput() {
    const text = chatInput.trim();
    if (!text) {
      setOptimizeStatus({ error: "先输入内容再优化" });
      return;
    }
    setOptimizeBusy(true);
    setOptimizeStatus(null);
    try {
      const result = await requestJson("/api/agent/optimize", {
        method: "POST",
        body: JSON.stringify({
          text,
          mode: composerMode === "task" ? "task" : "chat",
        }),
      });
      setChatInput(result.text);
      setOptimizeStatus({ ok: `已由 ${result.model} 优化，可继续编辑后发送` });
      window.setTimeout(() => chatInputRef.current?.focus(), 0);
    } catch (error) {
      setOptimizeStatus({ error: error.message });
    } finally {
      setOptimizeBusy(false);
    }
  }

  function rememberInput(value) {
    const trimmed = value.trim();
    if (!trimmed) return;
    setInputHistory((current) => {
      const next = [trimmed, ...current.filter((item) => item !== trimmed)].slice(0, 50);
      try {
        window.localStorage.setItem("agent.ui.input-history", JSON.stringify(next));
      } catch {
        /* ignore storage failures */
      }
      return next;
    });
    setHistoryIndex(-1);
    historyDraftRef.current = "";
  }

  function navigateHistory(direction, textarea) {
    if (!inputHistory.length) return;
    if (historyIndex === -1 && direction === -1) {
      historyDraftRef.current = chatInput;
    }
    let next = historyIndex + (direction === -1 ? 1 : -1);
    if (next < -1) next = -1;
    if (next > inputHistory.length - 1) next = inputHistory.length - 1;
    setHistoryIndex(next);
    const value = next === -1 ? historyDraftRef.current : inputHistory[next];
    setChatInput(value);
    if (optimizeStatus) setOptimizeStatus(null);
    window.requestAnimationFrame(() => {
      textarea.selectionStart = value.length;
      textarea.selectionEnd = value.length;
    });
  }

  function enqueueMessage(message) {
    setMessageQueue((current) => [
      ...current,
      { id: window.crypto.randomUUID(), content: message },
    ]);
  }

  function editQueuedMessage(item) {
    setMessageQueue((current) => current.filter((queued) => queued.id !== item.id));
    setChatInput(item.content);
    setOptimizeStatus(null);
    window.setTimeout(() => chatInputRef.current?.focus(), 0);
  }

  function removeQueuedMessage(id) {
    setMessageQueue((current) => current.filter((queued) => queued.id !== id));
  }

  async function startChatMessage(message, showExecution = true) {
    setChatSending(true);
    setChatError("");
    const executionId = window.crypto.randomUUID();
    if (showExecution) {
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
    }
    setChatMessages((current) => [
      ...current,
      {
        role: "user",
        content: message,
        created_at: new Date().toISOString(),
        pending: true,
        total_tokens: 0,
      },
    ]);
    try {
      const result = await requestJson("/api/agent/chat", {
        method: "POST",
        body: JSON.stringify({
          session_id: chatSessionId,
          execution_id: executionId,
          skill_id: "local-file-assistant",
          message,
          provider: plannerProvider,
          model: plannerModel,
          coder_provider: coderProvider,
          coder_model: coderModel,
          workspace: workspace.trim() || null,
          attachments,
          current_file: contextFile || null,
          context_slices: contextSlices,
          plan: planPreview?.plan_text || null,
          task_concurrency: taskConcurrency,
          dry_run: composerMode !== "task",
        }),
      });
      setChatSessionId(result.session_id);
      await loadChatSession(result.session_id);
      await refreshChatSessions();
      setSessionPage(1);
      await refreshAgentHistory();
    } catch (error) {
      setActiveJobId(null);
      setActiveJob(null);
      setChatError(error.message);
      setChatMessages((current) =>
        current.map((item, index) =>
          index === current.length - 1 ? { ...item, pending: false, failed: true } : item,
        ),
      );
    } finally {
      setChatSending(false);
    }
  }

  async function draftPlan() {
    const task = chatInput.trim();
    if (!task) {
      setPlanError("先输入要规划的任务");
      return;
    }
    setPlanBusy(true);
    setPlanError("");
    try {
      const result = await requestJson("/api/agent/plan", {
        method: "POST",
        body: JSON.stringify({
          workspace: workspace.trim(),
          task,
          provider: "deepseek",
          model: plannerProvider === "deepseek" ? plannerModel : "deepseek-chat",
        }),
      });
      setPlanPreview(result);
    } catch (error) {
      setPlanError(error.message);
    } finally {
      setPlanBusy(false);
    }
  }

  async function testSelectedModel(kind) {
    const selection =
      kind === "planner"
        ? { provider: plannerProvider, model: plannerModel }
        : { provider: coderProvider, model: coderModel };
    if (!selection.model) return;
    setModelTestBusy((current) => ({ ...current, [kind]: true }));
    setModelTestResults((current) => ({ ...current, [kind]: null }));
    const started = performance.now();
    try {
      await requestJson("/api/agent/test-model", {
        method: "POST",
        body: JSON.stringify(selection),
      });
      const elapsed = Math.round(performance.now() - started);
      setModelTestResults((current) => ({
        ...current,
        [kind]: { ok: true, ms: elapsed },
      }));
    } catch (error) {
      setModelTestResults((current) => ({
        ...current,
        [kind]: { ok: false, message: error.message },
      }));
    } finally {
      setModelTestBusy((current) => ({ ...current, [kind]: false }));
    }
  }

  async function askAgent(event) {
    event?.preventDefault?.();
    const message = chatInput.trim();
    if (!message || !plannerModel) {
      setChatError("请选择模型并输入要询问的内容。");
      return;
    }
    if (!workspace.trim()) {
      setChatError("Ask 需要一个 workspace 来读取文件上下文。");
      return;
    }
    rememberInput(message);
    setOptimizeStatus(null);
    setChatInput("");
    await startChatMessage(message, false);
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
    rememberInput(task);
    setChatInput("");
    setOptimizeStatus(null);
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
          plan: planPreview?.plan_text || null,
          task_concurrency: taskConcurrency,
          dry_run: composerMode !== "task",
          plan_only: !autoPlan,
          focus_file: contextFile || null,
        }),
      });
      setChatInput("");
      setActiveJob({
        ...job,
        id: job.job_id,
        plan_only: !autoPlan,
        task,
        workspace,
        planner_provider: plannerProvider,
        planner_model: plannerModel,
        coder_provider: coderProvider,
        coder_model: coderModel,
        action_steps: [],
      });
      setActiveJobId(job.job_id);
      setFlowVisible(true);
      await refreshAgentHistory();
    } catch (error) {
      setJobError(error.message);
      setJobSubmitting(false);
    }
  }

  async function confirmPlanExecution() {
    if (!activeJob?.plan_only) return;
    const tasks = planOnlyTasks;
    if (!tasks.length) {
      setJobError("没有可执行的计划任务。");
      return;
    }
    setJobSubmitting(true);
    setJobError("");
    try {
      const job = await requestJson("/api/agent/run", {
        method: "POST",
        body: JSON.stringify({
          workspace: activeJob.workspace || workspace.trim(),
          task: activeJob.task,
          planner_provider: activeJob.planner_provider || plannerProvider,
          planner_model: activeJob.planner_model || plannerModel,
          coder_provider: activeJob.coder_provider || coderProvider,
          coder_model: activeJob.coder_model || coderModel,
          plan: activeJob.plan || null,
          task_concurrency: activeJob.task_concurrency || taskConcurrency,
          dry_run: Boolean(activeJob.dry_run),
          focus_file: activeJob.focus_file || contextFile || null,
          resume_plan: tasks,
        }),
      });
      setActiveJob({
        ...job,
        id: job.job_id,
        task: activeJob.task,
        workspace: activeJob.workspace,
        dry_run: activeJob.dry_run,
        action_steps: [],
      });
      setActiveJobId(job.job_id);
      setFlowVisible(true);
      await refreshAgentHistory();
    } catch (error) {
      setJobError(error.message);
    } finally {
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

  const executionTerminal = activeJob ? terminalStatuses.has(activeJob.status) : false;
  const planOnlyTasks =
    activeJob?.plan_only
      ? activeJob.action_steps?.find((step) => step.details?.tasks)?.details
          ?.tasks || []
      : [];
  const showExecutionDetails = executionDetailOpen;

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
                      setContextFile("");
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

            <aside className={`agent-chat-pane${chatMaximized ? " maximized" : ""}`} aria-label="Copilot Chat">
              <header className="chat-header">
                <div className="chat-header-title">
                  <svg className="chat-header-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 2.8l1.7 5.1 5.1 1.7-5.1 1.7L12 16.4l-1.7-5.1L5.2 9.6l5.1-1.7Z" />
                    <path d="M18.4 15.2l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" />
                  </svg>
                  <span>COPILOT CHAT</span>
                  <span
                    className="chat-header-session"
                    title={chatSessionTitle || "新会话"}
                  >
                    {chatSessionTitle || "新会话"}
                  </span>
                </div>
                <div className="chat-header-actions">
                  <label
                    className="auto-plan"
                    title="勾选：计划生成后自动执行；取消勾选：生成计划后暂停，等待确认"
                  >
                    <input
                      type="checkbox"
                      checked={autoPlan}
                      onChange={(event) => {
                        setAutoPlan(event.target.checked);
                        try {
                          window.localStorage.setItem(
                            "agent.ui.auto-plan",
                            event.target.checked ? "1" : "0",
                          );
                        } catch {
                          /* ignore storage failures */
                        }
                      }}
                    />
                    自动执行 Plan
                  </label>
                  <button
                    type="button"
                    className="icon-button clear-button"
                    title="清空页面历史消息（保留执行过程）"
                    onClick={clearChatView}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    className={`icon-button${chatMaximized ? " active" : ""}`}
                    title={chatMaximized ? "还原聊天面板" : "最大化聊天面板"}
                    aria-label="最大化聊天面板"
                    onClick={() => setChatMaximized((value) => !value)}
                  >
                    ⛶
                  </button>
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

              {activeJob && isExecuting && (
                <div className="chat-pinned">
                  <article className="pinned-task">
                    <span className="message-role">You · 当前任务</span>
                    <p>{activeJob.task}</p>
                  </article>
                  <div className="pinned-exec">
                    <span className={`job-badge ${activeJob.status}`}>
                      {activeJob.status}
                    </span>
                    {executionElapsed !== null && (
                      <span className="execution-timer">
                        ⏱ {formatDuration(executionElapsed)}
                      </span>
                    )}
                    <span className="pinned-action">
                      {activeJob.current_action || ""}
                    </span>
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
                    <button
                      type="button"
                      className="call-link"
                      onClick={() => setFlowVisible((value) => !value)}
                    >
                      {flowVisible ? "隐藏流程图" : "流程图"}
                    </button>
                  </div>
                  {flowVisible && <ExecutionFlow job={activeJob} />}
                </div>
              )}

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
                            {item.failed && (
                              <span className="message-failed">发送失败</span>
                            )}
                            {item.pending && (
                              <span className="message-pending">发送中…</span>
                            )}
                            <button
                              type="button"
                              className="message-copy"
                              title="查看完整消息"
                              aria-label="查看完整消息"
                              onClick={() =>
                                setMessageModal({
                                  role: item.role,
                                  content: item.content,
                                  model: item.model,
                                  created_at: item.created_at,
                                })
                              }
                            >
                              ⤢
                            </button>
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
                        <div className="message-body">
                          <MessageContent content={item.content} workspace={workspace} />
                        </div>
                      </article>
                    );
                  })}

                  {planPreview && (
                    <article className="chat-message plan-card">
                      <div className="message-heading">
                        <span className="message-role">执行计划</span>
                        <span className="message-meta">
                          <span className="model-chip online">
                            ☁ 线上 {planPreview.model}
                          </span>
                          <small>独立规划 · 未发送上下文文件</small>
                          <button
                            type="button"
                            className="message-copy"
                            title="关闭计划"
                            onClick={() => setPlanPreview(null)}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                      {planPreview.summary && (
                        <p className="plan-summary">{planPreview.summary}</p>
                      )}
                      <ol className="plan-tasks">
                        {planPreview.tasks.map((task, index) => (
                          <li key={`${task.step}-${index}`}>
                            <strong>{index + 1}.</strong> {task.step}
                            {task.files?.length > 0 && (
                              <span className="plan-task-files">
                                {task.files.join(", ")}
                              </span>
                            )}
                          </li>
                        ))}
                      </ol>
                      <div className="plan-context">
                        <span>
                          {planPreview.needs_context
                            ? "建议加入上下文的文件："
                            : "该计划不需要加入工作区文件。"}
                        </span>
                        {(planPreview.context_files || []).map((file) => (
                          <button
                            type="button"
                            key={file}
                            title={`添加 ${file} 到 Chat 上下文`}
                            onClick={() => addPlanFiles([file])}
                          >
                            + {file}
                          </button>
                        ))}
                        {planPreview.context_files?.length > 1 && (
                          <button
                            type="button"
                            className="plan-add-all"
                            onClick={() => addPlanFiles(planPreview.context_files)}
                          >
                            全部添加
                          </button>
                        )}
                      </div>
                    </article>
                  )}

                  {activeJob?.plan_only &&
                    activeJob.status === "succeeded" &&
                    planOnlyTasks.length > 0 && (
                      <article className="chat-message plan-approval">
                        <div className="message-heading">
                          <span className="message-role">计划待确认</span>
                          <small>{planOnlyTasks.length} 个子任务</small>
                        </div>
                        <p>
                          计划已生成但未执行。确认后才开始调用 Coder 修改代码。
                        </p>
                        <div className="plan-approval-actions">
                          <button
                            type="button"
                            className="retry-button"
                            onClick={confirmPlanExecution}
                            disabled={jobSubmitting}
                          >
                            {jobSubmitting ? "启动中…" : "▶ 确认执行"}
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => {
                              setActiveJob(null);
                              setActiveJobId(null);
                            }}
                          >
                            取消
                          </button>
                        </div>
                      </article>
                    )}

                  {activeJob && (
                    <section className="inline-execution" aria-label="执行过程">
                      {!isExecuting && flowVisible && (
                        <ExecutionFlow job={activeJob} />
                      )}
                      <article className="chat-message user execution-prompt">
                        <div className="message-heading">
                          <span className="message-role">You · 任务</span>
                          <small>{formatDateTime(activeJob.created_at)}</small>
                        </div>
                        <div className="message-body">
                          <MessageContent
                            content={activeJob.task}
                            workspace={activeJob.workspace || workspace}
                          />
                        </div>
                      </article>
                      {executionTerminal ? (
                        <div className={`execution-summary ${activeJob.status}`}>
                          <span className="execution-summary-status">
                            {activeJob.status === "succeeded" &&
                              (activeJob.dry_run ? "✓ 预览完成" : "✓ 已完成")}
                            {activeJob.status === "failed" && "✕ 失败"}
                            {activeJob.status === "cancelled" && "■ 已停止"}
                          </span>
                          <span className="execution-summary-meta">
                            {activeJob.action_steps?.length
                              ? `${activeJob.action_steps.length} 步`
                              : "无步骤"}
                            {executionElapsed !== null &&
                              ` · ⏱ ${formatDuration(executionElapsed)}`}
                            {activeJob.usage?.total_tokens > 0 &&
                              ` · ${Number(activeJob.usage.total_tokens).toLocaleString()} tokens`}
                          </span>
                          <span className="inline-execution-actions">
                            <button
                              type="button"
                              className="call-link"
                              onClick={() => setCallView({ jobId: activeJob.id })}
                            >
                              全部请求
                            </button>
                            <button
                              type="button"
                              className="call-link"
                              onClick={() => setFlowVisible((value) => !value)}
                            >
                              {flowVisible ? "隐藏流程图" : "流程图"}
                            </button>
                            <button
                              type="button"
                              className="call-link"
                              onClick={refreshActiveJob}
                            >
                              刷新
                            </button>
                            <button
                              type="button"
                              className="execution-toggle"
                              onClick={() => setExecutionDetailOpen((open) => !open)}
                            >
                              {executionDetailOpen ? "收起详情" : "查看详情"}
                            </button>
                          </span>
                        </div>
                      ) : (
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
                            <button
                              type="button"
                              className="call-link"
                              onClick={() => setFlowVisible((value) => !value)}
                            >
                              {flowVisible ? "隐藏流程图" : "流程图"}
                            </button>
                            <button
                              type="button"
                              className="call-link"
                              onClick={refreshActiveJob}
                            >
                              刷新
                            </button>
                            <button
                              type="button"
                              className="call-link"
                              onClick={() => setExecutionDetailOpen((value) => !value)}
                            >
                              {executionDetailOpen ? "收起过程" : "展开过程"}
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
                      )}
                      {showExecutionDetails && (
                        <>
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
                              <span>{activeJob.dry_run ? "拟修改文件" : "更改文件"}</span>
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
                        </>
                      )}
                      {showExecutionDetails && (
                        <button
                          type="button"
                          className="execution-collapse"
                          onClick={() => setExecutionDetailOpen(false)}
                        >
                          收起执行过程
                        </button>
                      )}
                      {(activeJob.status === "failed" ||
                        activeJob.status === "cancelled") && (
                        <div className="execution-retry">
                          <p>
                            {activeJob.status === "failed"
                              ? "执行未能完成，是否从失败子任务继续？"
                              : "执行已停止，是否重新执行？"}
                          </p>
                          <div className="execution-retry-actions">
                            {activeJob.execution_type === "task" ? (
                              <>
                                <button
                                  type="button"
                                  className="retry-button"
                                  onClick={() => retryActiveJob()}
                                  disabled={retryBusy || isExecuting}
                                >
                                  {retryBusy ? "重试中…" : "↻ 重试"}
                                </button>
                                <button
                                  type="button"
                                  className="secondary"
                                  onClick={() => setRetryEditing((editing) => !editing)}
                                  disabled={retryBusy}
                                >
                                  {retryEditing ? "收起编辑" : "✎ 修改任务/模型"}
                                </button>
                              </>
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
                          {retryEditing && activeJob.execution_type === "task" && (
                            <div className="retry-editor">
                              <label className="retry-editor-task">
                                <span>任务提示词</span>
                                <textarea
                                  value={retryTask}
                                  rows={3}
                                  maxLength={20000}
                                  onChange={(event) => setRetryTask(event.target.value)}
                                />
                              </label>
                              <div className="retry-editor-models">
                                <label>
                                  <span title="思考模型">思考</span>
                                  <select
                                    value={retryPlanner}
                                    onChange={(event) => setRetryPlanner(event.target.value)}
                                    disabled={!availableModels.length}
                                  >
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
                                  <span title="执行模型">执行</span>
                                  <select
                                    value={retryCoder}
                                    onChange={(event) => setRetryCoder(event.target.value)}
                                    disabled={!availableModels.length}
                                  >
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
                              <button
                                type="button"
                                className="retry-button"
                                disabled={
                                  retryBusy ||
                                  !retryTask.trim() ||
                                  !retryPlanner ||
                                  !retryCoder
                                }
                                onClick={() =>
                                  retryActiveJob({
                                    task: retryTask,
                                    planner: splitModelKey(retryPlanner),
                                    coder: splitModelKey(retryCoder),
                                  })
                                }
                              >
                                {retryBusy ? "重试中…" : "用修改后的内容重试"}
                              </button>
                            </div>
                          )}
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
                onSubmit={submitAgentTask}
              >
                {sessionUsage?.total_tokens > 0 && (
                  <TokenUsage usage={sessionUsage} label="会话 token" />
                )}
                {(contextFile || contextSlices.length > 0) && (
                  <div className="composer-context-row">
                    {contextFile && (
                      <button
                        type="button"
                        className="context-chip context-file"
                        title={`已加入上下文：${contextFile}`}
                        onClick={() => openWorkspaceFile(contextFile)}
                        disabled={!workspace.trim()}
                      >
                        {fileNameOf(contextFile)}
                      </button>
                    )}
                    {contextFile && (
                      <FileSlicePicker
                        workspace={workspace.trim()}
                        path={contextFile}
                        selectedSlices={contextSlices}
                        onToggle={toggleContextSlice}
                      />
                    )}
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

                {composerMode === "chat" && messageQueue.length > 0 && (
                  <div className="composer-queue">
                    <div className="composer-queue-head">
                      <span>
                        待发送 · {messageQueue.length}（当前回复结束后自动发送）
                      </span>
                      <button
                        type="button"
                        onClick={() => setMessageQueue([])}
                        title="清空排队消息"
                      >
                        清空
                      </button>
                    </div>
                    {messageQueue.map((item) => (
                      <div className="composer-queue-item" key={item.id}>
                        <span className="composer-queue-text" title={item.content}>
                          {item.content}
                        </span>
                        <span className="composer-queue-actions">
                          <button
                            type="button"
                            title="取出并编辑、补充内容"
                            aria-label="编辑排队消息"
                            onClick={() => editQueuedMessage(item)}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            title="移除排队消息"
                            aria-label="移除排队消息"
                            onClick={() => removeQueuedMessage(item.id)}
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {planError && (
                  <p className="composer-status error">{planError}</p>
                )}
                {optimizeStatus && (
                  <p
                    className={`composer-status${optimizeStatus.error ? " error" : ""}`}
                  >
                    {optimizeStatus.error || optimizeStatus.ok}
                  </p>
                )}

                <div className="composer-box">
                  <div className="composer-bar">
                  <div className="composer-models">
                    <label>
                      <span title="思考模型">思考</span>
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
                      <span className="model-test-row">
                        <button
                          type="button"
                          className="model-test"
                          onClick={() => testSelectedModel("planner")}
                          disabled={isExecuting || modelTestBusy.planner || !plannerModel}
                          title="测试思考模型连通性与响应耗时"
                        >
                          {modelTestBusy.planner ? "测试中…" : "测试"}
                        </button>
                        {modelTestResults.planner?.ok && (
                          <span className="model-test-ok">
                            ✓ {modelTestResults.planner.ms} ms
                          </span>
                        )}
                        {modelTestResults.planner && !modelTestResults.planner.ok && (
                          <span
                            className="model-test-fail"
                            title={modelTestResults.planner.message}
                          >
                            ✗ 失败
                          </span>
                        )}
                      </span>
                    </label>
                    <label>
                      <span title="执行模型">执行</span>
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
                      <span className="model-test-row">
                        <button
                          type="button"
                          className="model-test"
                          onClick={() => testSelectedModel("coder")}
                          disabled={isExecuting || modelTestBusy.coder || !coderModel}
                          title="测试执行模型连通性与响应耗时"
                        >
                          {modelTestBusy.coder ? "测试中…" : "测试"}
                        </button>
                        {modelTestResults.coder?.ok && (
                          <span className="model-test-ok">
                            ✓ {modelTestResults.coder.ms} ms
                          </span>
                        )}
                        {modelTestResults.coder && !modelTestResults.coder.ok && (
                          <span
                            className="model-test-fail"
                            title={modelTestResults.coder.message}
                          >
                            ✗ 失败
                          </span>
                        )}
                      </span>
                    </label>
                  </div>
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
                    ref={chatInputRef}
                    aria-label={composerMode === "task" ? "执行任务描述" : "聊天消息"}
                    value={chatInput}
                    onChange={(event) => {
                      setChatInput(event.target.value);
                      setHistoryIndex(-1);
                      if (optimizeStatus) setOptimizeStatus(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        event.currentTarget.form.requestSubmit();
                        return;
                      }
                      if (event.key === "ArrowUp" && !event.shiftKey && !event.altKey) {
                        const textarea = event.currentTarget;
                        if (
                          textarea.selectionStart === 0 ||
                          historyIndex !== -1
                        ) {
                          event.preventDefault();
                          navigateHistory(-1, textarea);
                        }
                      } else if (
                        event.key === "ArrowDown" &&
                        !event.shiftKey &&
                        !event.altKey &&
                        historyIndex !== -1
                      ) {
                        event.preventDefault();
                        navigateHistory(1, event.currentTarget);
                      }
                    }}
                    placeholder={composerMode === "task"
                      ? "描述要由 Planner 规划、Coder 实现的任务…"
                      : "输入消息；可询问所选文件内容…"}
                  />
                  <div className="composer-footer">
                    <div className="composer-footer-left">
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
                      </div>
                      </div>
                    <div className="composer-actions">
                      <button
                        type="button"
                        className="composer-optimize"
                        onClick={optimizeChatInput}
                        disabled={optimizeBusy || !chatInput.trim() || isExecuting}
                        title="用在线模型优化当前输入，替换输入框内容"
                      >
                        {optimizeBusy ? "优化中…" : "✨ 优化"}
                      </button>
                      <label
                        className="composer-concurrency"
                        title="同时执行的子任务数（1-8）"
                      >
                        并发
                        <input
                          type="number"
                          min="1"
                          max="8"
                          value={taskConcurrency}
                          disabled={isExecuting}
                          onChange={(event) => {
                            const next = Math.min(
                              8,
                              Math.max(1, Number(event.target.value) || 1),
                            );
                            setTaskConcurrency(next);
                            try {
                              window.localStorage.setItem(
                                "agent.ui.task-concurrency",
                                String(next),
                              );
                            } catch {
                              /* ignore storage failures */
                            }
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        className="composer-plan"
                        onClick={draftPlan}
                        disabled={planBusy || isExecuting || !chatInput.trim()}
                        title="用在线模型生成执行计划（不发送上下文文件）"
                      >
                        {planBusy ? "规划中…" : "◇ Plan"}
                      </button>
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
                      <button
                        type="button"
                        className="composer-ask"
                        onClick={askAgent}
                        disabled={chatSending || isExecuting || !chatInput.trim() || !plannerModel}
                        title="仅聊天：用思考模型回答，不执行、不修改代码"
                      >
                        Ask
                      </button>
                      <button
                        type="submit"
                        className="composer-send"
                        title="发送"
                        disabled={
                          isExecuting || !chatInput.trim() || !plannerModel || !workspace.trim()
                        }
                      >
                        {isExecuting ? "执行中…" : "发送"}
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
                                onClick={() => {
                                  setMessageQueue([]);
                                  loadChatSession(item.id);
                                }}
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

      {messageModal && (
        <MessagePopup
          message={messageModal}
          onClose={() => setMessageModal(null)}
        />
      )}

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
