import { useState } from "react";
import { requestJson } from "../api.js";

const commandLanguages = new Set(["cmd", "cmd.exe", "bat", "shell", "sh", "bash", "powershell", "ps1"]);

export default function MessageContent({ content, workspace }) {
  const sections = content.split(/```([\w.+-]*)\r?\n?([\s\S]*?)```/g);
  const rendered = [];
  for (let index = 0; index < sections.length; index += 3) {
    if (sections[index]) {
      rendered.push(
        <span className="message-text" key={`text-${index}`}>{sections[index]}</span>,
      );
    }
    if (index + 2 < sections.length) {
      const language = sections[index + 1].toLowerCase();
      rendered.push(
        <CommandBlock
          code={sections[index + 2].replace(/^\r?\n|\r?\n$/g, "")}
          language={language}
          workspace={workspace}
          key={`code-${index}`}
        />,
      );
    }
  }
  return <div className="message-content">{rendered}</div>;
}

function CommandBlock({ code, language, workspace }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const canRun = commandLanguages.has(language);

  async function runCommand() {
    setBusy(true);
    setResult(null);
    try {
      const response = await requestJson("/api/agent/execute-command", {
        method: "POST",
        body: JSON.stringify({ workspace, command: code }),
      });
      setResult(response);
    } catch (error) {
      setResult({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="code-block">
      {language && <span className="code-language">{language}</span>}
      <pre><code>{code}</code></pre>
      {canRun && (
        <button
          type="button"
          className="secondary"
          onClick={runCommand}
          disabled={busy || !workspace}
          title={!workspace ? "先选择 workspace" : "仅执行后端允许的检查命令"}
        >
          {busy ? "执行中…" : "执行检查命令"}
        </button>
      )}
      {!workspace && canRun && <small className="muted">选择 workspace 后可运行受限检查命令。</small>}
      {result && (
        <pre className={result.error || result.exit_code !== 0 ? "command-error" : "command-result"}>
          {result.error || `exit code: ${result.exit_code}\n${result.output || "(no output)"}`}
        </pre>
      )}
    </div>
  );
}
