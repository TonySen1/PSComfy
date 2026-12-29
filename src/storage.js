const { storage } = require('uxp')
const { BUILTIN_PRESETS } = require('./presets')
const { analyzeWorkflow } = require('./workflow')

function preferences(raw = {}) {
  return {
    colorMode: raw.colorMode === 'srgb' ? 'srgb' : 'native',
    crop: raw.crop !== false,
    context: Number.isFinite(raw.context) ? Math.max(0, Math.min(4, raw.context)) : 0.5,
    feather: Number.isInteger(raw.feather) ? Math.max(0, Math.min(128, raw.feather)) : 0,
    modelOverrides: raw.modelOverrides && typeof raw.modelOverrides === 'object' ? raw.modelOverrides : {}
  }
}

const DEFAULT_CONFIG = {
  ...preferences(),
  serverUrl: 'http://127.0.0.1:8188',
  comfyDirPath: '',
  comfyCwd: '',
  comfyDirToken: '',
  launchMode: 'none',
  launchSummary: '',
  launchPath: '',
  activeWorkflowId: 'builtin-inpaint',
  workflows: []
}

function hydrateBuiltin() {
  return BUILTIN_PRESETS.map(p => ({
    id: p.id,
    name: p.name,
    builtin: true,
    source: 'builtin',
    graph: p.graph,
    mapping: analyzeWorkflow(p.graph).mapping
  }))
}

async function loadConfig() {
  const builtins = hydrateBuiltin()
  try {
    const folder = await storage.localFileSystem.getDataFolder()
    const file = await folder.getEntry('config.json')
    const raw = JSON.parse(await file.read())
    const saved = Array.isArray(raw.workflows) ? raw.workflows.filter(w => w && !w.builtin && w.graph) : []
    const all = [...saved, ...builtins]
    const activeId = all.some(w => w.id === raw.activeWorkflowId) ? raw.activeWorkflowId : all[0].id
    return {
      ...preferences(raw),
      serverUrl: raw.serverUrl || DEFAULT_CONFIG.serverUrl,
      comfyDirPath: typeof raw.comfyDirPath === 'string' ? raw.comfyDirPath : '',
      comfyCwd: typeof raw.comfyCwd === 'string' ? raw.comfyCwd : '',
      comfyDirToken: typeof raw.comfyDirToken === 'string' ? raw.comfyDirToken : '',
      launchMode: typeof raw.launchMode === 'string' ? raw.launchMode : 'none',
      launchSummary: typeof raw.launchSummary === 'string' ? raw.launchSummary : '',
      launchPath: typeof raw.launchPath === 'string' ? raw.launchPath : '',
      activeWorkflowId: activeId,
      workflows: all
    }
  } catch {
    return {
      ...DEFAULT_CONFIG,
      workflows: builtins
    }
  }
}

async function saveConfig(cfg) {
  const folder = await storage.localFileSystem.getDataFolder()
  const file = await folder.createFile('config.json', { overwrite: true })
  const payload = {
    ...preferences(cfg),
    serverUrl: cfg.serverUrl,
    comfyDirPath: cfg.comfyDirPath || '',
    comfyCwd: cfg.comfyCwd || '',
    comfyDirToken: cfg.comfyDirToken || '',
    launchMode: cfg.launchMode || 'none',
    launchSummary: cfg.launchSummary || '',
    launchPath: cfg.launchPath || '',
    activeWorkflowId: cfg.activeWorkflowId,
    workflows: (cfg.workflows || []).filter(w => !w.builtin)
  }
  await file.write(JSON.stringify(payload, null, 2))
}

async function pickWorkflowFile() {
  const file = await storage.localFileSystem.getFileForOpening({ types: ['json'] })
  if (!file) return null
  const text = await file.read()
  return { name: file.name.replace(/\.json$/i, ''), text }
}

async function pickLaunchFile() {
  const file = await storage.localFileSystem.getFileForOpening({
    types: ['bat', 'cmd', 'vbs', 'exe', 'lnk', 'command', 'sh']
  })
  if (!file) return ''
  return file.nativePath || ''
}

async function pickComfyFolder() {
  const folder = await storage.localFileSystem.getFolder()
  if (!folder) return null
  let token = ''
  try {
    token = (await storage.localFileSystem.createPersistentToken(folder)) || ''
  } catch {}
  return { folder, token }
}

async function restoreComfyFolder(token) {
  if (!token) return null
  try {
    return await storage.localFileSystem.getEntryForPersistentToken(token)
  } catch {
    return null
  }
}

module.exports = {
  preferences,
  loadConfig,
  saveConfig,
  pickWorkflowFile,
  pickLaunchFile,
  pickComfyFolder,
  restoreComfyFolder
}
