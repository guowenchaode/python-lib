import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { requestJson } from "../api.js";
import { copyText } from "../clipboard.js";
import { formatDateTime } from "../formatDateTime.js";

function CopyButton({ text, label = "复制" }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <button type="button" className="call-copy" onClick={copy} disabled={!text}>
      {copied ? "已复制" : label}
    </button>
  );
}

function CallSection({ title, content, emptyText = "（空）", language }) {
  return (
    <section className="call-section">
      <header>
        <h2>{title}</h2>
        <CopyButton text={content} />
      </header>
      {content ? (
        <pre className={language ? `call-pre language-${language}` : "call-pre"}>
          {content}
        </pre>
      ) : (
        <p className="call-empty">{emptyText}</p>
      )}
    </section>
  );
}

function CallList({ calls, jobId }) {
  if (!calls.length) {
    return <p className="call-hint">这次执行还没有记录模型调用。</p>;
  }
  return (
    <ul className="call-list">
      {calls.map((call) => (
        <li key={call.id}>
          <Link to={`/agent/calls/${encodeURIComponent(jobId)}/${encodeURIComponent(call.id)}`}>
            <span className={`call-role ${call.role}`}>{call.role}</span>
            <strong>{call.model}</strong>
            <span className="call-provider">{call.provider}</span>
            <small>{call.duration_ms} ms</small>
            <small>{call.request_chars.toLocaleString()} / {call.response_chars.toLocaleString()} 字符</small>
            {call.has_error && <em>失败</em>}
            <small>{formatDateTime(call.created_at)}</small>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export default function CallPage() {
  const { jobId, callId } = useParams();
  const [calls, setCalls] = useState([]);
  const [call, setCall] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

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
    <main className="call-page">
      <nav className="call-nav">
        <Link to="/agent/">← 返回 Agent</Link>
        {callId && (
          <Link to={`/agent/calls/${encodeURIComponent(jobId)}`}>全部模型调用</Link>
        )}
        <span className="call-job">任务 {jobId}</span>
      </nav>

      {loading && <p className="call-hint">正在读取模型调用记录…</p>}
      {error && <p className="call-error">{error}</p>}

      {!loading && !error && !callId && (
        <section className="call-card">
          <header className="call-card-header">
            <h1>模型调用记录</h1>
            <span className="call-count">{calls.length} 次调用</span>
          </header>
          <CallList calls={calls} jobId={jobId} />
        </section>
      )}

      {!loading && !error && call && (
        <article className="call-card">
          <header className="call-card-header">
            <div>
              <h1>
                <span className={`call-role ${call.role}`}>{call.role}</span>
                {call.model}
              </h1>
              <p className="call-meta">
                {call.provider} · {call.duration_ms} ms · {formatDateTime(call.created_at)}
                {call.error ? " · 调用失败" : ""}
              </p>
            </div>
          </header>

          <CallSection title="系统提示词" content={call.system_prompt} />
          <CallSection title="请求上下文 / 用户输入" content={call.user_prompt} />
          <CallSection
            title="模型返回"
            content={call.response}
            emptyText="（没有返回内容）"
          />
          {call.error && (
            <SectionError title="错误" content={call.error} />
          )}
        </article>
      )}
    </main>
  );
}

function SectionError({ title, content }) {
  return (
    <section className="call-section call-section-error">
      <header>
        <h2>{title}</h2>
        <CopyButton text={content} />
      </header>
      <pre className="call-pre">{content}</pre>
    </section>
  );
}
