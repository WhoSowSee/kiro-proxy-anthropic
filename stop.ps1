# kiro-proxy-anthropic stop script - Windows PowerShell
# Finds the process listening on KIRO_PROXY_PORT (default 11437) and stops it.
# Usage:
#   .\stop.ps1
#   .\stop.ps1 -Port 11500
#   $env:KIRO_PROXY_PORT=11500; .\stop.ps1

param(
  [int]$Port = $(if ($env:KIRO_PROXY_PORT) { [int]$env:KIRO_PROXY_PORT } else { 11437 })
)

$ErrorActionPreference = "Stop"

Write-Host "Looking for kiro-proxy-anthropic on port $Port ..."

$conns = @()
try {
  $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
} catch {
  Write-Host "No process is listening on port $Port. Nothing to stop." -ForegroundColor Yellow
  exit 0
}

$processIds = $conns | Select-Object -ExpandProperty OwningProcess -Unique
if (-not $processIds -or $processIds.Count -eq 0) {
  Write-Host "No process is listening on port $Port. Nothing to stop." -ForegroundColor Yellow
  exit 0
}

$stopped = 0
foreach ($procId in $processIds) {
  try {
    $proc = Get-Process -Id $procId -ErrorAction Stop
    Write-Host "Stopping PID $procId ($($proc.ProcessName)) on port $Port ..."
    Stop-Process -Id $procId -Force -ErrorAction Stop
    $stopped++
  } catch {
    Write-Warning "Failed to stop PID ${procId}: $($_.Exception.Message)"
  }
}

Start-Sleep -Milliseconds 400

$still = @()
try {
  $still = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
} catch {}

if ($still -and $still.Count -gt 0) {
  Write-Warning "Port $Port is still in use after stop attempts."
  exit 1
}

Write-Host "Stopped $stopped process(es). Port $Port is free." -ForegroundColor Green
