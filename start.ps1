# Starts the NOC Desk backend and opens the single GUI.
$ErrorActionPreference = 'Stop'
$server = Join-Path $PSScriptRoot 'server\server.ps1'
$port = 8787

Start-Process -FilePath 'powershell.exe' `
  -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$server`"") `
  -WindowStyle Minimized

Start-Sleep -Seconds 2
Start-Process "http://localhost:$port"
Write-Host "NOC Desk is running at http://localhost:$port"
