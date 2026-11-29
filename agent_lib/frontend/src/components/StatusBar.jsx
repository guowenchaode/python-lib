const LANGUAGES = {
  java: "Java",
  py: "Python",
  js: "JavaScript",
  jsx: "JavaScript React",
  ts: "TypeScript",
  tsx: "TypeScript React",
  json: "JSON",
  md: "Markdown",
  css: "CSS",
  html: "HTML",
  xml: "XML",
  bat: "Batch",
  ps1: "PowerShell",
  sql: "SQL",
  yml: "YAML",
  yaml: "YAML",
  txt: "Plain Text",
};

function languageOf(path) {
  if (!path) return "Plain Text";
  const extension = path.split(".").pop()?.toLowerCase() || "";
  return LANGUAGES[extension] || extension.toUpperCase() || "Plain Text";
}

function baseName(path) {
  if (!path) return "未选择工作区";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

const JOB_LABELS = {
  running: "执行中",
  queued: "排队中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export default function StatusBar({
  workspace,
  preview,
  job,
  plannerProvider,
  plannerModel,
  coderProvider,
  coderModel,
  modelError,
  chatVisible,
  onToggleChat,
  onToggleSidebar,
  sidebarVisible,
}) {
  const lineCount = preview ? preview.content.split("\n").length : 0;
  const changedFiles = job?.changed_files?.length || 0;
  const providerMark = (provider) => (provider === "deepseek" ? "☁" : "⌂");

  return (
    <footer className="status-bar" aria-label="状态栏">
      <div className="status-left">
        <button
          type="button"
          className="status-bar-item status-remote"
          title="本地模式：Ollama 与本机服务"
        >
          <span className="status-icon">⌂</span> 本地
        </button>
        <button
          type="button"
          className="status-bar-item"
          title={`工作区：${workspace || "未选择"}`}
          onClick={onToggleSidebar}
        >
          <span className="status-icon">⎇</span> {baseName(workspace)}
          {!sidebarVisible && <span className="status-hint"> (Ctrl+B 显示)</span>}
        </button>
        <span className={`status-bar-item status-job ${job?.status || "idle"}`}>
          {job ? JOB_LABELS[job.status] || job.status : "就绪"}
          {changedFiles > 0 && ` · ${changedFiles} 个文件已修改`}
        </span>
        <button
          type="button"
          className="status-bar-item status-chat-toggle"
          title="显示/隐藏 Copilot Chat (Ctrl+Alt+B)"
          onClick={onToggleChat}
        >
          {chatVisible ? "隐藏聊天面板" : "显示聊天面板"}
        </button>
      </div>
      <div className="status-right">
        {preview && (
          <>
            <span className="status-bar-item">{lineCount} 行</span>
            <span className="status-bar-item">Ln 1, Col 1</span>
            <span className="status-bar-item">空格: 4</span>
            <span className="status-bar-item">UTF-8</span>
            <span className="status-bar-item">LF</span>
          </>
        )}
        <span className="status-bar-item">{languageOf(preview?.path)}</span>
        <span
          className={`status-bar-item status-models${modelError ? " error" : ""}`}
          title={`思考模型: ${plannerProvider || "ollama"}/${plannerModel || "未选择"} · 执行模型: ${coderProvider || "ollama"}/${coderModel || "未选择"}`}
        >
          {providerMark(plannerProvider)} {plannerModel || "无模型"} /{" "}
          {providerMark(coderProvider)} {coderModel || "无模型"}
        </span>
      </div>
    </footer>
  );
}
