$ErrorActionPreference = 'Stop'

$uxpDir = Join-Path $PSScriptRoot 'uxp'
$manifestPath = Join-Path $uxpDir 'manifest.json'
if (!(Test-Path -LiteralPath $manifestPath)) {
    throw "Missing uxp\manifest.json in $PSScriptRoot"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$manifest = [System.IO.File]::ReadAllText($manifestPath, $utf8NoBom) | ConvertFrom-Json
if ($manifest.id -ne 'net.sen.pscomfy.open' -or !$manifest.version -or !$manifest.host.minVersion) {
    throw 'Invalid UXP manifest'
}

$psRunning = Get-Process -Name 'Photoshop' -ErrorAction SilentlyContinue
if ($psRunning) {
    Write-Host '[Notice] Photoshop is currently running. Please restart Photoshop after installation completes.' -ForegroundColor Yellow
}

$folder = "$($manifest.id)_$($manifest.version)"
$uxpRoot = Join-Path $env:APPDATA 'Adobe\UXP'
$dest = Join-Path $uxpRoot "Plugins\External\$folder"

if (Test-Path -LiteralPath $dest) {
    $oldManifestPath = Join-Path $dest 'manifest.json'
    if (Test-Path -LiteralPath $oldManifestPath) {
        $old = [System.IO.File]::ReadAllText($oldManifestPath, $utf8NoBom) | ConvertFrom-Json
        if ($old.id -ne $manifest.id) {
            throw "Destination belongs to another plugin: $($old.id)"
        }
    }
}

New-Item -Path $dest -ItemType Directory -Force | Out-Null
Copy-Item -Path (Join-Path $uxpDir '*') -Destination $dest -Recurse -Force

$infoDir = Join-Path $uxpRoot 'PluginsInfo\v1'
New-Item -Path $infoDir -ItemType Directory -Force | Out-Null
$psJson = Join-Path $infoDir 'PS.json'

$list = New-Object System.Collections.ArrayList
if (Test-Path -LiteralPath $psJson) {
    $raw = [System.IO.File]::ReadAllText($psJson, $utf8NoBom)
    if ($raw.Trim()) {
        $parsed = $raw | ConvertFrom-Json
        if ($parsed.plugins) {
            foreach ($item in $parsed.plugins) {
                if ($item.pluginId -ne $manifest.id) {
                    [void]$list.Add($item)
                }
            }
        }
    }
}

$entry = New-Object PSObject -Property @{
    hostMinVersion = $manifest.host.minVersion
    name = $manifest.name
    path = "`$localPlugins\External\$folder"
    pluginId = $manifest.id
    status = 'enabled'
    type = 'uxp'
    versionString = $manifest.version
}
[void]$list.Add($entry)

$payload = New-Object PSObject -Property @{
    plugins = @($list.ToArray())
}
$json = $payload | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($psJson, $json, $utf8NoBom)

# Self-verify installation
foreach ($reqFile in @('manifest.json', 'index.html', 'main.js', 'manager.py')) {
    $p = Join-Path $dest $reqFile
    if (!(Test-Path -LiteralPath $p)) {
        throw "Verification failed: missing $p"
    }
}
$verify = ([System.IO.File]::ReadAllText($psJson, $utf8NoBom) | ConvertFrom-Json)
$found = $false
foreach ($p in $verify.plugins) {
    if ($p.pluginId -eq $manifest.id) { $found = $true }
}
if (!$found) {
    throw 'Verification failed: plugin entry missing from PS.json'
}

Write-Host "[OK] Installed $($manifest.name) $($manifest.version)" -ForegroundColor Green
Write-Host "Plugin folder: $dest"
Write-Host "Registry file: $psJson"
