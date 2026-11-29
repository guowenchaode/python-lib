import { formatDateTime } from "../formatDateTime.js";

function ActionDetails({ details }) {
  if (!details || !Object.keys(details).length) return null;
  const { tasks, ...fields } = details;
  return (
    <details className="action-details">
      <summary>查看步骤详情</summary>
      {tasks && (
        <ol className="planned-task-list">
          {tasks.map((task, index) => (
            <li key={`${task.file}-${task.symbol}-${index}`}>
              <strong>{task.relative_file || task.file}</strong>
              {task.symbol && <span> · {task.symbol}</span>}
              {task.method && <span> / {task.method}</span>}
              {task.instruction && <p>{task.instruction}</p>}
            </li>
          ))}
        </ol>
      )}
      {Object.keys(fields).length > 0 && <pre>{JSON.stringify(fields, null, 2)}</pre>}
    </details>
  );
}

export default function ActionSteps({
  job,
  showTaskPrompt = false,
  showChatPrompt = false,
}) {
  if (!job) return null;

  const steps = job?.action_steps || [];
  return (
    <>
      {(showTaskPrompt || showChatPrompt) && (
        <article className="chat-message user execution-prompt">
          <div className="message-heading">
            <span className="message-role">
              {showTaskPrompt ? "You · 执行任务" : "You"}
            </span>
            <small>
              {job.created_at ? formatDateTime(job.created_at) : ""}
              {job.client_ip ? ` · ${job.client_ip}` : ""}
            </small>
          </div>
          <p>{job.task}</p>
          <div className="execution-process-meta">
            Planner: {job.planner_provider}/{job.planner_model}
            {" · "}
            Coder: Ollama/{job.coder_model}
          </div>
        </article>
      )}
      {steps.map((step) => (
        <article className={`chat-message execution-message ${step.status}`} key={step.id}>
          <div className="message-heading">
            <span className="message-role">{step.actor || "Agent"}</span>
            <small>
              <span className={`execution-status ${step.status}`}>{step.status}</span>
              {step.updated_at && ` · ${formatDateTime(step.updated_at)}`}
            </small>
          </div>
          <strong className="execution-step-title">{step.title}</strong>
          <p>{step.action}</p>
          {step.model && <div className="execution-process-meta">{step.model}</div>}
          <ActionDetails details={step.details} />
        </article>
      ))}
      {!steps.length && (
        <article className="chat-message execution-message running">
          <div className="message-heading">
            <span className="message-role">Agent</span>
            <small className={`execution-status ${job.status}`}>{job.status}</small>
          </div>
          <p>{job.current_action || "等待执行步骤…"}</p>
        </article>
      )}
      {job.error && (
        <article className="chat-message execution-message failed">
          <div className="message-heading">
            <span className="message-role">执行失败</span>
            <small className="execution-status failed">failed</small>
          </div>
          <p>{job.error}</p>
        </article>
      )}
      {job.execution_type === "task" && job.status === "succeeded" && (
        <article className="chat-message execution-message completed">
          <div className="message-heading">
            <span className="message-role">Agent</span>
            <small className="execution-status completed">succeeded</small>
          </div>
          <p>
            {job.changed_files?.length
              ? `任务完成，修改文件：${job.changed_files.join(", ")}`
              : "任务完成，没有修改文件。"}
          </p>
        </article>
      )}
    </>
  );
}
