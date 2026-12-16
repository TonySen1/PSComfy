$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$uxpDir = Join-Path $root 'uxp'
$manifest = Get-Content (Join-Path $uxpDir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.id -ne 'net.sen.pscomfy.open' -or !$manifest.version -or !$manifest.host.minVersion) {
    throw 'Invalid UXP manifest'
}

$folder = "$($manifest.id)_$($manifest.version)"
$uxpRoot = Join-Path $env:APPDATA 'Adobe\UXP'
$dest = Join-Path $uxpRoot "Plugins\External\$folder"
if (Test-Path -LiteralPath $dest) {
    $old = Get-Content (Join-Path $dest 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($old.id -ne $manifest.id) { throw 'Destination belongs to another plugin' }
}
New-Item -Path $dest -ItemType Directory -Force | Out-Null
Copy-Item -Path "$uxpDir\*" -Destination $dest -Recurse -Force

$infoDir = Join-Path $uxpRoot 'PluginsInfo\v1'
New-Item -Path $infoDir -ItemType Directory -Force | Out-Null
$psJson = Join-Path $infoDir 'PS.json'
$list = @()
if (Test-Path -LiteralPath $psJson) {
    $raw = Get-Content -LiteralPath $psJson -Raw -Encoding UTF8
    if ($raw.Trim()) {
        $parsed = $raw | ConvertFrom-Json
        if ($parsed.plugins) {
            $list = @($parsed.plugins | Where-Object { $_.pluginId -ne $manifest.id })
        }
    }
}
$list += [PSCustomObject]@{
    hostMinVersion = $manifest.host.minVersion
    name = $manifest.name
    path = "`$localPlugins\External\$folder"
    pluginId = $manifest.id
    status = 'enabled'
    type = 'uxp'
    versionString = $manifest.version
}
$json = (@{ plugins = @($list) } | ConvertTo-Json -Depth 5)
[System.IO.File]::WriteAllText($psJson, $json, [System.Text.UTF8Encoding]::new($false))

Write-Output $dest
Write-Output $psJson
