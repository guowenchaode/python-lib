import { useEffect, useState } from "react";
import { requestJson } from "../api.js";
import { copyText } from "../clipboard.js";
import { formatDateTime } from "../formatDateTime.js";

function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }
  return (
    <button type="button" className="call-copy" onClick={copy} disabled={!text}>
      {copied ? "已复制" : "复制"}
    </button>
  );
}

function CallSection({ title, content, emptyText = "（空）" }) {
  return (
    <section className="call-section">
      <header>
        <h2>{title}</h2>
        <CopyButton text={content} />
      </header>
      {content ? (
        <pre className="call-pre">{content}</pre>
      ) : (
        <p className="call-empty">{emptyText}</p>
      )}
    </section>
  );
}

export default function CallModal({ jobId, callId = null, onClose, onSelect }) {
  const [calls, setCalls] = useState([]);
  const [call, setCall] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    function handleKey(event) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    setCall(null);
    const url = callId
      ? `/api/agent/jobs/${encodeURIComponent(jobId)}/calls/${encodeURIComponent(callId)}`
      : `/api/agent/jobs/${encodeURIComponent(jobId)}/calls`;
    requestJson(url)
      .then((data) => {
        if (cancelled) return;
        if (callId) setCall(data);
        else setCalls(data.calls || []);
      })
      .catch((requestError) => {
        if (!cancelled) setError(requestError.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [jobId, callId]);

  return (
    <div
      className="call-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="模型调用详情"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="call-modal">
        <header className="call-modal-header">
          <div className="call-modal-title">
            <h2>{callId ? "模型调用详情" : "模型调用记录"}</h2>
            <p>任务 {jobId}</p>
          </div>
          <div className="call-modal-actions">
            {callId && (
              <button type="button" onClick={() => onSelect?.(null)}>
                ← 返回列表
              </button>
            )}
            <button type="button" title="关闭 (Esc)" aria-label="关闭" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <div className="call-modal-body">
          {loading && <p className="call-hint">正在读取模型调用记录…</p>}
          {error && <p className="call-error">{error}</p>}

          {!loading && !error && !callId && (
            calls.length ? (
              <ul className="call-list">
                {calls.map((item) => (
                  <li key={item.id}>
                    <button type="button" onClick={() => onSelect?.(item.id)}>
                      <span className={`call-role ${item.role}`}>{item.role}</span>
                      <strong>{item.model}</strong>
                      <span className="call-provider">{item.provider}</span>
                      <small>{item.duration_ms} ms</small>
                      <small>
                        {item.request_chars.toLocaleString()} /{" "}
                        {item.response_chars.toLocaleString()} 字符
                      </small>
                      {item.has_error && <em>失败</em>}
                      <small>{formatDateTime(item.created_at)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="call-hint">这次执行还没有记录模型调用。</p>
            )
          )}

          {!loading && !error && call && (
            <article>
              <p className={`call-meta call-modal-meta${call.pending ? " pending" : ""}`}>
                <span className={`call-role ${call.role}`}>{call.role}</span>{" "}
                {call.model} · {call.provider} · {call.duration_ms} ms ·{" "}
                {formatDateTime(call.created_at)}
                {call.error ? " · 调用失败" : call.pending ? " · 正在等待返回" : ""}
              </p>
              <CallSection title="系统提示词" content={call.system_prompt} />
              <CallSection title="请求上下文 / 用户输入" content={call.user_prompt} />
              <CallSection
                title="模型返回"
                content={call.response}
                emptyText={
                  call.error
                    ? "（没有返回内容，调用失败）"
                    : call.pending
                      ? "（模型正在生成，返回后刷新可见）"
                      : "（没有返回内容）"
                }
              />
              {call.error && <CallSection title="错误" content={call.error} />}
            </article>
          )}
        </div>
      </div>
    </div>
  );
}
