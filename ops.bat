@echo off
setlocal
pushd "%~dp0"

:menu
echo.
echo python-lib operations
echo 1. Compile React UI
echo 2. Start FastAPI backend
echo 3. Run Agent tests
echo 0. Exit
set "choice="
set /p "choice=Select an operation: "

if "%choice%"=="1" goto build_ui
if "%choice%"=="2" goto start_server
if "%choice%"=="3" goto test_agent
if "%choice%"=="0" goto done
echo Invalid selection.
goto menu

:build_ui
python start.py --action build-ui
if errorlevel 1 echo UI build failed.
goto menu

:start_server
python start.py --action server
goto menu

:test_agent
call agent_lib\test_agent.bat
goto menu

:done
popd
exit /b 0
