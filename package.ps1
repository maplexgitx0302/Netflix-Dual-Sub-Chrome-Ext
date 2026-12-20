# Build the ZIP for Chrome Web Store upload.
# Only runtime files are included; manifest.json must sit at the ZIP root.
# Usage: powershell -ExecutionPolicy Bypass -File package.ps1
# NOTE: keep this script ASCII-only - Windows PowerShell 5.1 misreads
# BOM-less UTF-8 scripts and non-ASCII comments corrupt neighboring lines.
#
# Compress-Archive is NOT used: in Windows PowerShell 5.1 it writes entry
# names with backslashes (content\content.js), which violates the ZIP spec
# and can break the upload or the extension on non-Windows systems.
# Entries are written one by one with forward slashes instead.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = $PSScriptRoot
# -Encoding UTF8: manifest.json is BOM-less UTF-8, which PS 5.1 misdetects by default
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$zipName = "dual-subtitles-for-netflix-v$($manifest.version).zip"
$zipPath = Join-Path $root $zipName

$include = @(
  'manifest.json',
  'background',
  'content',
  'shared',
  'popup',
  'icons'
)

if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

$rootFull = (Resolve-Path $root).Path.TrimEnd('\', '/')
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($item in $include) {
    $full = Join-Path $rootFull $item
    if (Test-Path $full -PathType Container) {
      $files = Get-ChildItem $full -Recurse -File
    } else {
      $files = @(Get-Item $full)
    }
    foreach ($file in $files) {
      $entryName = $file.FullName.Substring($rootFull.Length + 1) -replace '\\', '/'
      [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip, $file.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal)
    }
  }
} finally {
  $zip.Dispose()
}

Write-Host "Created $zipName"
