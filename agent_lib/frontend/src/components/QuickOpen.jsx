import { useEffect, useMemo, useRef, useState } from "react";
import { requestJson } from "../api.js";

function matchScore(path, query) {
  if (!query) return 1;
  const lowerPath = path.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const baseName = lowerPath.split("/").pop() || lowerPath;
  if (baseName.startsWith(lowerQuery)) return 100;
  if (baseName.includes(lowerQuery)) return 80;
  if (lowerPath.includes(lowerQuery)) return 60;
  let index = -1;
  for (const character of lowerQuery) {
    index = lowerPath.indexOf(character, index + 1);
    if (index < 0) return 0;
  }
  return 20;
}

function filterFiles(files, query) {
  if (!query.trim()) return files.slice(0, 80);
  const scored = [];
  for (const file of files) {
    const score = matchScore(file, query);
    if (score > 0) scored.push({ file, score });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score || left.file.length - right.file.length,
  );
  return scored.slice(0, 80).map((item) => item.file);
}

export default function QuickOpen({ workspace, onOpen, onClose }) {
  const [files, setFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    if (!workspace.trim()) {
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    setError("");
    const queryString = new URLSearchParams({ workspace: workspace.trim() });
    requestJson(`/api/agent/workspace/files?${queryString.toString()}`)
      .then((result) => {
        if (cancelled) return;
        setFiles(result.files || []);
        if (result.truncated) {
          setError(
            `文件较多，仅索引前 ${result.count || result.files?.length || 0} 个（已跳过构建产物）`,
          );
        }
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
  }, [workspace]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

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

  const results = useMemo(() => filterFiles(files, query), [files, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector(".quick-open-item.active");
    item?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, results]);

  function openFile(path) {
    onOpen(path);
  }

  function handleInputKeyDown(event) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => Math.min(results.length - 1, current + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(0, current - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = results[activeIndex];
      if (target) openFile(target);
    }
  }

  return (
    <div
      className="quick-open-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="搜索文件"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="quick-open">
        <div className="quick-open-input">
          <span className="quick-open-icon" aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            value={query}
            placeholder="搜索文件（Ctrl+P）"
            aria-label="搜索文件"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
            spellCheck="false"
          />
          <button type="button" title="关闭 (Esc)" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="quick-open-list" ref={listRef}>
          {loading && <p className="quick-open-hint">正在索引文件…</p>}
          {!loading && error && <p className="quick-open-hint">{error}</p>}
          {!loading &&
            results.map((file, index) => {
              const parts = file.split("/");
              const name = parts.pop();
              const directory = parts.join("/");
              return (
                <button
                  type="button"
                  key={file}
                  className={`quick-open-item${index === activeIndex ? " active" : ""}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => openFile(file)}
                  title={file}
                >
                  <span className="quick-open-name">{name}</span>
                  {directory && <span className="quick-open-path">{directory}</span>}
                </button>
              );
            })}
          {!loading && !error && !results.length && (
            <p className="quick-open-hint">没有匹配的文件</p>
          )}
        </div>

        <footer className="quick-open-footer">
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span>{files.length.toLocaleString()} 个文件</span>
        </footer>
      </div>
    </div>
  );
}
