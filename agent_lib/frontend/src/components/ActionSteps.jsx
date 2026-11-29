import { useState } from "react";
import { formatDateTime } from "../formatDateTime.js";
import { formatDuration } from "../formatDuration.js";

function stepElapsed(step, now) {
  if (!step.started_at) return null;
  const start = Date.parse(step.started_at);
  if (!Number.isFinite(start)) return null;
  const running = step.status === "running";
  const end = running ? now : Date.parse(step.updated_at || step.started_at);
  if (!Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function StepTiming({ step, now }) {
  const elapsed = stepElapsed(step, now);
  if (elapsed === null) return null;
  const attempts = Array.isArray(step.details?.attempt_durations)
    ? step.details.attempt_durations
    : [];
  return (
    <div className="step-timing">
      <span className="op-chip timing" title="从该步骤开始到现在的总耗时">
        耗时 {formatDuration(elapsed)}
      </span>
      {attempts.map((milliseconds, index) => (
        <span
          className="op-chip attempt-time"
          key={`${index}-${milliseconds}`}
          title={`第 ${index + 1} 次模型请求耗时`}
        >
          第 {index + 1} 次 {formatDuration(milliseconds)}
        </span>
      ))}
    </div>
  );
}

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

function OperationChips({ details, onOpenFile }) {
  if (!details) return null;
  const chips = [];
  if (details.task_index && details.task_count) {
    chips.push(
      <span className="op-chip" key="task">
        任务 {details.task_index}/{details.task_count}
      </span>,
    );
  }
  if (details.attempt && details.attempts) {
    chips.push(
      <span className="op-chip" key="attempt">
        第 {details.attempt}/{details.attempts} 次尝试
      </span>,
    );
  }
  if (details.tokens) {
    chips.push(
      <span className="op-chip" key="tokens">
        {Number(details.tokens).toLocaleString()} tokens
      </span>,
    );
  }
  if (details.file) {
    chips.push(
      <button
        type="button"
        className="op-chip op-file"
        key="file"
        title={`在编辑器中打开 ${details.file}`}
        onClick={() => onOpenFile?.(details.file)}
      >
        文件 {details.file}
      </button>,
    );
  }
  if (details.symbol) {
    chips.push(
      <span className="op-chip" key="symbol">
        符号 {details.symbol}
      </span>,
    );
  }
  if (details.method) {
    chips.push(
      <span className="op-chip" key="method">
        方法 {details.method}
      </span>,
    );
  }
  if (Array.isArray(details.changed_files) && details.changed_files.length) {
    chips.push(
      <span className="op-chip" key="changed">
        更改 {details.changed_files.join(", ")}
      </span>,
    );
  }
  if (!chips.length) return null;
  return <div className="step-ops">{chips}</div>;
}

export default function ActionSteps({
  job,
  showTaskPrompt = false,
  showChatPrompt = false,
  onOpenCall,
  onOpenFile,
  onOpenContext,
  now = Date.now(),
}) {
  const [openSteps, setOpenSteps] = useState({});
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
            Coder: {job.coder_provider || "ollama"}/{job.coder_model}
          </div>
        </article>
      )}
      {steps.map((step) => (
        <article
          className={`chat-message execution-message ${step.status}${
            step.status === "running" ? " active" : ""
          }`}
          key={step.id}
        >
          <div className="message-heading">
            <span className="message-role">
              {step.status === "running" && (
                <span className="step-light running" aria-hidden="true" />
              )}
              {step.status === "completed" && (
                <span className="step-light completed" aria-hidden="true" />
              )}
              {step.status === "failed" && (
                <span className="step-light failed" aria-hidden="true" />
              )}
              {step.status === "cancelled" && (
                <span className="step-light cancelled" aria-hidden="true" />
              )}
              {step.actor || "Agent"}
            </span>
            <small>
              <span className={`execution-status ${step.status}`}>{step.status}</span>
              {step.updated_at && ` · ${formatDateTime(step.updated_at)}`}
            </small>
            <button
              type="button"
              className="step-toggle"
              onClick={() =>
                setOpenSteps((current) => ({
                  ...current,
                  [step.id]: !current[step.id],
                }))
              }
            >
              {openSteps[step.id] ? "收起" : "详情"}
            </button>
          </div>
          <strong className="execution-step-title">{step.title}</strong>
          {openSteps[step.id] && (
            <>
              <p>{step.action}</p>
              {step.model && <div className="execution-process-meta">{step.model}</div>}
              <OperationChips details={step.details} onOpenFile={onOpenFile} />
              <StepTiming step={step} now={now} />
              {step.status === "failed" && step.details?.error && (
                <p className="step-error">错误：{step.details.error}</p>
              )}
              <ActionDetails details={step.details} />
              {step.details?.context && onOpenContext && (
                <button
                  type="button"
                  className="call-link"
                  onClick={() => onOpenContext(step)}
                >
                  查看上下文 / 请求
                </button>
              )}
              {step.details?.call_id && onOpenCall && (
                <button
                  type="button"
                  className="call-link"
                  onClick={() => onOpenCall(step.details.call_id)}
                >
                  查看模型请求 / 返回
                </button>
              )}
            </>
          )}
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
