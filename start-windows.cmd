@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where npm.cmd >nul 2>&1
if errorlevel 1 goto missing
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 goto missing
if not exist "node_modules\.bin\tsx.cmd" goto setup
call npm.cmd start -w @agentpwa/hub
if errorlevel 1 goto failed
exit /b 0
:missing
echo Node.js 24 以上と npm が必要です。Install Node.js 24+ and npm from https://nodejs.org/
pause
exit /b 1
:setup
echo 最初に setup-windows.cmd を実行してください。Run setup-windows.cmd first.
pause
exit /b 1
:failed
echo 起動できません。EADDRINUSE の場合は同じポートが使用中です。既存の Hub を確認してください。
echo If the port is in use, check for a running Hub before restarting.
pause
exit /b 1
