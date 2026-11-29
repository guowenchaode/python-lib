export function formatTokens(value) {
  return Number(value || 0).toLocaleString();
}

export default function TokenUsage({ usage, label = "会话 token", compact = false }) {
  if (!usage || !usage.total_tokens) return null;
  return (
    <div className={`token-usage${compact ? " compact" : ""}`}>
      <span className="token-usage-total">
        {label} {formatTokens(usage.total_tokens)}
        {usage.estimated ? "（估算）" : ""}
      </span>
      {usage.by_model?.length > 0 && (
        <span className="token-usage-breakdown">
          {usage.by_model.map((item) => (
            <span
              key={`${item.provider}:${item.model}`}
              className={`token-model${item.online ? " online" : ""}`}
              title={`${item.provider} · ${item.calls} 次调用 · 输入 ${formatTokens(item.prompt_tokens)} / 输出 ${formatTokens(item.completion_tokens)}${item.estimated ? "（估算）" : ""}`}
            >
              {item.online ? "☁ 线上" : "⌂ 本地"} {item.model} ·{" "}
              {formatTokens(item.total_tokens)}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}
