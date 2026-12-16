$ErrorActionPreference = 'Stop'

$pluginId = 'net.sen.pscomfy.open'
$uxpRoot = Join-Path $env:APPDATA 'Adobe\UXP'
$extDir = Join-Path $uxpRoot 'Plugins\External'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (Test-Path -LiteralPath $extDir) {
    Get-ChildItem -LiteralPath $extDir -Directory | Where-Object { $_.Name -like "${pluginId}_*" } | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force
        Write-Host "Removed folder: $($_.FullName)"
    }
}

$psJson = Join-Path $uxpRoot 'PluginsInfo\v1\PS.json'
if (Test-Path -LiteralPath $psJson) {
    $raw = [System.IO.File]::ReadAllText($psJson, $utf8NoBom)
    if ($raw.Trim()) {
        $parsed = $raw | ConvertFrom-Json
        $list = New-Object System.Collections.ArrayList
        if ($parsed.plugins) {
            foreach ($item in $parsed.plugins) {
                if ($item.pluginId -ne $pluginId) {
                    [void]$list.Add($item)
                }
            }
        }
        $payload = New-Object PSObject -Property @{
            plugins = @($list.ToArray())
        }
        [System.IO.File]::WriteAllText($psJson, ($payload | ConvertTo-Json -Depth 5), $utf8NoBom)
        Write-Host "Updated registry: $psJson"
    }
}

Write-Host '[OK] PSComfy Studio uninstalled.' -ForegroundColor Green
