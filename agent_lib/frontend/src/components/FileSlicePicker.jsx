import { useEffect, useState } from "react";
import { requestJson } from "../api.js";

function slicesUrl(workspace, path) {
  const query = new URLSearchParams({ workspace, path });
  return `/api/agent/workspace/slices?${query.toString()}`;
}

function isSelected(selectedSlices, path, slice) {
  return selectedSlices.some(
    (item) =>
      item.path === path &&
      item.symbol === slice.symbol &&
      item.line === slice.line,
  );
}

export default function FileSlicePicker({
  workspace,
  path,
  selectedSlices = [],
  onToggle,
}) {
  const [fileSlices, setFileSlices] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setFileSlices(null);
    setError("");
    if (!workspace || !path) {
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    requestJson(slicesUrl(workspace, path))
      .then((result) => {
        if (!cancelled) setFileSlices(result);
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
  }, [workspace, path]);

  return (
    <details className="file-slice-picker">
      <summary>快速添加代码切片{fileSlices ? ` · ${fileSlices.slices.length}` : ""}</summary>
      {loading && <p className="editor-muted">正在分析文件结构…</p>}
      {error && <p className="chat-error">{error}</p>}
      {fileSlices && (
        <>
          <pre className="module-overview">{fileSlices.overview}</pre>
          <ul className="file-slice-list">
            {fileSlices.slices.map((slice) => {
              const added = isSelected(selectedSlices, path, slice);
              const lineLabel = slice.start_line
                ? `L${slice.start_line}-${slice.end_line}`
                : "";
              return (
                <li key={`${slice.symbol}:${slice.line ?? ""}`}>
                  <span>
                    <strong>{slice.kind}</strong> {slice.symbol}
                    {lineLabel && <small>{lineLabel}</small>}
                  </span>
                  <button
                    type="button"
                    className={added ? "slice-added" : ""}
                    aria-label={`${added ? "移除" : "添加"} ${slice.symbol}`}
                    onClick={() => onToggle({ ...slice, path })}
                  >
                    {added ? "已添加" : "+ 添加"}
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </details>
  );
}
