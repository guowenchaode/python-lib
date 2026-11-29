"""Central logging setup for the Agent backend and CLI."""

from __future__ import annotations

import logging
import os
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path


def configure_agent_logging() -> logging.Logger:
    """Attach console + rotating file handlers to the ``agent_lib`` logger."""
    logger = logging.getLogger("agent_lib")
    if getattr(logger, "_agent_configured", False):
        return logger

    level_name = os.getenv("AGENT_LOG_LEVEL", "INFO").strip().upper()
    level = getattr(logging, level_name, logging.INFO)
    logger.setLevel(level)
    logger.propagate = False

    formatter = logging.Formatter(
        "%(asctime)s %(levelname)s [%(name)s] %(filename)s:%(lineno)d %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    console = logging.StreamHandler(sys.stderr)
    console.setFormatter(formatter)
    logger.addHandler(console)

    try:
        log_dir = Path.home() / ".python-lib"
        log_dir.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(
            log_dir / "agent.log",
            maxBytes=5 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
        )
        file_handler.setFormatter(formatter)
        logger.addHandler(file_handler)
    except OSError:
        logger.warning("Cannot open agent log file; console logging only")

    logger._agent_configured = True  # type: ignore[attr-defined]
    return logger
