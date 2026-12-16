const { storage } = require('uxp')
const { parseWorkflowJson, analyzeWorkflow } = require('./workflow')

async function getEntryAt(folder, parts) {
  let cur = folder
  for (const p of parts) {
    if (!cur || !cur.isFolder) return null
    try {
      cur = await cur.getEntry(p)
    } catch {
      return null
    }
  }
  return cur
}

async function findFirstFile(baseFolder, candidates) {
  for (const rel of candidates) {
    const entry = await getEntryAt(baseFolder, rel.split('/'))
    if (entry && entry.isFile) return entry
  }
  return null
}

async function scanWorkflowsInFolder(comfyRoot) {
  const wfDir = await getEntryAt(comfyRoot, ['user', 'default', 'workflows'])
  if (!wfDir || !wfDir.isFolder) return { workflows: [], skipped: [] }

  const workflows = []
  const skipped = []

  async function collectDir(dir, prefix = '', depth = 0) {
    let entries = []
    try { entries = await dir.getEntries() } catch { return }
    for (const ent of entries) {
      if (ent.isFile && /\.json$/i.test(ent.name)) {
        try {
          const text = await ent.read()
          const graph = parseWorkflowJson(text)
          const analyzed = analyzeWorkflow(graph)
          const rawName = ent.name.replace(/\.json$/i, '')
          const fullName = prefix ? `${prefix}/${rawName}` : rawName
          workflows.push({
            id: 'comfy-' + encodeURIComponent(fullName),
            name: `${fullName} (ComfyUI)`,
            source: 'comfyui',
            builtin: false,
            graph,
            mapping: analyzed.mapping
          })
        } catch (e) {
          skipped.push({ name: ent.name, reason: e.message || String(e) })
        }
      } else if (ent.isFolder && depth < 1) {
        await collectDir(ent, prefix ? `${prefix}/${ent.name}` : ent.name, depth + 1)
      }
    }
  }

  await collectDir(wfDir)
  return { workflows, skipped }
}

async function inspectComfyFolder(folder) {
  const mainPyDirect = await getEntryAt(folder, ['main.py'])
  const mainPySub = mainPyDirect ? null : await getEntryAt(folder, ['ComfyUI', 'main.py'])
  const comfyRoot = mainPyDirect ? folder : (mainPySub ? await getEntryAt(folder, ['ComfyUI']) : null)

  let pythonEntry = await findFirstFile(folder, [
    'python/python.exe',
    'python_embeded/python.exe',
    'venv/Scripts/python.exe',
    '.venv/Scripts/python.exe',
    'ComfyUI/venv/Scripts/python.exe',
    'ComfyUI/.venv/Scripts/python.exe',
    'python/bin/python3',
    'venv/bin/python3'
  ])

  let fallbackScript = null
  if (!pythonEntry || !comfyRoot) {
    fallbackScript = await findFirstFile(folder, [
      'run_nvidia_gpu.bat',
      'run_cpu.bat',
      'start.bat',
      '绘世启动器.exe'
    ])
  }

  let launchMode = 'none'
  let launchSummary = '未检测到 ComfyUI/main.py 或启动脚本'
  if (pythonEntry && comfyRoot) {
    launchMode = 'managed'
    launchSummary = `已自动识别 ${pythonEntry.name} + ComfyUI/main.py（后台静默托管）`
  } else if (comfyRoot) {
    launchMode = 'managed'
    launchSummary = '已识别 ComfyUI/main.py（启动时自动探测同级/上级 Python 并后台托管）'
  } else if (fallbackScript) {
    launchMode = 'script'
    launchSummary = `已识别启动文件 ${fallbackScript.name}`
  }

  const scanned = comfyRoot ? await scanWorkflowsInFolder(comfyRoot) : { workflows: [], skipped: [] }

  return {
    rootPath: folder.nativePath || folder.name,
    comfyCwd: comfyRoot ? comfyRoot.nativePath : '',
    pythonPath: pythonEntry ? pythonEntry.nativePath : '',
    fallbackScriptPath: fallbackScript ? fallbackScript.nativePath : '',
    launchMode,
    launchSummary,
    workflows: scanned.workflows,
    skipped: scanned.skipped
  }
}

function parsePort(serverUrl) {
  const m = String(serverUrl || '').match(/:(\d{1,5})(?:\/|$)/)
  return m ? Number(m[1]) : 8188
}

function escVbs(s) {
  return String(s || '').replace(/"/g, '""')
}

function buildLauncherVbs(pythonPath, comfyCwd, managerPath, cfgPath) {
  return [
    'Option Explicit',
    'Dim fso, sh, q, cwd, parentDir, py, cands, p',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    'q = Chr(34)',
    `cwd = "${escVbs(comfyCwd)}"`,
    'parentDir = fso.GetParentFolderName(cwd)',
    `py = "${escVbs(pythonPath)}"`,
    'If py = "" Or Not fso.FileExists(py) Then',
    '  py = ""',
    '  cands = Array( _',
    '    parentDir & "\\python\\python.exe", _',
    '    parentDir & "\\python_embeded\\python.exe", _',
    '    cwd & "\\python\\python.exe", _',
    '    cwd & "\\python_embeded\\python.exe", _',
    '    cwd & "\\venv\\Scripts\\python.exe", _',
    '    cwd & "\\.venv\\Scripts\\python.exe", _',
    '    parentDir & "\\venv\\Scripts\\python.exe", _',
    '    parentDir & "\\.venv\\Scripts\\python.exe" _',
    '  )',
    '  For Each p In cands',
    '    If fso.FileExists(p) Then',
    '      py = p',
    '      Exit For',
    '    End If',
    '  Next',
    'End If',
    'If py = "" Then',
    '  MsgBox "ComfyUI python.exe not found. Please select the ComfyUI root folder in PSComfy Studio settings.", 48, "PSComfy Studio"',
    '  WScript.Quit 1',
    'End If',
    `sh.Run q & py & q & " -I -B " & q & "${escVbs(managerPath)}" & q & " " & q & "${escVbs(cfgPath)}" & q, 0, False`
  ].join('\r\n')
}

async function prepareManagedLauncher(pythonPath, comfyCwd, serverUrl) {
  const dataFolder = await storage.localFileSystem.getDataFolder()
  const pluginFolder = await storage.localFileSystem.getPluginFolder()
  const managerEntry = await pluginFolder.getEntry('manager.py')

  const cfgFile = await dataFolder.createFile('launch-config.json', { overwrite: true })
  await cfgFile.write(JSON.stringify({
    python: pythonPath || '',
    cwd: comfyCwd,
    port: parsePort(serverUrl)
  }, null, 2))

  const vbsFile = await dataFolder.createFile('start-comfy.vbs', { overwrite: true })
  await vbsFile.write(buildLauncherVbs(pythonPath, comfyCwd, managerEntry.nativePath, cfgFile.nativePath))
  return vbsFile.nativePath
}

module.exports = { inspectComfyFolder, prepareManagedLauncher, buildLauncherVbs }
