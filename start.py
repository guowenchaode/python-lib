########################################
# TOP #
########################################
############## TOP IMPORT FUNC #########
import sys

import argparse
import os
import shutil
import subprocess
import time
import traceback
from datetime import datetime
from pathlib import Path


def _logging_functions():
    sys.path.append(r"D:/Git/github/python-lib")
    from py_lib.func import log, log_error

    return log, log_error


########################################
def build_arg_parser():
    parser = argparse.ArgumentParser(description="Action")
    parser.add_argument(
        "--action",
        dest="action",
        required=False,
        help="action (including build-ui to compile the React frontend)",
    )
    parser.add_argument("--text", dest="text", required=False, help="text")
    parser.add_argument(
        "--video_index", dest="video_index", required=False, help="video_index"
    )
    parser.add_argument(
        "--enable_plan", dest="enable_plan", required=False, help="enable_plan"
    )
    parser.add_argument(
        "--enable_video", dest="enable_video", required=False, help="enable_video"
    )
    parser.add_argument("--host", default="127.0.0.1", help="FastAPI bind address")
    parser.add_argument("--port", type=int, default=8765, help="FastAPI port")
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Do not open the local FastAPI page automatically",
    )
    return parser.parse_args()


def test(txt):
    log, _ = _logging_functions()
    log(txt)


def build_ui():
    frontend = Path(__file__).resolve().parent / "agent_lib" / "frontend"
    if not shutil.which("npm"):
        raise RuntimeError("npm is required to build the React UI")
    if os.name == "nt":
        subprocess.run("npm run build", cwd=frontend, check=True, shell=True)
    else:
        subprocess.run(["npm", "run", "build"], cwd=frontend, check=True)


########################################
# BODY #
########################################
"""
INPUT YOUR SCRIPT HERE
"""


def run():
    try:
        pass
    # save_work_note
    # save_work_note()
    except Exception as e:
        traceback.print_exc()


def start_threads(video_index=1, enable_cam=False, enable_plan=True):
    from threading import Thread

    from cam_lib.cam import start_cam
    from date_lib.date_parser import start_plan_and_wait
    from ui_lib.message_window import show_message

    t5 = Thread(target=show_message)
    t5.start()

    if enable_cam:
        log("start cam thread")
        thread = Thread(target=start_cam, args=(video_index,))
        thread.start()

    if enable_plan:
        log("start plan thread")
        thread = Thread(target=start_plan_and_wait)
        thread.start()

    # thread = Thread(target=start_server)
    # thread.start()

    # thread = Thread(target=start_self_service)
    # thread.start()
    thread = Thread(target=monite_pc)
    thread.start()


def monite_pc(slp=60):
    from chrome_lib.chrome import get_last_history

    _, log_error = _logging_functions()
    while True:
        try:
            ## save active title
            log_error(f"[TASK] save task list")

            # save_active_title
            # save_active_title()

            # monite()

            last_url = get_last_history()

            log_error(f"[url]{last_url}")

        except print(0):
            pass
        finally:
            time.sleep(slp)


def main(video, enable_cam=False, enable_plan=True, slp=3):
    log, _ = _logging_functions()
    # START THREAD
    log(
        f"Start Main Thread, video={video} enable_cam={enable_cam} enable_plan={enable_plan}"
    )
    start_threads(video, False, enable_plan)
    while True:
        try:
            run()
        except print(0):
            pass
        finally:
            time.sleep(slp)


def start_web():

    import webbrowser

    import uvicorn

    from python_lib_server import app

    url = f"http://{args.host}:{args.port}/agent/"
    print(f"python-lib FastAPI server: http://{args.host}:{args.port}/")
    print(f"Ollama Agent page: {url}")
    print("Press Ctrl+C to stop the server.")
    if not args.no_browser:
        webbrowser.open(url)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


########################################
########################################

# BOTTOM #
########################################
if __name__ == "__main__":
    try:
        start = datetime.now()
        args = build_arg_parser()
        if args.action == "build-ui":
            build_ui()
            print("React UI build completed.")
        elif args.action in {"server", "agent-web"}:
            start_web()
        else:
            log, _ = _logging_functions()
            log(f"__dir__: {__file__}")
            log(f"### [start-try]: action=[{args.action}]")
        ###########################################
        if args.action in {"server", "agent-web", "build-ui"}:
            pass
        elif args.action == "test":
            test(args.text)
        elif args.action == "start":
            main(int(args.video_index), bool(args.enable_plan), bool(args.enable_video))
        else:
            # test(args.text)
            # main(int(1), bool("False"), bool("False"))
            start_web()
        ###########################################
        if args.action not in {"server", "agent-web", "build-ui"}:
            end = datetime.now()
            inter = end - start
            log(f"### [end-try]: [{inter}]")
    except Exception:
        traceback.print_exc()
        sys.exit(1)
    else:
        if args.action not in {"server", "agent-web", "build-ui"}:
            fine = datetime.now()
            inter = fine - start
            log(f"### [finally]: [{inter}]")
