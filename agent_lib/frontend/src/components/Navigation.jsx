import { NavLink } from "react-router-dom";
import { useEffect, useState } from "react";

function formatStamp(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function Navigation() {
  const [version, setVersion] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/version")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled && data) setVersion(data);
      })
      .catch(() => {
        /* version badge is optional */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <nav className="app-nav" aria-label="主导航">
      <NavLink className="brand" to="/agent/">
        python-lib
      </NavLink>
      <NavLink to="/agent/">代码 Agent</NavLink>
      <NavLink to="/ollama/">Ollama 管理</NavLink>
      <a href="/api/docs">API 文档</a>
      {version && (
        <span
          className="app-version"
          title={[
            `版本：${version.commit}`,
            `后端代码更新：${formatStamp(version.backend_updated_at)}`,
            `后端启动：${formatStamp(version.backend_started_at)}`,
            `前端构建：${formatStamp(version.frontend_built_at)}`,
          ].join("\n")}
        >
          v{version.commit}
          <span>后端 {formatStamp(version.backend_started_at)}</span>
          <span>前端构建 {formatStamp(version.frontend_built_at)}</span>
        </span>
      )}
    </nav>
  );
}
