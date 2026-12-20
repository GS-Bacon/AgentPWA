@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules\.bin\tsx.cmd" goto setup
call npm.cmd start -w @agentpwa/hub
if errorlevel 1 goto failed
exit /b 0
:setup
echo 最初に setup-windows.cmd を実行してください。Run setup-windows.cmd first.
pause
exit /b 1
:failed
echo 起動できません。EADDRINUSE の場合は同じポートが使用中です。既存の Hub を確認してください。
echo If the port is in use, check for a running Hub before restarting.
pause
exit /b 1
