# email-platform 持久运行启动脚本
# 由 Windows 计划任务触发，崩溃自动重启

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeExe = "C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe"
$serverJs = Join-Path $scriptDir "server.js"
$logFile = Join-Path $scriptDir "server.log"

# 切到脚本所在目录
Set-Location $scriptDir

# 记录启动时间
$timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
Add-Content -Path $logFile -Value "=== Server started at $timestamp ==="

# 启动并保持运行；崩溃后自动重试
while ($true) {
    try {
        # 检查端口是否已被占用（可能是旧进程残留）
        $existing = Get-NetTCPConnection -LocalPort 9028 -ErrorAction SilentlyContinue
        if ($existing) {
            $pid = $existing.OwningProcess | Select-Object -First 1
            Add-Content -Path $logFile -Value "Killing stale process PID=$pid on port 9028"
            Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue
            Start-Sleep 2
        }

        Add-Content -Path $logFile -Value "Starting node server..."
        $process = Start-Process -FilePath $nodeExe -ArgumentList $serverJs -NoNewWindow -PassThru -RedirectStandardOutput $logFile -RedirectStandardError $logFile
        $process.WaitForExit()
        $exitCode = $process.ExitCode
        
        $now = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
        Add-Content -Path $logFile -Value "=== Server exited with code $exitCode at $now ==="
    }
    catch {
        $now = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
        Add-Content -Path $logFile -Value "=== Server crashed at $now: $_ ==="
    }
    
    # 崩溃后等 5 秒再重试
    Add-Content -Path $logFile -Value "Restarting in 5 seconds..."
    Start-Sleep 5
}
