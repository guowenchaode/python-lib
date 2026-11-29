import { useEffect, useState } from "react";
import { requestJson } from "../api.js";

function treeUrl(workspace, path) {
  const query = new URLSearchParams({ workspace, path });
  return `/api/agent/workspace/tree?${query.toString()}`;
}

function extensionOf(name) {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).toLowerCase() : "";
}

function TreeEntry({
  entry,
  childrenByPath,
  expanded,
  loading,
  onToggle,
  onOpenFile,
  onAdd,
}) {
  const isDirectory = entry.type === "directory";
  return (
    <li className="tree-node">
      <div className="tree-row">
        <button
          type="button"
          className={`tree-entry${isDirectory ? " directory" : " file"}`}
          aria-expanded={isDirectory ? Boolean(expanded[entry.path]) : undefined}
          onClick={() => isDirectory ? onToggle(entry) : onOpenFile(entry.path)}
        >
          <span className="tree-chevron">
            {isDirectory ? (expanded[entry.path] ? "▾" : "▸") : ""}
          </span>
          {!isDirectory && (
            <span className={`tree-file-dot ${extensionOf(entry.name)}`} aria-hidden="true" />
          )}
          <span className="tree-name">{entry.name}</span>
          {loading[entry.path] && <span className="tree-loading">…</span>}
        </button>
        <button
          type="button"
          className="tree-add"
          title={isDirectory ? "添加文件夹到 Chat 上下文" : "添加文件到 Chat 上下文"}
          aria-label={`${isDirectory ? "添加文件夹" : "添加文件"} ${entry.name} 到 Chat 上下文`}
          onClick={(event) => {
            event.stopPropagation();
            onAdd?.(entry);
          }}
        >
          +
        </button>
      </div>
      {isDirectory && expanded[entry.path] && (
        <ul className="tree-children">
          {(childrenByPath[entry.path] || []).map((child) => (
            <TreeEntry
              key={child.path}
              entry={child}
              childrenByPath={childrenByPath}
              expanded={expanded}
              loading={loading}
              onToggle={onToggle}
              onOpenFile={onOpenFile}
              onAdd={onAdd}
            />
          ))}
          {!loading[entry.path] && !childrenByPath[entry.path]?.length && (
            <li className="tree-empty">空文件夹</li>
          )}
        </ul>
      )}
    </li>
  );
}

export default function WorkspaceTree({ workspace, onOpenFile, onAdd }) {
  const [childrenByPath, setChildrenByPath] = useState({});
  const [expanded, setExpanded] = useState({});
  const [loading, setLoading] = useState({});
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setChildrenByPath({});
    setExpanded({});
    setLoading({});
    setError("");
    if (!workspace.trim()) return undefined;

    setLoading({ ".": true });
    requestJson(treeUrl(workspace.trim(), "."))
      .then((result) => {
        if (cancelled) return;
        setChildrenByPath({ ".": result.entries });
        setExpanded({ ".": true });
        if (result.truncated) {
          setError("工作区根目录项目过多，仅显示前 300 项。");
        }
      })
      .catch((requestError) => {
        if (!cancelled) setError(requestError.message);
      })
      .finally(() => {
        if (!cancelled) setLoading({});
      });

    return () => {
      cancelled = true;
    };
  }, [workspace]);

  async function toggleDirectory(entry) {
    if (expanded[entry.path]) {
      setExpanded((current) => ({ ...current, [entry.path]: false }));
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(childrenByPath, entry.path)) {
      setLoading((current) => ({ ...current, [entry.path]: true }));
      try {
        const result = await requestJson(treeUrl(workspace.trim(), entry.path));
        setChildrenByPath((current) => ({ ...current, [entry.path]: result.entries }));
        if (result.truncated) {
          setError(`${entry.path} 项目过多，仅显示前 300 项。`);
        }
      } catch (requestError) {
        setError(requestError.message);
        return;
      } finally {
        setLoading((current) => ({ ...current, [entry.path]: false }));
      }
    }
    setExpanded((current) => ({ ...current, [entry.path]: true }));
  }

  if (!workspace.trim()) {
    return <p className="editor-muted">选择工作区以浏览文件。</p>;
  }
  return (
    <div className="workspace-tree">
      {error && <p className="tree-error">{error}</p>}
      {loading["."] && <p className="editor-muted">正在读取工作区…</p>}
      <ul className="tree-root">
        {(childrenByPath["."] || []).map((entry) => (
          <TreeEntry
            key={entry.path}
            entry={entry}
            childrenByPath={childrenByPath}
            expanded={expanded}
            loading={loading}
            onToggle={toggleDirectory}
            onOpenFile={onOpenFile}
            onAdd={onAdd}
          />
        ))}
      </ul>
    </div>
  );
}
