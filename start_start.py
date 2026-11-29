import runpy
import sys
from pathlib import Path


VIDEO_INDEX = "1"
ENABLE_PLAN = "1"
ENABLE_VIDEO = "0"


def main() -> None:
    project_root = Path(__file__).resolve().parent
    start_script = project_root / "start.py"
    if not start_script.is_file():
        raise FileNotFoundError(f"Start script not found: {start_script}")

    original_argv = sys.argv
    sys.argv = [
        str(start_script),
        "--action",
        "start",
        "--video_index",
        VIDEO_INDEX,
        "--enable_plan",
        ENABLE_PLAN,
        "--enable_video",
        ENABLE_VIDEO,
    ]
    try:
        runpy.run_path(str(start_script), run_name="__main__")
    finally:
        sys.argv = original_argv


if __name__ == "__main__":
    main()
