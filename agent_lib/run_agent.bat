@echo off
setlocal

pushd "%~dp0.." || exit /b 1

python -m agent_lib.conversation
set "EXIT_CODE=%ERRORLEVEL%"

popd
exit /b %EXIT_CODE%
