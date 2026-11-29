import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable


class EventLog:
    """Append local JSONL workflow events without storing source or model output."""

    def __init__(
        self,
        path: Path,
        event_callback: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._logger = logging.getLogger(f"agent_lib.{path.resolve()}")
        self._logger.setLevel(logging.INFO)
        self._logger.propagate = False
        self._event_callback = event_callback

        if not self._logger.handlers:
            handler = logging.FileHandler(path, encoding="utf-8")
            handler.setFormatter(logging.Formatter("%(message)s"))
            self._logger.addHandler(handler)

    def write(self, event: str, **fields: Any) -> None:
        record = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "event": event,
            **fields,
        }
        self._logger.info(json.dumps(record, ensure_ascii=False, default=str))
        if self._event_callback is not None:
            self._event_callback(record)

    def close(self) -> None:
        for handler in self._logger.handlers[:]:
            handler.flush()
            handler.close()
            self._logger.removeHandler(handler)

    def __enter__(self) -> "EventLog":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()
