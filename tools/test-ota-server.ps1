# Local mock OTA release server for testing PC & Tablet updates without GitHub
# Usage: powershell -ExecutionPolicy Bypass -File tools\test-ota-server.ps1 [-Port 8099] [-Dir dist]
param(
  [int]$Port = 8099,
  [string]$Dir = ''
)

$ErrorActionPreference = 'Stop'
$proj = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Dir)) {
  $Dir = Join-Path $proj 'dist'
} elseif (-not [IO.Path]::IsPathRooted($Dir)) {
  $Dir = Join-Path $proj $Dir
}

if (-not (Test-Path (Join-Path $Dir 'ota-manifest.json'))) {
  throw "No ota-manifest.json found in $Dir. Run tools\make-ota-bundle.ps1 first."
}

$listener = New-Object System.Net.Sockets.TcpListener([Net.IPAddress]::IPv6Any, $Port)
$listener.Server.DualMode = $true
$listener.Start()
Write-Host "Local OTA Test Server listening on http://localhost:$Port/ (serving $Dir)"
Write-Host "Press Ctrl+C to stop."

try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 5000
      $client.SendTimeout = 10000
      $stream = $client.GetStream()
      $buf = New-Object byte[] 8192
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -le 0) { continue }
      $req = [Text.Encoding]::ASCII.GetString($buf, 0, $n)
      $first = ($req -split "`r`n")[0]
      $parts = $first -split ' '
      if ($parts.Length -lt 2) { continue }
      $rawUrl = $parts[1]
      $pathPart = ($rawUrl -split '\?')[0].TrimStart('/')
      if ([string]::IsNullOrEmpty($pathPart)) { $pathPart = 'ota-manifest.json' }
      $pathPart = [Uri]::UnescapeDataString($pathPart)

      $rootFull = (Resolve-Path $Dir).Path.TrimEnd('\') + '\'
      $target = [IO.Path]::GetFullPath((Join-Path $Dir $pathPart))
      if ($target.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path $target -PathType Leaf)) {
        $bytes = [IO.File]::ReadAllBytes($target)
        $ext = [IO.Path]::GetExtension($target).ToLowerInvariant()
        $mime = switch ($ext) {
          '.json' { 'application/json; charset=utf-8' }
          '.zip'  { 'application/zip' }
          default { 'application/octet-stream' }
        }
        $hdr = "HTTP/1.1 200 OK`r`nContent-Type: $mime`r`nContent-Length: $($bytes.Length)`r`nAccess-Control-Allow-Origin: *`r`nCache-Control: no-cache`r`nConnection: close`r`n`r`n"
        $hb = [Text.Encoding]::ASCII.GetBytes($hdr)
        $stream.Write($hb, 0, $hb.Length)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
      } else {
        $body = [Text.Encoding]::UTF8.GetBytes("404 Not Found")
        $hdr = "HTTP/1.1 404 Not Found`r`nContent-Type: text/plain`r`nContent-Length: $($body.Length)`r`nAccess-Control-Allow-Origin: *`r`nConnection: close`r`n`r`n"
        $hb = [Text.Encoding]::ASCII.GetBytes($hdr)
        $stream.Write($hb, 0, $hb.Length)
        $stream.Write($body, 0, $body.Length)
        $stream.Flush()
      }
    } catch {
      # ignore per-connection errors
    } finally {
      $client.Close()
    }
  }
} finally {
  $listener.Stop()
}
