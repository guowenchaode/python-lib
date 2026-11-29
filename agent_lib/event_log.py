import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable


class EventLog:
    """Append workflow events as JSONL records without storing source code or model output."""

    def __init__(
        self,
        path: Path,
        event_callback: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        """创建以 ``path`` 为后端的日志对象。

        参数:
            path: JSONL 文件路径；如需要会创建父目录。
            event_callback: 可选回调，每条写入记录都会传入该回调。

        返回:
            None。

        异常:
            OSError: 父目录或日志文件无法创建/打开时抛出。

        副作用:
            创建父目录、打开文件处理器、配置不向上传播的 logger，并保存回调。
        """
        path.parent.mkdir(parents=True, exist_ok=True)
        self._logger = logging.getLogger(f"agent_lib.{path.resolve()}")
        self._logger.setLevel(logging.INFO)
        self._logger.propagate = False
        self._event_callback = event_callback

        if not self._logger.handlers:
            handler = logging.FileHandler(path, encoding="utf-8")
            handler.setFormatter(logging.Formatter("%(message)s"))
            self._logger.addHandler(handler)
        if not any(type(handler) is logging.StreamHandler for handler in self._logger.handlers):
            console = logging.StreamHandler()
            console.setFormatter(
                logging.Formatter(
                    "%(asctime)s %(levelname)s %(filename)s:%(lineno)d %(message)s"
                )
            )
            self._logger.addHandler(console)

    def write(self, event: str, **fields: Any) -> None:
        """追加一条带时间戳的 JSONL 事件记录。

        参数:
            event: 事件名称。
            **fields: 合并进记录中的额外可 JSON 序列化字段。

        返回:
            None。

        异常:
            TypeError: 记录值或嵌套键无法 JSON 序列化时抛出。
            ValueError: 记录包含无法序列化的循环引用时抛出。
            Exception: ``event_callback`` 抛出的任何异常都会向上传播。

        副作用:
            写入配置的文件日志，并在提供回调时调用回调。
        """
        record = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "event": event,
            **fields,
        }
        self._logger.info(json.dumps(record, ensure_ascii=False, default=str))
        if self._event_callback is not None:
            self._event_callback(record)

    def close(self) -> None:
        """刷新并关闭该日志上所有已附加的处理器。

        返回:
            None。

        异常:
            OSError: 刷新或关闭处理器失败时抛出。

        副作用:
            刷新并关闭每个文件处理器，并将其从 logger 中移除。
        """
        for handler in self._logger.handlers[:]:
            handler.flush()
            handler.close()
            self._logger.removeHandler(handler)

    def __enter__(self) -> "EventLog":
        """进入上下文管理器并返回当前日志对象。

        返回:
            当前 EventLog 实例。

        异常:
            None。
        """
        return self

    def __exit__(self, *_: object) -> None:
        """退出上下文管理器并关闭日志。

        参数:
            *_: 上下文管理器退出时传入的异常信息，忽略。

        返回:
            None。

        异常:
            OSError: 关闭日志处理器失败时抛出。

        副作用:
            调用 close() 刷新并关闭处理器。
        """
        self.close()