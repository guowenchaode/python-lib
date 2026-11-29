@echo off
setlocal

pushd "%~dp0.." || exit /b 1

echo [1/3] Running unit tests...
python -m unittest discover -s agent_lib -p "test_*.py"
if errorlevel 1 goto failed

echo [2/3] Compiling Agent modules...
python -m compileall -q agent_lib
if errorlevel 1 goto failed

echo [3/3] Checking Agent CLI...
python -m agent_lib --help >nul
if errorlevel 1 goto failed

echo All Agent checks passed.
popd
exit /b 0

:failed
set "EXIT_CODE=%ERRORLEVEL%"
echo Agent checks failed with exit code %EXIT_CODE%.
popd
exit /b %EXIT_CODE%
