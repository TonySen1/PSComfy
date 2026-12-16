const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const root = path.join(__dirname, '..')
const uxpDir = path.join(root, 'uxp')
const manifest = JSON.parse(fs.readFileSync(path.join(uxpDir, 'manifest.json'), 'utf8'))
const distDir = path.join(root, 'dist')
fs.mkdirSync(distDir, { recursive: true })

const zipPath = path.join(distDir, `PSComfy-Studio-${manifest.version}.zip`)
const ccxPath = path.join(distDir, `PSComfy-Studio-${manifest.version}.ccx`)
for (const p of [zipPath, ccxPath]) {
  if (fs.existsSync(p)) fs.unlinkSync(p)
}

execFileSync('pwsh', [
  '-NoProfile',
  '-Command',
  `Compress-Archive -Path '${uxpDir}\\*' -DestinationPath '${zipPath}' -Force`
], { stdio: 'inherit' })
fs.renameSync(zipPath, ccxPath)
console.log('Packed CCX:', ccxPath)
