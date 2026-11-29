function isSelected(selectedSlices, path, slice) {
  return selectedSlices.some(
    (item) =>
      item.path === path &&
      item.symbol === slice.symbol &&
      item.line === slice.line,
  );
}

export default function SliceOutline({
  path,
  slices,
  selectedSlices,
  loading,
  error,
  onToggle,
  onJump,
  onRefresh,
}) {
  return (
    <section className="slice-outline" aria-label="代码切片">
      <header className="slice-outline-header">
        <span>切片{slices.length ? ` · ${slices.length}` : ""}</span>
        <button type="button" title="刷新切片" aria-label="刷新切片" onClick={onRefresh}>
          ↻
        </button>
      </header>
      {error && <p className="slice-outline-error">{error}</p>}
      {loading && <p className="slice-outline-hint">正在分析文件结构…</p>}
      <ul className="slice-list">
        {slices.map((slice) => {
          const added = isSelected(selectedSlices, path, slice);
          const line = slice.start_line || 1;
          const range = slice.start_line ? `${slice.start_line}-${slice.end_line}` : "";
          return (
            <li key={`${slice.symbol}:${slice.line ?? ""}`} className={added ? "added" : ""}>
              <button
                type="button"
                className="slice-jump"
                title={`${slice.symbol}${range ? ` (L${range})` : ""} — 点击跳转`}
                onClick={() => onJump(line)}
              >
                <small className={`slice-kind ${slice.kind}`}>{slice.kind}</small>
                <span className="slice-symbol">{slice.symbol}</span>
              </button>
              <span className="slice-range" title={`第 ${slice.start_line}-${slice.end_line} 行`}>
                {range}
              </span>
              <button
                type="button"
                className={`slice-add${added ? " added" : ""}`}
                title={added ? "从上下文移除" : "添加到上下文"}
                aria-label={added ? `移除切片 ${slice.symbol}` : `添加切片 ${slice.symbol}`}
                onClick={() => onToggle({ ...slice, path })}
              >
                {added ? "✓" : "+"}
              </button>
            </li>
          );
        })}
        {!loading && !error && !slices.length && (
          <li className="slice-outline-hint">没有可用的切片</li>
        )}
      </ul>
    </section>
  );
}
