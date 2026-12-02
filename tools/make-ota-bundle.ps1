# Packages Virtual EFB web assets into dist/efb-web-bundle.zip + dist/ota-manifest.json
# Usage: powershell -ExecutionPolicy Bypass -File tools\make-ota-bundle.ps1 [-Version 2.4.1-test] [-Notes "Test update"] [-OutDir dist]
param(
  [string]$Version = '',
  [string]$Notes = 'Virtual EFB web update',
  [string]$OutDir = '',
  [int]$MinNativeVersion = 2,
  [int]$MinServerVersion = 2
)

$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $proj 'dist'
} elseif (-not [IO.Path]::IsPathRooted($OutDir)) {
  $OutDir = Join-Path $proj $OutDir
}

# Read VERSION from js/app.js if not explicitly provided
$appJsPath = Join-Path $proj 'js\app.js'
if ([string]::IsNullOrWhiteSpace($Version)) {
  $appJs = Get-Content -Raw -Encoding UTF8 $appJsPath
  if ($appJs -match "const\s+VERSION\s*=\s*'([^']+)'") {
    $Version = $Matches[1]
  } else {
    throw "Could not determine VERSION from js/app.js"
  }
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
$zipPath = Join-Path $OutDir 'efb-web-bundle.zip'
$manifestPath = Join-Path $OutDir 'ota-manifest.json'
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$whitelist = @('index.html', 'manifest.webmanifest', 'css', 'js', 'icons', 'apps', 'vendor', 'tools\server.ps1')
$projRoot = (Resolve-Path $proj).Path.TrimEnd('\') + '\'
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
$fileCount = 0

try {
  foreach ($item in $whitelist) {
    $src = Join-Path $proj $item
    if (-not (Test-Path $src)) { continue }
    if ((Get-Item $src).PSIsContainer) {
      Get-ChildItem $src -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($projRoot.Length).Replace('\', '/')
        $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
        $bytes = [IO.File]::ReadAllBytes($_.FullName)
        # If -Version was overridden for testing, patch VERSION inside bundled js/app.js only (leaving workspace untouched)
        if ($rel -eq 'js/app.js') {
          $txt = [Text.Encoding]::UTF8.GetString($bytes)
          $txt = [Regex]::Replace($txt, "const\s+VERSION\s*=\s*'[^']+'", "const VERSION = '$Version'", 1)
          $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($txt)
        }
        $s = $entry.Open()
        $s.Write($bytes, 0, $bytes.Length)
        $s.Dispose()
        $fileCount++
      }
    } else {
      $rel = (Resolve-Path $src).Path.Substring($projRoot.Length).Replace('\', '/')
      $entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
      $bytes = [IO.File]::ReadAllBytes($src)
      $s = $entry.Open()
      $s.Write($bytes, 0, $bytes.Length)
      $s.Dispose()
      $fileCount++
    }
  }
} finally {
  $zip.Dispose()
}

$zipInfo = Get-Item $zipPath
$hash = (Get-FileHash -Algorithm SHA256 $zipPath).Hash.ToLowerInvariant()

# Pull bullet-point release notes from js/changelog.json if available
$clPath = Join-Path $proj 'js\changelog.json'
if (Test-Path $clPath) {
  try {
    $parsed = ConvertFrom-Json ([IO.File]::ReadAllText($clPath, [Text.Encoding]::UTF8))
    $clList = if ($parsed -is [Array]) { $parsed } else { @($parsed) }
    $match = $clList | Where-Object { [string]$_.version -eq $Version } | Select-Object -First 1
    if (-not $match -and $clList.Count -gt 0) { $match = $clList[0] }
    if ($match -and $match.changes) {
      $lines = @($match.changes) | ForEach-Object { "- $([string]$_)" }
      if ($lines.Count -gt 0) { $Notes = $lines -join "`n" }
    }
  } catch {}
}

$manifest = [ordered]@{
  version          = $Version
  minNativeVersion = $MinNativeVersion
  minServerVersion = $MinServerVersion
  releasedAt       = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  notes            = $Notes
  bundleFile       = 'efb-web-bundle.zip'
  bundleSize       = [long]$zipInfo.Length
  bundleSha256     = $hash
}

$json = $manifest | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($manifestPath, $json, (New-Object Text.UTF8Encoding($false)))

Write-Host "Built OTA bundle ($fileCount files):"
Write-Host "  Version : $Version"
Write-Host "  Zip     : $zipPath ($([math]::Round($zipInfo.Length / 1KB, 1)) KB)"
Write-Host "  SHA-256 : $hash"
Write-Host "  Manifest: $manifestPath"
