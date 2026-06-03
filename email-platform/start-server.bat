@echo off
cd /d "C:\Users\Administrator\WorkBuddy\MCP连接器开发\email-platform"

set NODE="C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe"

echo [%date% %time%] Starting email-platform server... >> server.log

:loop
    :: Kill any stale node on port 9028
    for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":9028" ^| findstr "LISTENING"') do (
        echo [%date% %time%] Killing stale PID %%a >> server.log
        taskkill /PID %%a /F 2>nul
        timeout /t 2 /nobreak >nul
    )

    echo [%date% %time%] Launching node server.js >> server.log
    %NODE% server.js >> server.log 2>&1

    echo [%date% %time%] Server exited with code %ERRORLEVEL%, restarting in 5s... >> server.log
    timeout /t 5 /nobreak >nul
    goto loop
