# EFB-Test PC & Tablet Companion Server (Pure PowerShell - Windows 10/11 Smart App Control safe)
param(
  [int]$Port = 8088,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'EFB-Test Companion Server'
$rootDir = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path.TrimEnd('\')
$rootFull = $rootDir + '\'
$SERVER_VERSION = 2
$OtaWhitelistTop = @('index.html', 'manifest.webmanifest', 'css', 'js', 'icons', 'apps', 'vendor', 'tools/server.ps1')

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11 -bor [Net.SecurityProtocolType]::Tls
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$MimeTypes = @{
  '.html'        = 'text/html; charset=utf-8'
  '.htm'         = 'text/html; charset=utf-8'
  '.css'         = 'text/css; charset=utf-8'
  '.js'          = 'application/javascript; charset=utf-8'
  '.json'        = 'application/json; charset=utf-8'
  '.webmanifest' = 'application/manifest+json; charset=utf-8'
  '.png'         = 'image/png'
  '.jpg'         = 'image/jpeg'
  '.jpeg'        = 'image/jpeg'
  '.svg'         = 'image/svg+xml'
  '.ico'         = 'image/x-icon'
  '.pdf'         = 'application/pdf'
  '.apk'         = 'application/vnd.android.package-archive'
  '.zip'         = 'application/zip'
}

function Get-LocalIp {
  try {
    $sock = New-Object Net.Sockets.Socket([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Dgram, 0)
    $sock.Connect('8.8.8.8', 65530)
    $ip = ($sock.LocalEndPoint).Address.ToString()
    $sock.Close()
    if ($ip) { return $ip }
  } catch {}
  return '127.0.0.1'
}

function Json-Esc([string]$s) {
  if ([string]::IsNullOrEmpty($s)) { return '' }
  return $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '').Replace("`n", ' ')
}

function Get-LocalWebVersion {
  try {
    $p = Join-Path $rootDir 'js\app.js'
    if (Test-Path $p) {
      $js = [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)
      if ($js -match "const\s+VERSION\s*=\s*'([^']+)'") { return $Matches[1] }
    }
  } catch {}
  return '0.0.0'
}

function Compare-Semver([string]$a, [string]$b) {
  if ($a -ieq $b) { return 0 }
  $pa = ($a -split '-')[0] -split '\.'
  $pb = ($b -split '-')[0] -split '\.'
  $max = [Math]::Max($pa.Length, $pb.Length)
  for ($i = 0; $i -lt $max; $i++) {
    $na = 0; $nb = 0
    if ($i -lt $pa.Length) { [int]::TryParse($pa[$i], [ref]$na) | Out-Null }
    if ($i -lt $pb.Length) { [int]::TryParse($pb[$i], [ref]$nb) | Out-Null }
    if ($na -ne $nb) { return $(if ($na -gt $nb) { 1 } else { -1 }) }
  }
  $aPre = $a.Contains('-'); $bPre = $b.Contains('-')
  if ($aPre -and -not $bPre) { return -1 }
  if (-not $aPre -and $bPre) { return 1 }
  return [StringComparer]::OrdinalIgnoreCase.Compare($a, $b)
}

function Send-Resp($stream, [int]$code, [string]$text, [string]$ctype, [byte[]]$bodyBytes) {
  try {
    if ($null -eq $bodyBytes) { $bodyBytes = [byte[]]::new(0) }
    $hdr = "HTTP/1.1 $code $text`r`n" +
           "Content-Type: $ctype`r`n" +
           "Content-Length: $($bodyBytes.Length)`r`n" +
           "Connection: close`r`n" +
           "Access-Control-Allow-Origin: *`r`n" +
           "Access-Control-Allow-Methods: GET, POST, OPTIONS`r`n" +
           "Access-Control-Allow-Headers: Content-Type`r`n" +
           "Cache-Control: no-cache`r`n`r`n"
    $hb = [Text.Encoding]::ASCII.GetBytes($hdr)
    $stream.Write($hb, 0, $hb.Length)
    if ($bodyBytes.Length -gt 0) { $stream.Write($bodyBytes, 0, $bodyBytes.Length) }
    $stream.Flush()
  } catch {}
}

function Send-Json($stream, [int]$code, [string]$text, [string]$json) {
  Send-Resp $stream $code $text 'application/json; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes($json))
}

function Read-OrSeedState {
  $dataDir = Join-Path $rootDir 'data'
  if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Force $dataDir | Out-Null }
  $statePath = Join-Path $dataDir 'state.json'
  if (Test-Path $statePath) {
    $raw = [IO.File]::ReadAllText($statePath, [Text.Encoding]::UTF8).Trim()
    if ($raw.StartsWith('{') -and $raw.Contains('"apps"')) { return $raw }
  }
  $appJsPath = Join-Path $rootDir 'js\app.js'
  $js = if (Test-Path $appJsPath) { [IO.File]::ReadAllText($appJsPath, [Text.Encoding]::UTF8) } else { '' }
  $stamp = if ($js -match 'const DEFAULT_STAMP = (\d+);') { $Matches[1] } else { '0' }
  $appsRaw = if ($js -match '(?s)const DEFAULT_APPS = (\[.*?\]);') { $Matches[1] } else { '[]' }
  $setRaw = if ($js -match 'const DEFAULT_SETTINGS = (\{.*?\});') { $Matches[1] } else { '{}' }
  $seeded = "{`"stamp`":$stamp,`"apps`":$appsRaw,`"settings`":$setRaw}"
  [IO.File]::WriteAllText($statePath, $seeded, (New-Object Text.UTF8Encoding($false)))
  return $seeded
}

function Save-StateJson([string]$body) {
  if ([string]::IsNullOrWhiteSpace($body) -or -not $body.TrimStart().StartsWith('{') -or -not $body.Contains('"apps"')) {
    return '{"ok":false,"error":"invalid payload"}'
  }
  $curRaw = Read-OrSeedState
  $curStamp = 0L
  if ($curRaw -match '"stamp"\s*:\s*(\d+)') { [long]::TryParse($Matches[1], [ref]$curStamp) | Out-Null }
  $inStamp = 0L
  if ($body -match '"stamp"\s*:\s*(\d+)') { [long]::TryParse($Matches[1], [ref]$inStamp) | Out-Null }
  $force = $body -match '"force"\s*:\s*true'
  if (-not $force -and $inStamp -lt $curStamp) {
    return "{`"ok`":true,`"ignored`":true,`"stamp`":$curStamp}"
  }
  $dataDir = Join-Path $rootDir 'data'
  if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Force $dataDir | Out-Null }
  [IO.File]::WriteAllText((Join-Path $dataDir 'state.json'), $body.Trim(), (New-Object Text.UTF8Encoding($false)))
  return "{`"ok`":true,`"stamp`":$inStamp}"
}

function Sync-ChecklistFolder {
  try {
    $chkDir = Join-Path $rootDir 'checklists'
    if (-not (Test-Path $chkDir)) { New-Item -ItemType Directory -Force $chkDir | Out-Null }
    $chkFull = (Resolve-Path $chkDir).Path.TrimEnd('\') + '\'
    $idxPath = Join-Path $chkDir 'index.json'

    $disk = @{}
    Get-ChildItem $chkDir -Filter '*.pdf' -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
      $full = $_.FullName
      if ($full.StartsWith($chkFull, [StringComparison]::OrdinalIgnoreCase)) {
        $rel = $full.Substring($chkFull.Length).Replace('\', '/')
        $disk[$rel.ToLowerInvariant()] = @{ rel = $rel; size = [long]$_.Length }
      }
    }

    $entries = New-Object System.Collections.Generic.List[object]
    $seen = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)

    if (Test-Path $idxPath) {
      try {
        $existing = ConvertFrom-Json ([IO.File]::ReadAllText($idxPath, [Text.Encoding]::UTF8))
        foreach ($item in @($existing)) {
          if (-not $item.file) { continue }
          $relKey = ($item.file -replace '^(?:\.\./checklists/|/?checklists/)', '').TrimStart('/').Replace('\', '/')
          $lk = $relKey.ToLowerInvariant()
          if (-not $disk.ContainsKey($lk) -or $seen.Contains($relKey)) { continue }
          [void]$seen.Add($relKey)
          $info = $disk[$lk]
          $entries.Add([ordered]@{
            id       = if ($item.id) { [string]$item.id } else { 'pdf_' + (($info.rel.ToLower() -replace '[^a-z0-9]+', '_').Trim('_')) }
            aircraft = if ($item.aircraft) { [string]$item.aircraft } else { 'OTHER' }
            title    = if ($item.title) { [string]$item.title } else { [IO.Path]::GetFileNameWithoutExtension($info.rel) }
            file     = '../checklists/' + $info.rel
            size     = $info.size
          })
        }
      } catch {}
    }

    foreach ($k in ($disk.Keys | Sort-Object)) {
      $info = $disk[$k]
      if ($seen.Contains($info.rel)) { continue }
      [void]$seen.Add($info.rel)
      $base = [IO.Path]::GetFileNameWithoutExtension($info.rel)
      $ac = 'OTHER'
      if ($info.rel.Contains('/')) {
        $ac = $info.rel.Split('/')[0].ToUpper()
      } elseif ($base -match '^([A-Za-z0-9]+(?:-\d+)?)\b') {
        $ac = $Matches[1].ToUpper()
      }
      $title = (($base -replace '[-_]+', ' ') -replace '\s+', ' ').Trim()
      if ([string]::IsNullOrEmpty($title)) { $title = $base }
      $entries.Add([ordered]@{
        id       = 'pdf_' + (($info.rel.ToLower() -replace '[^a-z0-9]+', '_').Trim('_'))
        aircraft = $ac
        title    = $title
        file     = '../checklists/' + $info.rel
        size     = $info.size
      })
    }

    $jsonLines = foreach ($e in $entries) {
      "{`"id`":`"$(Json-Esc $e.id)`",`"aircraft`":`"$(Json-Esc $e.aircraft)`",`"title`":`"$(Json-Esc $e.title)`",`"file`":`"$(Json-Esc $e.file)`",`"size`":$($e.size)}"
    }
    $json = if ($entries.Count -eq 0) { '[]' } else { "[`r`n  " + ($jsonLines -join ",`r`n  ") + "`r`n]" }
    $old = if (Test-Path $idxPath) { [IO.File]::ReadAllText($idxPath, [Text.Encoding]::UTF8).Trim() } else { '' }
    if ($old -ne $json.Trim()) {
      [IO.File]::WriteAllText($idxPath, $json, (New-Object Text.UTF8Encoding($false)))
    }
  } catch {}
}

function Is-WhitelistedOtaPath([string]$rel) {
  if ([string]::IsNullOrEmpty($rel)) { return $false }
  $norm = $rel.Replace('\', '/').TrimStart('/')
  if ($norm.Contains('..') -or $norm.Contains(':')) { return $false }
  foreach ($top in $OtaWhitelistTop) {
    if ($norm -ieq $top -or $norm.StartsWith($top + '/', [StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

function Compute-Sha256Hex([byte[]]$bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($bytes)
    return ([BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Download-RemoteBytes([string]$url) {
  $req = [Net.HttpWebRequest]::Create($url)
  $req.Method = 'GET'
  $req.UserAgent = "VirtualEFB-Server/$SERVER_VERSION"
  $req.Timeout = 30000
  $req.ReadWriteTimeout = 30000
  $req.AllowAutoRedirect = $true
  $resp = $req.GetResponse()
  try {
    $rs = $resp.GetResponseStream()
    $ms = New-Object IO.MemoryStream
    $buf = New-Object byte[] 16384
    while (($n = $rs.Read($buf, 0, $buf.Length)) -gt 0) {
      $ms.Write($buf, 0, $n)
      if ($ms.Length -gt 32MB) { throw 'Bundle exceeds 32 MB safety limit' }
    }
    return $ms.ToArray()
  } finally {
    $resp.Close()
  }
}

function Build-LocalOtaZip {
  $ms = New-Object IO.MemoryStream
  $zip = New-Object IO.Compression.ZipArchive($ms, [IO.Compression.ZipArchiveMode]::Create, $true)
  try {
    foreach ($top in $OtaWhitelistTop) {
      $full = Join-Path $rootDir $top
      if (Test-Path $full -PathType Leaf) {
        $e = $zip.CreateEntry($top.Replace('\', '/'), [IO.Compression.CompressionLevel]::Optimal)
        $b = [IO.File]::ReadAllBytes($full)
        $s = $e.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
      } elseif (Test-Path $full -PathType Container) {
        Get-ChildItem $full -Recurse -File | ForEach-Object {
          $rel = $_.FullName.Substring($rootFull.Length).Replace('\', '/')
          $e = $zip.CreateEntry($rel, [IO.Compression.CompressionLevel]::Optimal)
          $b = [IO.File]::ReadAllBytes($_.FullName)
          $s = $e.Open(); $s.Write($b, 0, $b.Length); $s.Dispose()
        }
      }
    }
  } finally {
    $zip.Dispose()
  }
  return $ms.ToArray()
}

function Apply-OtaZip([string]$bundleUrl, [string]$expectedSha) {
  $zipBytes = Download-RemoteBytes $bundleUrl
  $actualSha = Compute-Sha256Hex $zipBytes
  if ($actualSha -ine $expectedSha) {
    throw "SHA-256 mismatch (expected $($expectedSha.Substring(0, [Math]::Min(12, $expectedSha.Length))), got $($actualSha.Substring(0, 12)))"
  }
  $stageDir = Join-Path ([IO.Path]::GetTempPath()) ('efb-ota-stage-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force $stageDir | Out-Null
  $stageFull = (Resolve-Path $stageDir).Path.TrimEnd('\') + '\'
  $staged = New-Object System.Collections.Generic.List[string]
  try {
    $ms = New-Object IO.MemoryStream(, $zipBytes)
    $zip = New-Object IO.Compression.ZipArchive($ms, [IO.Compression.ZipArchiveMode]::Read)
    try {
      foreach ($entry in $zip.Entries) {
        $rel = $entry.FullName.Replace('\', '/').TrimStart('/')
        if ([string]::IsNullOrEmpty($rel) -or $rel.EndsWith('/')) { continue }
        if (-not (Is-WhitelistedOtaPath $rel)) { continue }
        $destStage = [IO.Path]::GetFullPath((Join-Path $stageDir ($rel.Replace('/', '\'))))
        if (-not $destStage.StartsWith($stageFull, [StringComparison]::OrdinalIgnoreCase)) { throw "Unsafe zip entry: $rel" }
        $parent = Split-Path -Parent $destStage
        if ($parent) { New-Item -ItemType Directory -Force $parent | Out-Null }
        $es = $entry.Open()
        $fs = [IO.File]::Create($destStage)
        try { $es.CopyTo($fs) } finally { $fs.Dispose(); $es.Dispose() }
        $staged.Add($rel)
      }
    } finally {
      $zip.Dispose()
      $ms.Dispose()
    }
    if ($staged.Count -eq 0 -or -not (Test-Path (Join-Path $stageDir 'index.html'))) {
      throw 'Bundle missing index.html or whitelisted web files'
    }
    foreach ($rel in $staged) {
      $src = Join-Path $stageDir ($rel.Replace('/', '\'))
      $dst = [IO.Path]::GetFullPath((Join-Path $rootDir ($rel.Replace('/', '\'))))
      if (-not $dst.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { continue }
      $parent = Split-Path -Parent $dst
      if ($parent) { New-Item -ItemType Directory -Force $parent | Out-Null }
      [IO.File]::Copy($src, $dst, $true)
    }
    return $staged.Count
  } finally {
    Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# Start TCP listener (or open browser if already running)
$localIp = Get-LocalIp
$desktopUrl = "http://localhost:$Port/"
$tabletUrl = "http://${localIp}:$Port/"

try {
  $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::IPv6Any, $Port)
  $listener.Server.DualMode = $true
  $listener.Start()
} catch {
  $already = $false
  try {
    $info = Invoke-RestMethod "http://127.0.0.1:$Port/api/info" -TimeoutSec 2
    if ($info -and $info.app -eq 'VirtualEFB') { $already = $true }
  } catch {}
  if ($already) {
    Write-Host "EFB-Test Companion Server is already running on Port $Port." -ForegroundColor Green
    if (-not $NoBrowser) { Start-Process $desktopUrl }
    Start-Sleep -Seconds 1
    exit 0
  }
  Write-Host "Could not start server on Port ${Port}: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}

Write-Host '=================================================================' -ForegroundColor Cyan
Write-Host '             EFB-TEST - PC & TABLET COMPANION SERVER             ' -ForegroundColor Cyan
Write-Host '=================================================================' -ForegroundColor Cyan
Write-Host ''
Write-Host "  Server Status        : ACTIVE (Port $Port)" -ForegroundColor Green
Write-Host "  YOUR PC IP FOR TABLET: $localIp" -ForegroundColor Yellow
Write-Host "  TABLET BROWSER URL   : $tabletUrl" -ForegroundColor White
if (Test-Path (Join-Path $rootDir 'EFB-Test.apk')) {
  Write-Host "  TABLET APK DOWNLOAD  : ${tabletUrl}EFB-Test.apk" -ForegroundColor White
}
Write-Host "  PC DESKTOP BROWSER   : $desktopUrl" -ForegroundColor White
Write-Host ''
Write-Host '=================================================================' -ForegroundColor Cyan
Write-Host "  Opening $desktopUrl in your browser..." -ForegroundColor Cyan
Write-Host '  (Keep this window open while flying to sync checklists)' -ForegroundColor Cyan
Write-Host '  Close this window or press Ctrl+C to stop the server.' -ForegroundColor Cyan
Write-Host '=================================================================' -ForegroundColor Cyan

Sync-ChecklistFolder
if (-not $NoBrowser) {
  try { Start-Process $desktopUrl } catch {}
}

try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 10000
      $client.SendTimeout = 10000
      $stream = $client.GetStream()
      $buf = New-Object byte[] 65536
      $bytesRead = $stream.Read($buf, 0, $buf.Length)
      if ($bytesRead -le 0) { continue }

      $headerText = [Text.Encoding]::ASCII.GetString($buf, 0, $bytesRead)
      $headerEnd = $headerText.IndexOf("`r`n`r`n")
      if ($headerEnd -lt 0) { continue }

      $firstLine = $headerText.Substring(0, $headerText.IndexOf("`r`n"))
      $parts = $firstLine -split ' '
      if ($parts.Length -lt 2) { continue }

      $method = $parts[0].ToUpperInvariant()
      $rawUrl = $parts[1]
      $qIdx = $rawUrl.IndexOf('?')
      $pathPart = if ($qIdx -ge 0) { $rawUrl.Substring(0, $qIdx) } else { $rawUrl }
      $queryPart = if ($qIdx -ge 0) { $rawUrl.Substring($qIdx + 1) } else { '' }
      $path = [Uri]::UnescapeDataString($pathPart.TrimStart('/'))

      $contentLength = 0
      if ($headerText -match '(?i)Content-Length:\s*(\d+)') { [int]::TryParse($Matches[1], [ref]$contentLength) | Out-Null }
      $body = ''
      if ($contentLength -gt 0) {
        $bodyStart = $headerEnd + 4
        $already = $bytesRead - $bodyStart
        $ms = New-Object IO.MemoryStream
        if ($already -gt 0) { $ms.Write($buf, $bodyStart, [Math]::Min($already, $contentLength)) }
        while ($ms.Length -lt $contentLength) {
          $r = $stream.Read($buf, 0, [int][Math]::Min([long]$buf.Length, $contentLength - $ms.Length))
          if ($r -le 0) { break }
          $ms.Write($buf, 0, $r)
        }
        $body = [Text.Encoding]::UTF8.GetString($ms.ToArray())
        $ms.Dispose()
      }

      if ($method -eq 'OPTIONS') {
        Send-Resp $stream 204 'No Content' 'text/plain' ([byte[]]::new(0))
        continue
      }

      if ($method -eq 'GET' -and $path -eq 'api/info') {
        $ver = Get-LocalWebVersion
        Send-Json $stream 200 'OK' "{`"ok`":true,`"app`":`"VirtualEFB`",`"version`":`"$(Json-Esc $ver)`",`"serverVersion`":$SERVER_VERSION,`"ip`":`"$(Get-LocalIp)`",`"port`":$Port}"
        continue
      }

      if ($method -eq 'GET' -and $path -eq 'api/atis') {
        $icao = ''
        if ($queryPart -match '(?:^|&)icao=([^&]+)') { $icao = ([Uri]::UnescapeDataString($Matches[1]) -replace '[^A-Za-z0-9]', '').ToUpper() }
        try {
          $htmlBytes = Download-RemoteBytes "https://atis.guru/atis/$icao"
          Send-Resp $stream 200 'OK' 'text/html; charset=utf-8' $htmlBytes
        } catch {
          Send-Resp $stream 502 'Bad Gateway' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('502 Failed to fetch ATIS'))
        }
        continue
      }

      if ($method -eq 'GET' -and $path -eq 'api/state') {
        Send-Json $stream 200 'OK' (Read-OrSeedState)
        continue
      }

      if ($method -eq 'POST' -and $path -eq 'api/sync-defaults') {
        Send-Json $stream 200 'OK' (Save-StateJson $body)
        continue
      }

      if ($method -eq 'POST' -and $path -eq 'api/save-checklist') {
        try {
          $obj = ConvertFrom-Json $body
          if ($obj.aircraft -and $obj.title -and $obj.base64) {
            $ac = ([string]$obj.aircraft).Trim(); if (-not $ac) { $ac = 'OTHER' }
            $title = ([string]$obj.title).Trim(); if (-not $title) { $title = 'Checklist' }
            $id = if ($obj.id) { [string]$obj.id } else { 'chk_' + [DateTime]::UtcNow.Ticks }
            $safeName = ((($ac + '-' + $title) -replace '[^A-Za-z0-9._-]+', '-').Trim('-'))
            if (-not $safeName) { $safeName = 'checklist-' + [DateTime]::UtcNow.Ticks }
            $safeName += '.pdf'
            $chkDir = Join-Path $rootDir 'checklists'
            New-Item -ItemType Directory -Force $chkDir | Out-Null
            $pdfBytes = [Convert]::FromBase64String([string]$obj.base64)
            [IO.File]::WriteAllBytes((Join-Path $chkDir $safeName), $pdfBytes)
            Sync-ChecklistFolder
            Send-Json $stream 200 'OK' "{`"ok`":true,`"file`":`"../checklists/$(Json-Esc $safeName)`"}"
          } else {
            Send-Json $stream 400 'Bad Request' '{"ok":false,"error":"missing fields"}'
          }
        } catch {
          Send-Json $stream 500 'Internal Server Error' '{"ok":false}'
        }
        continue
      }

      if ($method -eq 'POST' -and $path -eq 'api/delete-checklist') {
        try {
          $obj = ConvertFrom-Json $body
          $delId = [string]$obj.id
          $chkDir = Join-Path $rootDir 'checklists'
          $chkFull = (Resolve-Path $chkDir).Path.TrimEnd('\') + '\'
          $idxPath = Join-Path $chkDir 'index.json'
          if ($delId -and (Test-Path $idxPath)) {
            $list = @(ConvertFrom-Json ([IO.File]::ReadAllText($idxPath, [Text.Encoding]::UTF8)))
            foreach ($item in $list) {
              if ($item.id -ieq $delId -and $item.file) {
                $rel = ($item.file -replace '^(?:\.\./checklists/|/?checklists/)', '').TrimStart('/').Replace('/', '\')
                $target = [IO.Path]::GetFullPath((Join-Path $chkDir $rel))
                if ($target.StartsWith($chkFull, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $target)) {
                  Remove-Item $target -Force -ErrorAction SilentlyContinue
                }
              }
            }
            Sync-ChecklistFolder
          }
          Send-Json $stream 200 'OK' '{"ok":true}'
        } catch {
          Send-Json $stream 500 'Internal Server Error' '{"ok":false}'
        }
        continue
      }

      if ($method -eq 'GET' -and $path -eq 'api/ota/check') {
        $baseUrl = ''
        if ($queryPart -match '(?:^|&)url=([^&]+)') { $baseUrl = [Uri]::UnescapeDataString($Matches[1]).Trim().TrimEnd('/') }
        if (-not $baseUrl) {
          Send-Json $stream 400 'Bad Request' '{"ok":false,"error":"Missing url parameter"}'
          continue
        }
        try {
          $manifestUrl = if ($baseUrl -match '\.json$') { $baseUrl } else { "$baseUrl/ota-manifest.json" }
          $manifestBase = $manifestUrl.Substring(0, $manifestUrl.LastIndexOf('/'))
          $raw = [Text.Encoding]::UTF8.GetString((Download-RemoteBytes $manifestUrl))
          $m = ConvertFrom-Json $raw
          if (-not $m.version -or -not $m.bundleSha256) { throw 'Invalid ota-manifest.json' }
          $localVer = Get-LocalWebVersion
          $upd = (Compare-Semver ([string]$m.version) $localVer) -gt 0
          $bFile = if ($m.bundleFile) { [string]$m.bundleFile } else { 'efb-web-bundle.zip' }
          $bundleUrl = if ($bFile -match '^https?://') { $bFile } else { "$manifestBase/$($bFile.TrimStart('/'))" }
          $respObj = [ordered]@{
            ok               = $true
            currentVersion   = $localVer
            remoteVersion    = [string]$m.version
            updateAvailable  = $upd
            serverVersion    = $SERVER_VERSION
            minServerVersion = [int]($m.minServerVersion)
            minNativeVersion = [int]($m.minNativeVersion)
            notes            = [string]$m.notes
            bundleUrl        = $bundleUrl
            bundleSize       = [long]($m.bundleSize)
            bundleSha256     = ([string]$m.bundleSha256).ToLowerInvariant()
          }
          Send-Json $stream 200 'OK' (ConvertTo-Json $respObj -Compress)
        } catch {
          Send-Json $stream 502 'Bad Gateway' "{`"ok`":false,`"error`":`"$(Json-Esc $_.Exception.Message)`"}"
        }
        continue
      }

      if ($method -eq 'POST' -and $path -eq 'api/ota/apply') {
        try {
          $reqObj = ConvertFrom-Json $body
          if (-not $reqObj.bundleUrl -or -not $reqObj.sha256) {
            Send-Json $stream 400 'Bad Request' '{"ok":false,"error":"Missing bundleUrl or sha256"}'
            continue
          }
          $cnt = Apply-OtaZip ([string]$reqObj.bundleUrl) ([string]$reqObj.sha256).Trim().ToLowerInvariant()
          $newVer = Get-LocalWebVersion
          Send-Json $stream 200 'OK' "{`"ok`":true,`"version`":`"$(Json-Esc $newVer)`",`"filesUpdated`":$cnt}"
        } catch {
          Send-Json $stream 500 'Internal Server Error' "{`"ok`":false,`"error`":`"$(Json-Esc $_.Exception.Message)`"}"
        }
        continue
      }

      if ($method -eq 'GET' -and ($path -eq 'api/ota/manifest' -or $path -eq 'api/ota/ota-manifest.json')) {
        try {
          $zb = Build-LocalOtaZip
          $sha = Compute-Sha256Hex $zb
          $ver = Get-LocalWebVersion
          Send-Json $stream 200 'OK' "{`"version`":`"$(Json-Esc $ver)`",`"minNativeVersion`":2,`"minServerVersion`":2,`"notes`":`"Local PC sync bundle`",`"bundleFile`":`"bundle.zip`",`"bundleSize`":$($zb.Length),`"bundleSha256`":`"$sha`"}"
        } catch {
          Send-Json $stream 500 'Internal Server Error' '{"ok":false}'
        }
        continue
      }

      if ($method -eq 'GET' -and ($path -eq 'api/ota/bundle.zip' -or $path -eq 'api/ota/efb-web-bundle.zip')) {
        try {
          $zb = Build-LocalOtaZip
          Send-Resp $stream 200 'OK' 'application/zip' $zb
        } catch {
          Send-Resp $stream 500 'Internal Server Error' 'text/plain' ([byte[]]::new(0))
        }
        continue
      }

      # Static file serving
      if ([string]::IsNullOrEmpty($path)) { $path = 'index.html' }
      if ($path -ieq 'checklists/index.json') { Sync-ChecklistFolder }
      $fullPath = [IO.Path]::GetFullPath((Join-Path $rootDir ($path.Replace('/', '\'))))
      if (-not $fullPath.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $fullPath -PathType Leaf)) {
        Send-Resp $stream 404 'Not Found' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('404 Not Found'))
        continue
      }
      $ext = [IO.Path]::GetExtension($fullPath).ToLowerInvariant()
      $mime = if ($MimeTypes.ContainsKey($ext)) { $MimeTypes[$ext] } else { 'application/octet-stream' }
      Send-Resp $stream 200 'OK' $mime ([IO.File]::ReadAllBytes($fullPath))
    } catch {
      # ignore per-connection errors
    } finally {
      $client.Close()
    }
  }
} finally {
  $listener.Stop()
}
