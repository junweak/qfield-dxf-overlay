# Builds dist/dxf-overlay-v<version>.zip with main.qml at the archive root,
# which is what QField's plugin manager expects.
param(
    [string]$Version = "1.0.1"
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$stage = Join-Path $root ".build"
$dist = Join-Path $root "dist"

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage | Out-Null

Copy-Item (Join-Path $root "main.qml") $stage
Copy-Item (Join-Path $root "metadata.txt") $stage
Copy-Item (Join-Path $root "icon.svg") $stage
Copy-Item (Join-Path $root "qml") (Join-Path $stage "qml") -Recurse
Copy-Item (Join-Path $root "js") (Join-Path $stage "js") -Recurse

if (-not (Test-Path $dist)) { New-Item -ItemType Directory -Path $dist | Out-Null }

$zip = Join-Path $dist "dxf-overlay-v$Version.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -CompressionLevel Optimal
Remove-Item $stage -Recurse -Force

$size = [math]::Round((Get-Item $zip).Length / 1KB, 1)
Write-Host "Built $zip ($size KB)"
