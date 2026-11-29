@echo off
setlocal

if not defined OLLAMA_PLANNER_MODEL set "OLLAMA_PLANNER_MODEL=deepseek-r1:8b"
if not defined OLLAMA_CODER_MODEL set "OLLAMA_CODER_MODEL=qwen2.5-coder:1.5b"

echo Interactive Ollama conversation test.
echo Chat / planner model: %OLLAMA_PLANNER_MODEL%
echo Code model: %OLLAMA_CODER_MODEL%
if defined WORKSPACE_PATH echo Workspace: %WORKSPACE_PATH%
if not defined WORKSPACE_PATH echo Workspace will be prompted because WORKSPACE_PATH is not set.
echo Agent changes may be written to the workspace you provide.
call "%~dp0run_agent.bat"
exit /b %ERRORLEVEL%
