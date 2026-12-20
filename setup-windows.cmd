@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 goto missing
where npm.cmd >nul 2>&1
if errorlevel 1 goto missing
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 goto missing
call npm.cmd run setup
if errorlevel 1 goto failed
echo 設定完了。Hub が未起動なら start-windows.cmd を開いてください。
echo Setup complete. Open start-windows.cmd if the Hub is offline.
pause
exit /b 0
:missing
echo Node.js 24 以上と npm をインストールし、もう一度開いてください。
echo Install Node.js 24 or later with npm from https://nodejs.org/
pause
exit /b 1
:failed
echo 上のエラーを確認し、再実行してください。設定と会話はそのまま残ります。
echo Check the error above, then run setup again.
pause
exit /b 1
