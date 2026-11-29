import { useEffect, useState } from "react";
import { copyText } from "../clipboard.js";
import { formatDateTime } from "../formatDateTime.js";

export default function MessagePopup({ message, onClose }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    function handleKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  async function copy() {
    const done = await copyText(message.content);
    if (!done) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  return (
    <div
      className="message-popup-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="消息详情"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="message-popup">
        <header className="message-popup-header">
          <span className={`message-popup-role ${message.role}`}>
            {message.role === "assistant" ? "Agent" : "You"}
          </span>
          {message.model && <span className="message-popup-model">{message.model}</span>}
          {message.created_at && (
            <span className="message-popup-time">
              {formatDateTime(message.created_at)}
            </span>
          )}
          <span className="message-popup-actions">
            <button type="button" onClick={copy} title="复制完整内容">
              {copied ? "✓ 已复制" : "⧉ 复制"}
            </button>
            <button type="button" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
              ×
            </button>
          </span>
        </header>
        <pre className="message-popup-body">{message.content}</pre>
      </div>
    </div>
  );
}
