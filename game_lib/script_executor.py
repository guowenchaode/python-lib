import time
import pyautogui
import traceback
import os  # 新增：用于目录处理
from tkinter import messagebox
from typing import List
from data_models import ScriptCommand
from config_manager import CONFIG


class ScriptExecutor:
    def __init__(self, commands: List[ScriptCommand], main_window=None):
        self.commands = commands
        self.running = False
        self.paused = False
        self.current_index = 0
        self.current_loop_count = 1
        self.loop = True
        self.loop_interval = CONFIG["default_loop_interval"]
        self.main_window = main_window  # 保存主窗口引用
        # 定义cache目录（可根据CONFIG配置，这里示例为固定路径）
        self.cache_dir = CONFIG.get("cache_dir", "./cache/screenshots")

    def toggle_pause(self):
        self.paused = not self.paused

    def resume(self):
        self.paused = False

    def stop(self):
        self.running = False

    def execute_next(self):
        try:
            cmd = self.commands[self.current_index]
            cmd_info = f"命令：{cmd.key}, 坐标：({cmd.abs_x}, {cmd.abs_y})"
            print(
                f"[{self.current_loop_count}] 脚本执行循环中... 当前索引：{self.current_index + 1} / {len(self.commands)}, 命令：{cmd_info}"
            )
            action = cmd.action

            is_ignored = (
                cmd.loop_count > 0
                and self.current_loop_count > 0
                and self.current_loop_count % cmd.loop_count != 0
            )

            if is_ignored:
                print(
                    f"命令 {cmd.key} 被忽略，循环计数：{cmd.loop_count} / {self.current_loop_count}"
                )
                return
            elif action == "click":
                last_x, last_y = pyautogui.position()
                print(f"当前鼠标位置: ({last_x}, {last_y})")
                pyautogui.click(cmd.abs_x, cmd.abs_y)
                cmd.status = "已执行"
                pyautogui.moveTo(last_x, last_y)
            else:
                cmd.status = "已执行"
        except Exception as e:
            traceback.print_exc()
        finally:
            self.current_index += 1
            time.sleep(1)

    def wait_next_loop(self):
        print(f"[{self.current_loop_count}] 脚本循环结束，等待下一轮开始...")
        # self.ui_callbacks["on_loop_end"]()

        left = int(self.loop_interval)

        while left > 0 and self.running:
            print(f"[{self.current_loop_count}] 下一轮脚本将在 {left} 秒后开始...")
            time.sleep(1)
            left -= 1

        self.current_index = 0
        self.current_loop_count += 1

        # ========== 新增：保存main_window截图到cache目录 ==========
        if self.current_loop_count % 10 == 0:
            self.save_main_window_screenshot()

    def save_main_window_screenshot(self):
        """保存main_window的截图到cache目录"""
        try:
            # 确保cache目录存在
            os.makedirs(self.cache_dir, exist_ok=True)

            if self.main_window:
                # 获取tkinter窗口的坐标和尺寸
                x = self.main_window.winfo_x()
                y = self.main_window.winfo_y()
                width = self.main_window.winfo_width()
                height = self.main_window.winfo_height()
                # 截取指定区域（窗口区域）
                screenshot = pyautogui.screenshot(region=(x, y, width, height))
            else:
                # 如果没有主窗口，截取全屏
                screenshot = pyautogui.screenshot()

            # 截图文件名（包含循环次数，避免覆盖）
            screenshot_name = f"main_window_loop_{self.current_loop_count}.png"
            screenshot_path = os.path.join(self.cache_dir, screenshot_name)

            # 保存截图
            screenshot.save(screenshot_path)
            print(f"[{self.current_loop_count}] 主窗口截图已保存至：{screenshot_path}")

        except Exception as e:
            print(f"[{self.current_loop_count}] 保存截图失败：{str(e)}")
            traceback.print_exc()

    def check_status(self):
        while self.paused and self.running:
            print("脚本暂停中...")
            time.sleep(1)

    def start(self):
        if self.running or not self.commands:
            return

        self.running = True
        self.paused = False
        # self.ui_callbacks["on_start"]()

        command_count = len(self.commands)
        print(f"脚本开始执行，共有 {command_count} 条命令。")
        try:
            while self.running:
                try:
                    self.check_status()

                    if self.current_index >= 0 and self.current_index < command_count:
                        self.execute_next()
                    else:
                        self.wait_next_loop()
                except Exception as e:
                    print(f"脚本执行异常：{str(e)}")
                    traceback.print_exc()
        except Exception as e:
            error_msg = f"脚本执行异常：{str(e)}"
            print(error_msg)
            traceback.print_exc()
            messagebox.showerror("脚本错误", error_msg)
