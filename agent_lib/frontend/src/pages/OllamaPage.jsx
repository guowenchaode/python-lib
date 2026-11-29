import { useCallback, useEffect, useState } from "react";
import { requestJson } from "../api.js";
import { formatDateTime } from "../formatDateTime.js";
import MessageContent from "../components/MessageContent.jsx";

function ChatMessage({ message, workspace }) {
  return (
    <article className={`chat-message ${message.role}`}>
      <span className="message-role">{message.role === "assistant" ? "助手" : "我"}</span>
      <small className="message-meta">
        {formatDateTime(message.created_at)} · IP {message.client_ip || "unknown"}
      </small>
      <MessageContent content={message.content} workspace={workspace} />
    </article>
  );
}

export default function OllamaPage() {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState("");
  const [models, setModels] = useState([]);
  const [provider, setProvider] = useState("ollama");
  const [model, setModel] = useState("");
  const [modelError, setModelError] = useState("");
  const [sessions, setSessions] = useState([]);
  const [sessionError, setSessionError] = useState("");
  const [sessionId, setSessionId] = useState(null);
  const [title, setTitle] = useState("新建会话");
  const [messages, setMessages] = useState([]);
  const [message, setMessage] = useState("");
  const [chatError, setChatError] = useState("");
  const [sending, setSending] = useState(false);
  const [workspace, setWorkspace] = useState("");

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await requestJson("/api/ollama/status"));
      setStatusError("");
    } catch (error) {
      setStatusError(error.message);
    }
  }, []);

  const refreshModels = useCallback(async () => {
    try {
      const result = await requestJson(`/api/ollama/models?provider=${provider}`);
      setModels(result.models);
      setModel((previous) => result.models.includes(previous) ? previous : result.models[0] || "");
      setModelError(
        result.models.length ? "" : provider === "ollama"
          ? "Ollama 当前没有已安装的模型。"
          : "DeepSeek 模型列表为空。",
      );
    } catch (error) {
      setModelError(error.message);
    }
  }, [provider]);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions((await requestJson("/api/ollama/sessions")).sessions);
      setSessionError("");
    } catch (error) {
      setSessionError(error.message);
    }
  }, []);

  useEffect(() => {
    refreshStatus();
    refreshModels();
    refreshSessions();
    const timer = window.setInterval(refreshStatus, 15000);
    return () => window.clearInterval(timer);
  }, [refreshStatus, refreshModels, refreshSessions]);

  async function loadSession(id) {
    setChatError("");
    try {
      const session = await requestJson(`/api/ollama/sessions/${encodeURIComponent(id)}`);
      setSessionId(session.id);
      setTitle(session.title);
      setMessages(session.messages);
      if (session.provider && session.provider !== provider) setProvider(session.provider);
      setModel(session.model);
    } catch (error) {
      setChatError(error.message);
    }
  }

  function startNewChat() {
    setSessionId(null);
    setTitle("新建会话");
    setMessages([]);
    setChatError("");
  }

  async function chooseWorkspace() {
    try {
      const result = await requestJson("/api/agent/pick-folder", {
        method: "POST",
        body: "{}",
      });
      if (result.workspace) setWorkspace(result.workspace);
    } catch (error) {
      setChatError(error.message);
    }
  }

  async function sendMessage(event) {
    event.preventDefault();
    const content = message.trim();
    if (!content || !model) {
      setChatError("请先选择已安装的模型并输入消息。");
      return;
    }
    setSending(true);
    setChatError("正在等待模型回复…");
    try {
      const result = await requestJson("/api/ollama/chat", {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId, model, provider, message: content }),
      });
      setMessage("");
      await loadSession(result.session_id);
      await refreshSessions();
      setChatError("");
    } catch (error) {
      setChatError(error.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="page ollama-page">
      <h1>Ollama 服务与聊天</h1>
      <section className="card">
        <div className="section-heading">
          <div>
            <h2>Ollama 状态</h2>
            <p>显示本机 Ollama 进程、API 可用性及版本。</p>
          </div>
          <button className="secondary" type="button" onClick={refreshStatus}>刷新状态</button>
        </div>
        <div className="status-grid">
          <StatusItem
            label="ollama.exe 进程"
            value={status ? status.process_running ? "运行中" : "未运行" : "检查中…"}
            good={status?.process_running}
          />
          <StatusItem
            label="Ollama API"
            value={status ? status.api_reachable ? `可用（${status.version}）` : "不可连接" : "检查中…"}
            good={status?.api_reachable}
          />
          <StatusItem
            label="可执行文件"
            value={status?.executable || "未在 PATH 中发现"}
            detail={status?.base_url}
          />
        </div>
        {(statusError || status?.error) && <p className="status error">{statusError || status.error}</p>}
      </section>

      <section className="chat-layout">
        <aside className="card history-card">
          <div className="section-heading">
            <h2>会话历史</h2>
            <button className="secondary" type="button" onClick={startNewChat}>新建</button>
          </div>
          {sessionError && <p className="status error">{sessionError}</p>}
          <div className="session-list">
            {sessions.map((session) => (
              <button
                className={`session-item${session.id === sessionId ? " active" : ""}`}
                key={session.id}
                type="button"
                onClick={() => loadSession(session.id)}
              >
                <strong>{session.title}</strong>
                <small>
                  {session.provider} / {session.model} · {formatDateTime(session.updated_at)} · IP {session.client_ip}
                </small>
              </button>
            ))}
            {!sessions.length && !sessionError && <p className="muted">暂无聊天历史</p>}
          </div>
        </aside>

        <section className="card chat-card">
          <div className="section-heading">
            <div>
              <h2>{title}</h2>
              <p>聊天历史保存在本机；支持 Ollama 本地模型与 DeepSeek API。</p>
            </div>
            <button className="secondary" type="button" onClick={refreshModels}>刷新模型</button>
          </div>
          <label htmlFor="chat-provider">聊天服务</label>
          <select
            id="chat-provider"
            value={provider}
            onChange={(event) => {
              setProvider(event.target.value);
              setModel("");
            }}
          >
            <option value="ollama">本机 Ollama</option>
            <option value="deepseek">DeepSeek API</option>
          </select>
          {provider === "deepseek" && (
            <p className="status error">
              选择 DeepSeek API 后，当前聊天内容会发送到 DeepSeek 服务。
            </p>
          )}
          <label htmlFor="chat-model">聊天模型</label>
          <select id="chat-model" value={model} onChange={(event) => setModel(event.target.value)}>
            {models.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <label htmlFor="command-workspace">命令检查 Workspace（可选）</label>
          <div className="workspace-row">
            <input
              id="command-workspace"
              value={workspace}
              onChange={(event) => setWorkspace(event.target.value)}
              placeholder="代码块命令仅可在所选文件夹中执行受限检查"
            />
            <button className="secondary" type="button" onClick={chooseWorkspace}>
              选择文件夹…
            </button>
          </div>
          {modelError && <p className="status error">{modelError}</p>}
          <div className="messages" aria-live="polite">
            {messages.map((item, index) => (
              <ChatMessage
                key={`${item.created_at}-${index}`}
                message={item}
                workspace={workspace}
              />
            ))}
            {!messages.length && <p className="muted">发送一条消息开始对话。</p>}
          </div>
          <p className="muted">
            命令代码块只可运行后端允许的检查命令，且必须指定 workspace。
          </p>
          <form onSubmit={sendMessage}>
            <label htmlFor="chat-message">消息</label>
            <textarea
              id="chat-message"
              value={message}
              maxLength={20000}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form.requestSubmit();
                }
              }}
              placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            />
            <div className="actions">
              <button type="submit" disabled={sending || !model}>
                {sending ? "发送中…" : "发送"}
              </button>
            </div>
          </form>
          {chatError && <p className={`status${sending ? "" : " error"}`}>{chatError}</p>}
        </section>
      </section>
    </main>
  );
}

function StatusItem({ label, value, good, detail }) {
  const className = good === undefined ? "muted" : good ? "success" : "error";
  return (
    <div className="status-item">
      <span className="status-label">{label}</span>
      <strong className={className}>{value}</strong>
      {detail && <small title={detail}>{detail}</small>}
    </div>
  );
}
