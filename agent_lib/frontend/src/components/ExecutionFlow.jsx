import { useEffect, useState } from "react";
import { requestJson } from "../api.js";
import { formatDuration } from "../formatDuration.js";

const FLOW_STEPS = [
  { node: "initialize", label: "初始化", hint: "模型与会话检查点" },
  { node: "index_repository", label: "索引", hint: "扫描工作区源码" },
  { node: "plan_changes", label: "Planner", hint: "制定修改计划" },
  { node: "slice_step", label: "切片", hint: "提取目标代码" },
  { node: "implement_task", label: "Coder", hint: "生成修改内容" },
  { node: "validate", label: "校验", hint: "语法与结构检查" },
  { node: "apply_changes", label: "写入", hint: "应用文件修改" },
  { node: "done", label: "完成", hint: "输出结果" },
];

const NODE_BY_LABEL = [
  ["索引工作区", "index_repository"],
  ["Planner 分析并制定计划", "plan_changes"],
  ["Planner 修正计划格式", "plan_changes"],
  ["切片目标代码", "slice_step"],
  ["Coder ", "implement_task"],
  ["语法检查", "validate"],
  ["写入文件", "apply_changes"],
  ["任务完成", "done"],
];

function nodeOfStep(step) {
  const stepId = step.id || "";
  const prefix = stepId.split("-")[0];
  if (FLOW_STEPS.some((item) => item.node === prefix)) return prefix;
  const title = step.title || "";
  const match = NODE_BY_LABEL.find(([label]) => title.startsWith(label));
  return match ? match[1] : null;
}

function statusOfNode(node, statuses) {
  const values = statuses[node] || [];
  if (values.includes("running")) return "running";
  if (values.includes("failed")) return "failed";
  if (values.includes("completed")) return "completed";
  if (values.includes("cancelled")) return "cancelled";
  return "pending";
}

function stepDuration(step) {
  const start = Date.parse(step.started_at || "");
  if (!Number.isFinite(start)) return null;
  const end = Date.parse(step.updated_at || step.started_at || "");
  return Math.max(0, (Number.isFinite(end) ? end : Date.now()) - start);
}


const TASK_STATUS_LABEL = {
  running: "执行中",
  completed: "成功",
  failed: "失败",
  skipped: "跳过",
  pending: "等待",
};

function planTasksOf(steps) {
  for (const step of steps) {
    const tasks = step.details?.tasks;
    if (Array.isArray(tasks) && tasks.length) return tasks;
  }
  // Older runs did not store the plan; rebuild rows from Coder/slice steps.
  const seen = new Set();
  const derived = [];
  for (const step of steps) {
    const details = step.details || {};
    if (!details.file) continue;
    const title = step.title || "";
    if (!title.startsWith("Coder") && !title.startsWith("切片")) continue;
    const key = `${details.file}::${details.symbol || ""}::${details.method || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    derived.push({
      task_id: details.task_id || `t${derived.length + 1}`,
      relative_file: details.file,
      symbol: details.symbol,
      method: details.method,
      slice_start_line: details.slice_start_line,
      slice_end_line: details.slice_end_line,
      instruction: title,
    });
  }
  return derived;
}


function sliceBreakdown(tasks) {
  const counts = { javaMethod: 0, javaType: 0, python: 0, other: 0 };
  for (const task of tasks) {
    const file = String(task.relative_file || task.file || "").toLowerCase();
    if (task.method || task.operation === "add_static_javadoc") {
      counts.javaMethod += 1;
    } else if (file.endsWith(".java")) {
      counts.javaType += 1;
    } else if (file.endsWith(".py")) {
      counts.python += 1;
    } else {
      counts.other += 1;
    }
  }
  return counts;
}

function sliceSummary(tasks) {
  if (!tasks.length) return "";
  const counts = sliceBreakdown(tasks);
  const parts = [];
  if (counts.javaMethod) parts.push(`方法 ${counts.javaMethod}`);
  if (counts.javaType) parts.push(`Java 类型 ${counts.javaType}`);
  if (counts.python) parts.push(`Python 符号 ${counts.python}`);
  if (counts.other) parts.push(`其他 ${counts.other}`);
  return parts.join(" / ");
}

const STATUS_LABEL = {
  running: "执行中",
  completed: "成功",
  failed: "失败",
  cancelled: "已停止",
  pending: "等待",
};

export default function ExecutionFlow({ job }) {
  const [selectedNode, setSelectedNode] = useState(null);
  const [showTasks, setShowTasks] = useState(false);
  const [selectedTask, setSelectedTask] = useState(null);
  const [taskContext, setTaskContext] = useState(null);
  const [taskContextError, setTaskContextError] = useState("");
  const [taskContextLoading, setTaskContextLoading] = useState(false);

  useEffect(() => {
    setShowTasks(false);
    setSelectedTask(null);
    setTaskContext(null);
    setTaskContextError("");
  }, [job?.id]);

  async function openTaskContext(task) {
    setSelectedTask(task);
    setTaskContext(null);
    setTaskContextError("");
    setTaskContextLoading(true);
    try {
      const result = await requestJson("/api/agent/task-preview", {
        method: "POST",
        body: JSON.stringify({
          workspace: job?.workspace,
          file: task.relative_file || task.file,
          symbol: task.symbol || null,
          method: task.method || null,
          instruction: task.instruction || "",
          operation: task.operation || null,
        }),
      });
      setTaskContext(result);
    } catch (error) {
      setTaskContextError(error.message);
    } finally {
      setTaskContextLoading(false);
    }
  }
  const steps = job?.action_steps || [];
  const statuses = {};
  const stepsByNode = {};
  for (const step of steps) {
    const node = nodeOfStep(step);
    if (!node) continue;
    statuses[node] = statuses[node] || [];
    statuses[node].push(step.status);
    stepsByNode[node] = stepsByNode[node] || [];
    stepsByNode[node].push(step);
  }

  const planTasks = planTasksOf(steps);
  const taskStatusById = {};
  const taskStatusByTarget = {};
  for (const step of steps) {
    const taskId = step.details?.task_id;
    if (taskId) taskStatusById[taskId] = step.status;
    const key = `${step.details?.file || ""}::${step.details?.symbol || ""}::${step.details?.method || ""}`;
    if (step.details?.file) taskStatusByTarget[key] = step.status;
  }
  const detailById = {};
  const detailByTarget = {};
  for (const step of steps) {
    const details = step.details || {};
    if (!details.file) continue;
    detailById[details.task_id] = details;
    detailByTarget[
      `${details.file}::${details.symbol || ""}::${details.method || ""}`
    ] = details;
  }
  const slices = sliceSummary(planTasks);
  const taskNumbers = {};
  planTasks.forEach((task, index) => {
    taskNumbers[task.task_id || `t${index + 1}`] = index + 1;
  });

  const jobStatus = job?.status;
  const finished = ["succeeded", "failed", "cancelled"].includes(jobStatus);
  const nodes = FLOW_STEPS.map((item) => {
    let status = statusOfNode(item.node, statuses);
    if (!finished) return { ...item, status };
    if (status === "running" || status === "pending") {
      status =
        jobStatus === "succeeded"
          ? "completed"
          : jobStatus === "cancelled"
            ? "cancelled"
            : "failed";
    }
    return { ...item, status };
  });
  if (jobStatus === "succeeded") nodes[nodes.length - 1].status = "completed";

  const runningIndex = nodes.findIndex((item) => item.status === "running");
  const firstUnfinished = nodes.findIndex(
    (item) => item.status === "pending" || item.status === "failed",
  );
  const activeIndex = runningIndex >= 0 ? runningIndex : firstUnfinished;
  const selected = nodes.find((item) => item.node === selectedNode);
  const selectedTaskDiff = selectedTask
    ? (
        steps.find((step) => {
          const details = step.details || {};
          if (selectedTask.task_id && details.task_id === selectedTask.task_id) {
            return true;
          }
          return (
            details.file === (selectedTask.relative_file || selectedTask.file) &&
            (details.symbol || "") === (selectedTask.symbol || "") &&
            (details.method || "") === (selectedTask.method || "") &&
            Boolean(details.diff)
          );
        })?.details?.diff || ""
      )
    : "";

  return (
    <section className="execution-flow" aria-label="LangGraph 执行流程">
      <header className="execution-flow-head">
        <span>LangGraph 流程</span>
        <span className={`flow-job ${jobStatus}`}>{jobStatus}</span>
      </header>
      <ol className="flow-track">
        {nodes.map((item, index) => {
          const isActive = index === activeIndex;
          return (
            <li
              key={item.node}
              className={`flow-node ${item.status}${isActive ? " active" : ""}${
                selectedNode === item.node ? " selected" : ""
              }`}
              title={`${item.label} · ${item.hint} · ${STATUS_LABEL[item.status]}（点击查看详情）`}
              onClick={() => {
                if (item.node === "plan_changes") {
                  setShowTasks((value) => !value);
                }
                setSelectedNode((current) =>
                  current === item.node ? null : item.node,
                );
              }}
            >
              <span className={`flow-light ${item.status}`} aria-hidden="true" />
              <span className="flow-label">{item.label}</span>
              <span className="flow-state">
                {STATUS_LABEL[item.status]}
                {item.node === "plan_changes" && planTasks.length > 0
                  ? ` · ${planTasks.length} 子任务`
                  : ""}
                {item.node === "slice_step" && slices ? ` · ${slices}` : ""}
              </span>
              {index < nodes.length - 1 && (
                <span
                  className={`flow-connector ${item.status}`}
                  aria-hidden="true"
                />
              )}
            </li>
          );
        })}
      </ol>

      {showTasks && planTasks.length > 0 && (
        <div className="flow-tasks">
          <div className="flow-tasks-head">
            Planner 子任务 · {planTasks.length} 个（编号 / 依赖 / 切片 / 状态）
          </div>
          <ol>
            {planTasks.map((task, index) => {
              const taskId = task.task_id || `t${index + 1}`;
              const fallbackKey = `${task.relative_file || task.file || ""}::${task.symbol || ""}::${task.method || ""}`;
              const status =
                taskStatusById[taskId] ||
                taskStatusByTarget[fallbackKey] ||
                "pending";
              const deps = Array.isArray(task.depends_on)
                ? task.depends_on
                : [];
              const detail =
                detailById[taskId] || detailByTarget[fallbackKey] || {};
              const sliceStart =
                task.slice_start_line ?? detail.slice_start_line;
              const sliceEnd = task.slice_end_line ?? detail.slice_end_line;
              return (
                <li
                  key={`${taskId}-${index}`}
                  className={`${status}${
                    selectedTask === task ? " selected" : ""
                  }`}
                  onClick={() => openTaskContext(task)}
                  title="点击查看拟发送的上下文"
                >
                  <span className="task-no">#{index + 1}</span>
                  <span className="task-id">{taskId}</span>
                  <span
                    className="task-target"
                    title={task.instruction || task.target || ""}
                  >
                    {task.relative_file || task.file || ""}
                    {task.symbol ? `::${task.symbol}` : ""}
                    {task.method ? `.${task.method}` : ""}
                  </span>
                  <span className="task-slice">
                    {sliceStart ? `L${sliceStart}-${sliceEnd ?? sliceStart}` : "—"}
                  </span>
                  <span className="task-deps">
                    {deps.length
                      ? `依赖 ${deps
                          .map((dep) =>
                            taskNumbers[dep] ? `#${taskNumbers[dep]}` : dep,
                          )
                          .join(", ")}`
                      : "无依赖"}
                  </span>
                  <span className={`task-status ${status}`}>
                    {TASK_STATUS_LABEL[status] || status}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {!showTasks && planTasks.length > 0 && (
        <p className="flow-hint">点击 Planner 节点查看全部子任务与依赖。</p>
      )}

      {selectedTask && (
        <div className="task-context">
          <div className="task-context-head">
            <span>
              拟发送上下文 · {selectedTask.relative_file || selectedTask.file}
              {selectedTask.symbol ? `::${selectedTask.symbol}` : ""}
              {selectedTask.method ? `.${selectedTask.method}` : ""}
            </span>
            <button
              type="button"
              title="关闭"
              onClick={() => setSelectedTask(null)}
            >
              ×
            </button>
          </div>
          {taskContextLoading && <p className="flow-hint">正在读取切片…</p>}
          {taskContextError && (
            <p className="flow-hint error">{taskContextError}</p>
          )}
          {taskContext && (
            <>
              <div className="task-context-meta">
                {taskContext.start_line
                  ? `L${taskContext.start_line}-${taskContext.end_line}`
                  : "整文件"}{" "}
                · {taskContext.characters.toLocaleString()} 字符
                {taskContext.imports ? ` · 含 imports` : ""}
              </div>
              <pre>{taskContext.source}</pre>
              {taskContext.context && (
                <>
                  <div className="task-context-meta">
                    拟发送 Request（system + prompt，尚未执行也可预览）
                  </div>
                  <pre className="task-request">{taskContext.context}</pre>
                </>
              )}
              {selectedTaskDiff && (
                <>
                  <div className="task-context-meta">拟修改内容（diff）</div>
                  <pre className="task-diff">{selectedTaskDiff}</pre>
                </>
              )}
            </>
          )}
        </div>
      )}

      {selected && (
        <div className="flow-detail">
          <div className="flow-detail-head">
            <span>
              {selected.label} · {selected.hint} · {STATUS_LABEL[selected.status]}
            </span>
            <button
              type="button"
              title="关闭详情"
              onClick={() => setSelectedNode(null)}
            >
              ×
            </button>
          </div>
          {(stepsByNode[selected.node] || []).length ? (
            <ul className="flow-detail-list">
              {(stepsByNode[selected.node] || []).map((step) => {
                const duration = stepDuration(step);
                return (
                  <li key={step.id} className={step.status}>
                    <span className={`step-light ${step.status}`} aria-hidden="true" />
                    <strong>{step.title}</strong>
                    <span className="flow-detail-status">
                      {STATUS_LABEL[step.status] || step.status}
                    </span>
                    {duration !== null && (
                      <span className="flow-detail-time">
                        耗时 {formatDuration(duration)}
                      </span>
                    )}
                    {step.model && (
                      <span className="flow-detail-model">{step.model}</span>
                    )}
                    {step.action && <p>{step.action}</p>}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="flow-detail-empty">该节点尚未执行。</p>
          )}
        </div>
      )}
    </section>
  );
}
