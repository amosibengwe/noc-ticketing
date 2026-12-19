# ============================================================
# NOC Desk backend
# - Serves the single-page GUI
# - Owns the AIVA connection (gateway URL, site, token, sync)
# - Exposes a small local REST API
# Token and sync state never leave the server except as status.
# ============================================================

param(
  [int]$Port = 8787
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root = Split-Path -Parent $PSScriptRoot
$DataDir = Join-Path $PSScriptRoot 'data'
$ConfigPath = Join-Path $DataDir 'aiva-config.json'
$CachePath = Join-Path $DataDir 'aiva-last-sync.json'

function Write-JsonFile($Path, $Object) {
  $dir = Split-Path -Parent $Path
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  ($Object | ConvertTo-Json -Depth 25) | Set-Content -Path $Path -Encoding UTF8
}

function Read-JsonFile($Path, $Default) {
  if (-not (Test-Path $Path)) { return $Default }
  try { return (Get-Content $Path -Raw | ConvertFrom-Json) } catch { return $Default }
}

function Get-AivaConfig {
  $defaults = @{
    gatewayUrl      = 'https://gateway.aivacloud.net'
    siteUrl         = 'https://www.aivacloud.net/#/site/676113d6dda5c31fed4b0470'
    clientId        = '60ee9eddb91ec763d32cf766'
    siteId          = '676113d6dda5c31fed4b0470'
    token           = ''
    autoSync        = $true
    intervalSeconds = 120
    lastSyncAt      = $null
    lastError       = $null
    lastResult      = $null
    alarmCounts     = $null
  }

  $saved = Read-JsonFile $ConfigPath $null
  if ($saved) {
    foreach ($p in $saved.PSObject.Properties) { $defaults[$p.Name] = $p.Value }
  }
  return $defaults
}

function Save-AivaConfig {
  Write-JsonFile $ConfigPath $script:Config
}

function Get-PublicAivaConfig {
  $cache = Read-JsonFile $CachePath @{ items = @(); syncedAt = $null }
  $items = @($cache.items)

  return @{
    gatewayUrl      = $script:Config.gatewayUrl
    siteUrl         = $script:Config.siteUrl
    clientId        = $script:Config.clientId
    siteId          = $script:Config.siteId
    hasToken        = [bool]$script:Config.token
    autoSync        = [bool]$script:Config.autoSync
    intervalSeconds = [int]$script:Config.intervalSeconds
    lastSyncAt      = $script:Config.lastSyncAt
    lastError       = $script:Config.lastError
    lastResult      = $script:Config.lastResult
    alarmCounts     = $script:Config.alarmCounts
    cachedCount     = $items.Count
    cacheSyncedAt   = $cache.syncedAt
  }
}

function Get-AlarmCategory($Text) {
  $v = ([string]$Text).ToLower()
  if ($v -match 'hvac|crac|crah|chiller|temperature|humidity|hot aisle|cold aisle|cooling|condenser') { return 'Cooling' }
  if ($v -match 'ups|pdu|power|generator|fuel|ats|battery|breaker|mains|bypass') { return 'Power' }
  if ($v -match 'sensor|environment') { return 'Environmental' }
  if ($v -match 'switch|router|firewall|network|uplink|port ') { return 'Network' }
  if ($v -match 'server|esxi|virtual machine') { return 'Server' }
  if ($v -match 'storage|disk|raid|san') { return 'Storage' }
  if ($v -match 'door|access|fire|security') { return 'Security' }
  return 'Other'
}

function Convert-AlarmToItem($Alarm) {
  $device = [string]$Alarm.device_name
  if (-not $device) { $device = 'AIVA device' }
  $text = [string]$Alarm.description
  if (-not $text) { $text = 'Alarm' }

  $site = [string]$Alarm.site_name
  if (-not $site) { $site = [string]$Alarm.site_id }
  if (-not $site) { $site = 'AIVA site' }

  $triggered = [string]$Alarm.triggered_at
  if (-not $triggered) { $triggered = (Get-Date).ToUniversalTime().ToString('o') }
  $stamp = ($triggered -replace '[^0-9]', '')
  if ($stamp.Length -gt 14) { $stamp = $stamp.Substring(0, 14) }

  $base = ("$device-$text").ToLower() -replace '[^a-z0-9]+', '-'
  $base = $base.Trim('-')
  if ($base.Length -gt 60) { $base = $base.Substring(0, 60) }
  $slug = "$base-$stamp"

  $severity = switch ([string]$Alarm.priority) {
    'Urgent'   { 'P1'; break }
    'Critical' { 'P2'; break }
    'Warning'  { 'P3'; break }
    'Event'    { 'P4'; break }
    default    { 'P3' }
  }

  $category = Get-AlarmCategory "$device $text"
  $team = switch ($category) {
    'Power'         { 'Facilities & Power'; break }
    'Cooling'       { 'Facilities & Power'; break }
    'Environmental' { 'Data Centre Operations'; break }
    'Network'       { 'Network Engineering'; break }
    'Server'        { 'Server & Storage'; break }
    'Storage'       { 'Server & Storage'; break }
    default         { 'NOC Team' }
  }

  $status = 'New'
  if ($Alarm.is_cleared) { $status = 'Resolved' }

  $client = [string]$Alarm.client_name
  $duration = [string]$Alarm.duration
  $priority = [string]$Alarm.priority

  $siteLine = "Site: $site"
  if ($client) { $siteLine += " ($client)" }
  $priorityLine = "Priority: $priority"
  if ($duration) { $priorityLine += " / active $duration" }
  $impact = ''
  if ($client) { $impact = "$client site" }

  $lines = @(
    $text
    "Device: $device"
    $siteLine
    $priorityLine
    "Triggered: $triggered"
  )

  return @{
    externalId  = "AIVA-ALM-$slug"
    aivaRef     = "AIVA-ALM-$slug"
    title       = "$device - $text"
    description = ($lines -join "`n")
    severity    = $severity
    status      = $status
    system      = $device
    category    = $category
    site        = $site
    location    = ''
    assignee    = $null
    team        = $team
    impact      = $impact
    createdAt   = $triggered
  }
}

function Invoke-AivaSync {
  if (-not $script:Config.token) {
    return @{ ok = $false; error = 'No AIVA token configured. Add it in AIVA settings (stored only on this backend).' }
  }

  $filter = [uri]::EscapeDataString('{"is_cleared":false}')
  $url = '{0}/api/realtimeread/alarms?page=1&page_size=200&sort=-triggered_at&client_id={1}&site_id={2}&active=true&filter={3}' -f `
    $script:Config.gatewayUrl.TrimEnd('/'), $script:Config.clientId, $script:Config.siteId, $filter

  try {
    $response = Invoke-RestMethod -Uri $url -Headers @{ Authorization = $script:Config.token } -Method Get -TimeoutSec 30
    $alarms = @($response.data)
    $items = @($alarms | ForEach-Object { Convert-AlarmToItem $_ })
    $syncedAt = (Get-Date).ToUniversalTime().ToString('o')

    Write-JsonFile $CachePath @{
      syncedAt    = $syncedAt
      siteId      = $script:Config.siteId
      alarmCounts = $response.alarm_counts
      items       = $items
    }

    $byPriority = @{}
    foreach ($group in ($alarms | Group-Object priority)) { $byPriority[$group.Name] = $group.Count }

    $script:Config.lastSyncAt = $syncedAt
    $script:Config.lastError = $null
    $script:Config.lastResult = @{ total = $items.Count; byPriority = $byPriority }
    $script:Config.alarmCounts = $response.alarm_counts
    Save-AivaConfig

    return @{ ok = $true; syncedAt = $syncedAt; count = $items.Count; alarmCounts = $response.alarm_counts }
  } catch {
    $message = $_.Exception.Message
    $script:Config.lastError = $message
    Save-AivaConfig
    return @{ ok = $false; error = $message }
  }
}

function Send-Json($Context, $StatusCode, $Object) {
  $json = $Object | ConvertTo-Json -Depth 25 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $Context.Response.StatusCode = $StatusCode
  $Context.Response.ContentType = 'application/json; charset=utf-8'
  $Context.Response.Headers.Add('Cache-Control', 'no-store')
  $Context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $Context.Response.Close()
}

function Send-File($Context, $RelativePath) {
  $path = Join-Path $Root $RelativePath
  if (-not (Test-Path $path)) { Send-Json $Context 404 @{ error = 'Not found' }; return }

  $bytes = [IO.File]::ReadAllBytes($path)
  $ext = [IO.Path]::GetExtension($path)
  $Context.Response.ContentType = switch ($ext) {
    '.html' { 'text/html; charset=utf-8'; break }
    '.css'  { 'text/css; charset=utf-8'; break }
    '.js'   { 'application/javascript; charset=utf-8'; break }
    '.json' { 'application/json; charset=utf-8'; break }
    default { 'application/octet-stream' }
  }
  $Context.Response.Headers.Add('Cache-Control', 'no-cache')
  $Context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $Context.Response.Close()
}

function Read-BodyJson($Context) {
  $reader = New-Object IO.StreamReader($Context.Request.InputStream, $Context.Request.ContentEncoding)
  $text = $reader.ReadToEnd()
  $reader.Close()
  if (-not $text) { return $null }
  return ($text | ConvertFrom-Json)
}

function Handle-Request($Context) {
  $path = $Context.Request.Url.AbsolutePath
  $method = $Context.Request.HttpMethod

  if ($method -eq 'GET' -and ($path -eq '/' -or $path -eq '/index.html')) { Send-File $Context 'index.html'; return }
  if ($method -eq 'GET' -and ($path -eq '/styles.css' -or $path -eq '/app.js')) { Send-File $Context $path.TrimStart('/'); return }

  if ($path -eq '/api/health' -and $method -eq 'GET') {
    Send-Json $Context 200 @{ ok = $true; app = 'NOC Desk'; version = '2.0'; time = (Get-Date).ToUniversalTime().ToString('o') }
    return
  }

  if ($path -eq '/api/aiva/status' -and $method -eq 'GET') {
    Send-Json $Context 200 (Get-PublicAivaConfig)
    return
  }

  if ($path -eq '/api/aiva/alarms' -and $method -eq 'GET') {
    $cache = Read-JsonFile $CachePath @{ items = @(); syncedAt = $null }
    Send-Json $Context 200 @{ syncedAt = $cache.syncedAt; items = @($cache.items) }
    return
  }

  if ($path -eq '/api/aiva/settings' -and $method -eq 'POST') {
    $body = Read-BodyJson $Context
    if (-not $body) { Send-Json $Context 400 @{ error = 'JSON body required' }; return }

    $names = @($body.PSObject.Properties.Name)
    if ($names -contains 'gatewayUrl' -and $body.gatewayUrl) { $script:Config.gatewayUrl = ([string]$body.gatewayUrl).Trim().TrimEnd('/') }
    if ($names -contains 'siteUrl' -and $body.siteUrl) { $script:Config.siteUrl = ([string]$body.siteUrl).Trim() }
    if ($names -contains 'clientId' -and $body.clientId) { $script:Config.clientId = ([string]$body.clientId).Trim() }
    if ($names -contains 'siteId' -and $body.siteId) { $script:Config.siteId = ([string]$body.siteId).Trim() }
    if ($names -contains 'intervalSeconds' -and $body.intervalSeconds) { $script:Config.intervalSeconds = [Math]::Max(30, [int]$body.intervalSeconds) }
    if ($names -contains 'autoSync') { $script:Config.autoSync = [bool]$body.autoSync }
    if ($names -contains 'clearToken' -and $body.clearToken) { $script:Config.token = '' }
    if ($names -contains 'token' -and [string]$body.token) { $script:Config.token = ([string]$body.token).Trim() }

    Save-AivaConfig
    $script:NextSync = (Get-Date).AddSeconds([int]$script:Config.intervalSeconds)
    Send-Json $Context 200 (Get-PublicAivaConfig)
    return
  }

  if ($path -eq '/api/aiva/sync' -and $method -eq 'POST') {
    $result = Invoke-AivaSync
    $script:NextSync = (Get-Date).AddSeconds([int]$script:Config.intervalSeconds)
    Send-Json $Context 200 $result
    return
  }

  Send-Json $Context 404 @{ error = "No route for $method $path" }
}

# ---------- main loop ----------

$script:Config = Get-AivaConfig
$script:NextSync = (Get-Date).AddSeconds([int]$script:Config.intervalSeconds)

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "NOC Desk backend listening on http://localhost:$Port"

while ($listener.IsListening) {
  $task = $listener.GetContextAsync()

  # Wait for a request, but run the AIVA auto-sync on the side.
  while (-not $task.Wait(1000)) {
    if ($script:Config.autoSync -and $script:Config.token -and (Get-Date) -ge $script:NextSync) {
      $result = Invoke-AivaSync
      if ($result.ok) { Write-Host "[AIVA] synced $($result.count) alarms at $($result.syncedAt)" }
      else { Write-Host "[AIVA] sync failed: $($result.error)" }
      $script:NextSync = (Get-Date).AddSeconds([int]$script:Config.intervalSeconds)
    }
  }

  $context = $task.Result
  try {
    Handle-Request $context
  } catch {
    Write-Host "[HTTP] error: $($_.Exception.Message)"
    try { Send-Json $context 500 @{ error = $_.Exception.Message } } catch { }
  }
}
