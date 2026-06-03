@echo off
chcp 65001 >nul
echo.
echo ═══════════════════════════════════════
echo   📧 邮箱管理平台 启动中...
echo ═══════════════════════════════════════
echo.

cd /d "%~dp0"

C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe server.js

pause
