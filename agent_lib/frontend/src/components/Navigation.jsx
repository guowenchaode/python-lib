import { NavLink } from "react-router-dom";

export default function Navigation() {
  return (
    <nav className="app-nav" aria-label="主导航">
      <NavLink className="brand" to="/agent/">
        python-lib
      </NavLink>
      <NavLink to="/agent/">代码 Agent</NavLink>
      <NavLink to="/ollama/">Ollama 管理</NavLink>
      <a href="/api/docs">API 文档</a>
    </nav>
  );
}
