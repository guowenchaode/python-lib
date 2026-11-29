import { Link } from "react-router-dom";

const icons = {
  explorer: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 3.5h7.5l3 3v10.2a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M5.5 6.8v12.4a1.3 1.3 0 0 0 1.3 1.3h8.6" />
    </svg>
  ),
  history: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 7.4V12l3.2 2" />
    </svg>
  ),
  chat: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 4.8h16v11.4H9.4L4 20.4Z" />
      <path d="M8 9h8M8 12.2h5.5" />
    </svg>
  ),
  settings: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.2v2.2M12 18.6v2.2M3.2 12h2.2M18.6 12h2.2M5.8 5.8l1.6 1.6M16.6 16.6l1.6 1.6M18.2 5.8l-1.6 1.6M7.4 16.6l-1.6 1.6" />
    </svg>
  ),
};

export default function ActivityBar({ active, onSelect }) {
  const items = [
    { id: "explorer", title: "资源管理器 (Ctrl+B)" },
    { id: "history", title: "执行历史" },
    { id: "chat", title: "Copilot Chat (Ctrl+Alt+B)" },
  ];

  return (
    <nav className="activity-bar" aria-label="活动栏">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`activity-item${active === item.id ? " active" : ""}`}
          title={item.title}
          aria-label={item.title}
          aria-pressed={active === item.id}
          onClick={() => onSelect(item.id)}
        >
          {icons[item.id]}
        </button>
      ))}
      <div className="activity-spacer" />
      <Link className="activity-item" to="/ollama/" title="Ollama 管理">
        <span className="settings-icon">{icons.settings}</span>
      </Link>
    </nav>
  );
}
