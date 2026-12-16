const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const root = path.join(__dirname, '..')
process.chdir(root)

execFileSync(process.execPath, ['src/build.js'], { stdio: 'inherit' })

const uxpDir = path.join(root, 'uxp')
const manifest = JSON.parse(fs.readFileSync(path.join(uxpDir, 'manifest.json'), 'utf8'))
const distDir = path.join(root, 'dist')
fs.mkdirSync(distDir, { recursive: true })

// 1. Pack CCX
const ccxZip = path.join(distDir, `PSComfy-Studio-${manifest.version}.zip`)
const ccxPath = path.join(distDir, `PSComfy-Studio-${manifest.version}.ccx`)
for (const p of [ccxZip, ccxPath]) {
  if (fs.existsSync(p)) fs.unlinkSync(p)
}
execFileSync('pwsh', [
  '-NoProfile',
  '-Command',
  `Compress-Archive -Path '${uxpDir}\\*' -DestinationPath '${ccxZip}' -Force`
], { stdio: 'inherit' })
fs.renameSync(ccxZip, ccxPath)

// 2. Pack Windows standalone setup ZIP
const stage = path.join(distDir, '_stage')
if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true })
fs.mkdirSync(stage, { recursive: true })

fs.cpSync(uxpDir, path.join(stage, 'uxp'), { recursive: true })
fs.cpSync(path.join(root, 'examples'), path.join(stage, 'examples'), { recursive: true })
fs.copyFileSync(path.join(root, 'scripts', 'dist-install.ps1'), path.join(stage, 'install.ps1'))
fs.copyFileSync(path.join(root, 'scripts', 'dist-uninstall.ps1'), path.join(stage, 'uninstall.ps1'))
fs.copyFileSync(path.join(root, 'src', 'assets', 'PSComfy-Studio.ico'), path.join(stage, 'PSComfy-Studio.ico'))

const installBat = [
  '@echo off',
  'chcp 65001 >nul',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"',
  'if errorlevel 1 (',
  '  echo.',
  '  echo [ERROR] Installation failed.',
  ')',
  'echo.',
  'pause'
].join('\r\n') + '\r\n'

const uninstallBat = [
  '@echo off',
  'chcp 65001 >nul',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1"',
  'echo.',
  'pause'
].join('\r\n') + '\r\n'

const readmeTxt = [
  `PSComfy Studio v${manifest.version} - 安装与使用说明`,
  '==================================================',
  '',
  '【安装方法（Windows 免 Creative Cloud）】',
  '1. 先将本压缩包完整解压到一个文件夹中（不要在压缩包内直接双击）。',
  '2. 双击运行「安装 PSComfy Studio.bat」。',
  '3. 重启 Photoshop（建议 2024 / v24.2 及以上版本）。',
  '4. 在顶部菜单「增效工具」或右侧「插件」面板中打开 PSComfy Studio。',
  '',
  '【首次使用】',
  '- 若使用本机 ComfyUI：点击面板上的「选择目录」，选中你的 ComfyUI 根目录，',
  '  插件会自动识别 Python 启动环境并扫描导入 user/default/workflows 下的工作流。',
  '- 若使用局域网或云端 ComfyUI：在「设置」页填写服务地址后点「保存并测试连接」。',
  '',
  '【卸载方法】',
  '- 双击运行「卸载 PSComfy Studio.bat」，不会影响其他已安装的 UXP 插件。'
].join('\r\n') + '\r\n'

fs.writeFileSync(path.join(stage, '安装 PSComfy Studio.bat'), installBat, 'utf8')
fs.writeFileSync(path.join(stage, '卸载 PSComfy Studio.bat'), uninstallBat, 'utf8')
fs.writeFileSync(path.join(stage, '使用说明.txt'), readmeTxt, 'utf8')

const setupZip = path.join(distDir, `PSComfy-Studio-${manifest.version}-win-setup.zip`)
if (fs.existsSync(setupZip)) fs.unlinkSync(setupZip)
execFileSync('pwsh', [
  '-NoProfile',
  '-Command',
  `Compress-Archive -Path '${stage}\\*' -DestinationPath '${setupZip}' -Force`
], { stdio: 'inherit' })
fs.rmSync(stage, { recursive: true, force: true })

console.log('Packed CCX:', ccxPath)
console.log('Packed WIN SETUP:', setupZip)
