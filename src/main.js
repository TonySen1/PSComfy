const { app } = require('photoshop')
const { entrypoints, host, shell, storage } = require('uxp')
const { BUILTIN_PRESETS } = require('./presets')
const { loadConfig, saveConfig, pickWorkflowFile, pickLaunchFile, pickComfyFolder, restoreComfyFolder } = require('./storage')
const { parseWorkflowJson, analyzeWorkflow, validateWorkflow, buildPromptGraph } = require('./workflow')
const { inspectComfyFolder, prepareManagedLauncher } = require('./comfyDir')
const { normalizeUrl, ping, connectWithLaunch, fetchRemoteWorkflows, generate } = require('./network')
const { capture, receive } = require('./host')
const { version: APP_VERSION } = require('../uxp/manifest.json')

const $ = id => document.getElementById(id)
const REPO_URL = 'https://github.com/TonySen1/PSComfy'
const MODE_HINTS = {
  inpaint: '局部重绘：请在画布上建立选区，留空或填写提示词后生成。',
  outpaint: '扩图：请隐藏背景层并保留透明棋盘格，可留空自动延伸。',
  canvas: '图生图：将发送当前可见画布到 ComfyUI 处理。',
  txt2img: '文生图：不发送原图像素，按当前画布尺寸生成回填。'
}

function hide(id, val) { $(id).classList.toggle('hide', !!val) }
function setDisabled(el, flag) {
  if (!el) return
  el.classList.toggle('disabled', !!flag)
  if (flag) el.setAttribute('disabled', '')
  else el.removeAttribute('disabled')
}
function cfgStatus(msg) {
  const el = $('cfg-info')
  if (el) el.textContent = String(msg).slice(0, 600)
}
function report(msg, isErr = false) {
  $('state').textContent = String(msg).slice(0, 600)
  $('state').classList.toggle('error', isErr)
}
function progress(msg, pct = null) {
  report(msg)
  if (!$('view-cfg').classList.contains('hide')) cfgStatus(msg)
  const bar = $('progress')
  if (pct === null) bar.setAttribute('indeterminate', '')
  else { bar.removeAttribute('indeterminate'); bar.setAttribute('value', String(pct)); bar.value = pct }
}

async function diagnostic(message) {
  try {
    const folder = await storage.localFileSystem.getDataFolder()
    const file = await folder.createFile('status.txt', { overwrite: true })
    await file.write(new Date().toISOString() + ' ' + message)
  } catch {}
}

function setDropdownOptions(selectId, items, currentValue, noneLabel = '（未使用）') {
  const sel = $(selectId)
  sel.innerHTML = ''
  const all = noneLabel ? [{ value: '', label: noneLabel }, ...items] : items
  const target = currentValue || ''
  let matched = ''
  all.forEach((it, i) => {
    const opt = document.createElement('option')
    opt.value = it.value
    opt.textContent = it.label
    if (it.value === target || (i === 0 && !matched)) {
      opt.selected = true
      matched = it.value
    }
    sel.appendChild(opt)
  })
  sel.value = matched
}

function getDropdownValue(selectId) {
  return $(selectId)?.value || ''
}

function initialConfig() {
  const builtins = BUILTIN_PRESETS.map(p => ({
    id: p.id,
    name: p.name,
    builtin: true,
    source: 'builtin',
    graph: p.graph,
    mapping: analyzeWorkflow(p.graph).mapping
  }))
  return {
    serverUrl: 'http://127.0.0.1:8188',
    comfyDirPath: '',
    comfyCwd: '',
    comfyDirToken: '',
    launchMode: 'none',
    launchSummary: '',
    launchPath: '',
    activeWorkflowId: builtins[0].id,
    workflows: builtins
  }
}

function init() {
  let cfg = initialConfig()
  let objectInfo = null
  let serverStats = null
  let busy = false
  let stopped = false
  let pending = null

  const activeWf = () => cfg.workflows.find(w => w.id === cfg.activeWorkflowId) || cfg.workflows[0]

  function renderCfgSummary() {
    $('cfg-dir').value = cfg.comfyDirPath || ''
    $('cfg-url').value = cfg.serverUrl
    $('cfg-launch').value = cfg.launchPath || ''
    const wfCount = cfg.workflows.filter(w => w.source === 'comfyui').length
    const lines = []
    if (cfg.launchSummary) lines.push('启动识别：' + cfg.launchSummary)
    if (cfg.comfyDirPath) lines.push(`本地工作流：已识别 ${wfCount} 个`)
    $('cfg-detect-summary').textContent = lines.join('\n')
    hide('setup-banner', !!cfg.comfyDirPath || !!objectInfo)
  }

  function setTab(tab) {
    for (const [t, view] of [['gen', 'view-gen'], ['wf', 'view-wf'], ['cfg', 'view-cfg']]) {
      const btn = $('tab-' + t)
      if (t === tab) btn.setAttribute('selected', '')
      else btn.removeAttribute('selected')
      hide(view, t !== tab)
    }
    if (tab === 'wf') renderMappingEditor()
    if (tab === 'cfg') renderCfgSummary()
  }

  function updateOnlineUI(ok, err = '') {
    $('dot').className = ok ? 'on' : ''
    const shortHost = normalizeUrl(cfg.serverUrl).replace(/^https?:\/\//i, '')
    $('service').textContent = (ok ? '已连接 · ' : '未连接 · ') + shortHost
    $('connect').textContent = ok ? '刷新' : '连接'
    if (ok && serverStats) {
      const gpu = serverStats.devices?.[0]?.name || 'CPU/未知'
      const nodesCount = objectInfo ? Object.keys(objectInfo).length : 0
      cfgStatus(`已连接 ComfyUI ${serverStats.system.comfyui_version}\n设备：${gpu}\n已识别节点数：${nodesCount}`)
    } else if (err) {
      cfgStatus('连接失败：' + err)
    }
    hide('setup-banner', !!cfg.comfyDirPath || ok)
  }

  function renderHealth() {
    const wf = activeWf()
    if (!wf || !objectInfo) {
      hide('health', true)
      return
    }
    const res = validateWorkflow(wf.graph, objectInfo)
    if (res.ok) {
      hide('health', true)
      return
    }
    const lines = []
    if (res.missingNodes.length) {
      lines.push('缺少节点：' + res.missingNodes.map(x => x.classType).slice(0, 4).join(', '))
    }
    if (res.missingModels.length) {
      lines.push('缺少模型：' + res.missingModels.map(x => `${x.field}=${x.value}`).slice(0, 3).join('; '))
    }
    $('health').textContent = lines.join('\n')
    hide('health', false)
  }

  function renderWorkflowMeta() {
    const wf = activeWf()
    const mode = wf?.mapping?.mode || 'inpaint'
    $('hint').textContent = MODE_HINTS[mode] || ''
    hide('prompt-wrap', !wf?.mapping?.prompt?.nodeId)
    hide('neg-wrap', !wf?.mapping?.negative?.nodeId)
    renderHealth()
  }

  function renderWorkflowDropdown() {
    const items = cfg.workflows.map(w => ({ value: w.id, label: w.name }))
    setDropdownOptions('wf-select', items, cfg.activeWorkflowId, null)
    renderWorkflowMeta()
  }

  function renderMappingEditor() {
    const wf = activeWf()
    if (!wf) return
    $('wf-cur-name').textContent = wf.name + (wf.builtin ? '（内置只读，可复制后修改）' : '')
    const { candidates } = analyzeWorkflow(wf.graph)
    const m = wf.mapping || {}
    $('map-mode').value = m.mode || 'inpaint'
    const pack = (list, withField = true) => list.map(c => ({
      value: withField ? `${c.nodeId}|${c.field}` : c.nodeId,
      label: c.label
    }))
    const curVal = slot => (slot?.nodeId ? `${slot.nodeId}|${slot.field || ''}` : '')
    setDropdownOptions('map-image', pack(candidates.image), curVal(m.image))
    setDropdownOptions('map-mask', pack(candidates.mask), curVal(m.mask))
    setDropdownOptions('map-prompt', pack(candidates.prompt), curVal(m.prompt))
    setDropdownOptions('map-negative', pack(candidates.negative), curVal(m.negative))
    setDropdownOptions('map-seed', pack(candidates.seed), curVal(m.seed))
    setDropdownOptions('map-outpaint', candidates.outpaint.map(c => ({ value: c.nodeId, label: c.label })), m.outpaint?.nodeId || '')
    setDropdownOptions('map-output', candidates.output.map(c => ({ value: c.nodeId, label: c.label })), m.output?.nodeId || '')
    setDisabled($('wf-del'), !!wf.builtin)
    setDisabled($('map-save'), !!wf.builtin)
    $('wf-msg').textContent = ''
  }

  function lock(val) {
    busy = val
    for (const id of ['wf-select', 'quick-sync', 'quick-import', 'prompt', 'negative', 'seed', 'connect', 'generate', 'retry', 'cfg-save']) {
      setDisabled($(id), val || (pending && id === 'generate'))
    }
    hide('stop', !val || !!pending)
    hide('cfg-stop', !val || !!pending)
    hide('progress', !val)
    hide('retry', !pending || val)
  }

  const check = () => { if (stopped) throw Error('已停止接收。已提交到 ComfyUI 的任务可能仍在运行。') }

  async function launchLocal() {
    if (!cfg.launchPath) return
    if (/python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(cfg.launchPath.trim())) {
      if (cfg.comfyCwd) {
        cfg.launchPath = await prepareManagedLauncher(cfg.launchPath.trim(), cfg.comfyCwd, cfg.serverUrl)
        cfg.launchMode = 'managed'
        await saveConfig(cfg)
      } else {
        throw Error('请不要直接选择 python.exe，请点「选择目录」选择 ComfyUI 根目录，或选择 .bat/.vbs 启动脚本。')
      }
    }
    const errMsg = await shell.openPath(cfg.launchPath, '启动本机 ComfyUI，供 PSComfy Studio 生成图像。')
    if (errMsg) throw Error('未能启动 ComfyUI：' + errMsg)
  }

  async function refreshConnection(silent = true, allowLaunch = false) {
    $('dot').className = 'wait'
    if (!silent) progress('正在连接 ComfyUI…')
    const res = (allowLaunch && cfg.launchPath)
      ? await connectWithLaunch(cfg.serverUrl, launchLocal, progress, check)
      : await ping(cfg.serverUrl)
    if (res.ok) {
      serverStats = res.stats
      objectInfo = res.objectInfo
      updateOnlineUI(true)
      renderHealth()
      if (!silent) report('已连接 ComfyUI ' + res.stats.system.comfyui_version)
      const hasStaleComfy = cfg.workflows.some(w =>
        w.source === 'comfyui' && Object.values(w.graph || {}).some(n => ['SetNode', 'GetNode', '孤海注释'].includes(n?.class_type))
      )
      if (hasStaleComfy || !cfg.workflows.some(w => w.source === 'comfyui')) {
        if (cfg.comfyDirToken) {
          restoreComfyFolder(cfg.comfyDirToken).then(f => f && applyComfyFolder(f, cfg.comfyDirToken)).catch(() => {})
        } else {
          fetchRemoteWorkflows(cfg.serverUrl).then(async remote => {
            if (!remote.length) return
            const existingById = new Map(cfg.workflows.map(w => [w.id, w]))
            const discovered = []
            for (const item of remote) {
              try {
                const graph = parseWorkflowJson(item.text)
                const analyzed = analyzeWorkflow(graph)
                const id = 'comfy-' + encodeURIComponent(item.name)
                const prev = existingById.get(id)
                discovered.push({
                  id,
                  name: `${item.name} (ComfyUI)`,
                  source: 'comfyui',
                  builtin: false,
                  graph,
                  mapping: (prev && prev.customMapped) ? prev.mapping : analyzed.mapping,
                  customMapped: !!(prev && prev.customMapped)
                })
              } catch {}
            }
            if (!discovered.length) return
            const manual = cfg.workflows.filter(w => !w.builtin && w.source !== 'comfyui')
            const builtins = cfg.workflows.filter(w => w.builtin)
            cfg.workflows = [...discovered, ...manual, ...builtins]
            await saveConfig(cfg)
            renderWorkflowDropdown()
          }).catch(() => {})
        }
      }
    } else {
      objectInfo = null
      updateOnlineUI(false, res.error)
      renderHealth()
      if (!silent) report('连接失败：' + res.error, true)
    }
    return res.ok
  }

  async function applyComfyFolder(folder, token) {
    const info = await inspectComfyFolder(folder)
    cfg.comfyDirPath = info.rootPath
    cfg.comfyCwd = info.comfyCwd || ''
    if (token) cfg.comfyDirToken = token
    cfg.launchMode = info.launchMode
    cfg.launchSummary = info.launchSummary

    if (info.launchMode === 'managed') {
      cfg.launchPath = await prepareManagedLauncher(info.pythonPath, info.comfyCwd, cfg.serverUrl)
    } else if (info.launchMode === 'script') {
      cfg.launchPath = info.fallbackScriptPath
    }

    // Merge discovered ComfyUI workflows while keeping user's custom mappings by id
    const existingById = new Map(cfg.workflows.map(w => [w.id, w]))
    const discovered = info.workflows.map(w => {
      const prev = existingById.get(w.id)
      return prev && prev.customMapped ? { ...w, mapping: prev.mapping, customMapped: true } : w
    })
    const manual = cfg.workflows.filter(w => !w.builtin && w.source !== 'comfyui')
    const builtins = cfg.workflows.filter(w => w.builtin)
    cfg.workflows = [...discovered, ...manual, ...builtins]
    if (!cfg.workflows.some(w => w.id === cfg.activeWorkflowId) || cfg.activeWorkflowId.startsWith('builtin-')) {
      if (discovered.length) cfg.activeWorkflowId = discovered[0].id
    }

    await saveConfig(cfg)
    renderCfgSummary()
    renderWorkflowDropdown()
    if (!$('view-wf').classList.contains('hide')) renderMappingEditor()

    const msg = `${info.launchSummary}；已识别 ${discovered.length} 个 ComfyUI 工作流` + (info.skipped.length ? `（跳过 ${info.skipped.length} 个）` : '')
    cfgStatus(msg)
    report(msg)
    return info
  }

  async function syncWorkflowsFlow() {
    if (cfg.comfyDirToken) {
      const folder = await restoreComfyFolder(cfg.comfyDirToken)
      if (folder) {
        await applyComfyFolder(folder, cfg.comfyDirToken)
        return
      }
    }
    if (objectInfo || await refreshConnection(true, false)) {
      const remote = await fetchRemoteWorkflows(cfg.serverUrl)
      if (remote.length) {
        const existingById = new Map(cfg.workflows.map(w => [w.id, w]))
        const discovered = []
        for (const item of remote) {
          try {
            const graph = parseWorkflowJson(item.text)
            const analyzed = analyzeWorkflow(graph)
            const id = 'comfy-' + encodeURIComponent(item.name)
            const prev = existingById.get(id)
            discovered.push({
              id,
              name: `${item.name} (ComfyUI)`,
              source: 'comfyui',
              builtin: false,
              graph,
              mapping: (prev && prev.customMapped) ? prev.mapping : analyzed.mapping,
              customMapped: !!(prev && prev.customMapped)
            })
          } catch {}
        }
        if (discovered.length) {
          const manual = cfg.workflows.filter(w => !w.builtin && w.source !== 'comfyui')
          const builtins = cfg.workflows.filter(w => w.builtin)
          cfg.workflows = [...discovered, ...manual, ...builtins]
          if (cfg.activeWorkflowId.startsWith('builtin-')) cfg.activeWorkflowId = discovered[0].id
          await saveConfig(cfg)
          renderWorkflowDropdown()
          report(`已从 ComfyUI 服务同步 ${discovered.length} 个工作流`)
          return
        }
      }
    }
    const picked = await pickComfyFolder()
    if (picked) await applyComfyFolder(picked.folder, picked.token)
  }

  async function run(action) {
    if (busy) return
    stopped = false
    lock(true)
    try { await action() } catch (e) { report(e.message || e, true) } finally { lock(false) }
  }

  async function place() {
    progress('正在导入图层…', 100)
    hide('stop', true)
    const info = await receive(pending)
    const note = info.resized ? `（已从 ${info.srcW}×${info.srcH} 自动适配画布尺寸）` : ''
    report('已添加图层 · ' + pending.name + note)
    pending = null
  }

  async function importWorkflowFlow() {
    const picked = await pickWorkflowFile()
    if (!picked) return
    const graph = parseWorkflowJson(picked.text)
    const analyzed = analyzeWorkflow(graph)
    const wf = {
      id: 'custom-' + Date.now().toString(36),
      name: picked.name || '自定义工作流',
      source: 'manual',
      builtin: false,
      graph,
      mapping: analyzed.mapping
    }
    cfg.workflows.unshift(wf)
    cfg.activeWorkflowId = wf.id
    await saveConfig(cfg)
    renderWorkflowDropdown()
    renderMappingEditor()
    report(`已导入工作流「${wf.name}」(${analyzed.mode})`)
  }

  $('tab-gen').onclick = () => setTab('gen')
  $('tab-wf').onclick = () => setTab('wf')
  $('tab-cfg').onclick = () => setTab('cfg')

  $('wf-select').addEventListener('change', async evt => {
    const picked = getDropdownValue('wf-select', evt)
    if (picked && cfg.workflows.some(w => w.id === picked)) {
      cfg.activeWorkflowId = picked
      await saveConfig(cfg)
      renderWorkflowMeta()
    }
  })

  $('quick-setup-dir').onclick = () => run(async () => {
    const picked = await pickComfyFolder()
    if (!picked) return
    await applyComfyFolder(picked.folder, picked.token)
    await refreshConnection(false, true)
  })

  $('quick-sync').onclick = () => run(syncWorkflowsFlow)
  $('quick-import').onclick = () => run(importWorkflowFlow)
  $('wf-import').onclick = () => run(async () => {
    await importWorkflowFlow()
    setTab('wf')
    $('wf-msg').textContent = '导入成功，请核对下方节点映射。'
  })

  $('wf-dup').onclick = async () => {
    const wf = activeWf()
    if (!wf) return
    const copy = {
      id: 'custom-' + Date.now().toString(36),
      name: wf.name.replace(/（内置）$/, '') + ' 副本',
      source: 'manual',
      builtin: false,
      graph: JSON.parse(JSON.stringify(wf.graph)),
      mapping: JSON.parse(JSON.stringify(wf.mapping))
    }
    cfg.workflows.unshift(copy)
    cfg.activeWorkflowId = copy.id
    await saveConfig(cfg)
    renderWorkflowDropdown()
    renderMappingEditor()
    $('wf-msg').textContent = '已创建可编辑副本。'
  }

  $('wf-del').onclick = async () => {
    const wf = activeWf()
    if (!wf || wf.builtin) return
    cfg.workflows = cfg.workflows.filter(w => w.id !== wf.id)
    cfg.activeWorkflowId = cfg.workflows[0].id
    await saveConfig(cfg)
    renderWorkflowDropdown()
    renderMappingEditor()
  }

  $('map-auto').onclick = () => {
    const wf = activeWf()
    if (!wf) return
    wf.mapping = analyzeWorkflow(wf.graph).mapping
    renderMappingEditor()
    $('wf-msg').textContent = '已重新自动识别，点击「保存映射」生效。'
  }

  $('map-save').onclick = async () => {
    const wf = activeWf()
    if (!wf || wf.builtin) return
    const parsePair = val => {
      if (!val) return null
      const [nodeId, field] = val.split('|')
      return { nodeId, field: field || undefined }
    }
    const outpId = getDropdownValue('map-outpaint')
    const outId = getDropdownValue('map-output')
    wf.mapping = {
      mode: getDropdownValue('map-mode') || 'inpaint',
      image: parsePair(getDropdownValue('map-image')),
      mask: parsePair(getDropdownValue('map-mask')),
      prompt: parsePair(getDropdownValue('map-prompt')),
      negative: parsePair(getDropdownValue('map-negative')),
      seed: parsePair(getDropdownValue('map-seed')),
      outpaint: outpId ? { nodeId: outpId, fields: ['left', 'top', 'right', 'bottom'] } : null,
      output: outId ? { nodeId: outId } : null
    }
    wf.customMapped = true
    await saveConfig(cfg)
    renderWorkflowDropdown()
    $('wf-msg').textContent = '映射已保存。'
  }

  $('cfg-pick-dir').onclick = async () => {
    if (busy) stopped = true
    try {
      const picked = await pickComfyFolder()
      if (!picked) return
      await applyComfyFolder(picked.folder, picked.token)
    } catch (e) {
      const err = '识别 ComfyUI 目录失败：' + (e.message || e)
      cfgStatus(err)
      report(err, true)
    }
  }

  $('cfg-rescan-dir').onclick = () => run(syncWorkflowsFlow)

  $('cfg-clear-dir').onclick = async () => {
    if (busy) stopped = true
    cfg.comfyDirPath = ''
    cfg.comfyDirToken = ''
    cfg.launchMode = 'none'
    cfg.launchSummary = ''
    cfg.launchPath = ''
    cfg.workflows = cfg.workflows.filter(w => w.source !== 'comfyui')
    if (!cfg.workflows.some(w => w.id === cfg.activeWorkflowId)) {
      cfg.activeWorkflowId = cfg.workflows[0].id
    }
    await saveConfig(cfg)
    renderCfgSummary()
    renderWorkflowDropdown()
    cfgStatus('已清除 ComfyUI 目录配置。')
  }

  $('cfg-pick-launch').onclick = async () => {
    if (busy) stopped = true
    try {
      const p = await pickLaunchFile()
      if (!p) return
      cfg.launchPath = p
      cfg.launchMode = 'script'
      cfg.launchSummary = '手动指定启动文件'
      $('cfg-launch').value = p
      await saveConfig(cfg)
      renderCfgSummary()
      cfgStatus('已保存手动启动路径。')
    } catch (e) {
      cfgStatus('选择文件失败：' + (e.message || e))
    }
  }

  $('cfg-clear-launch').onclick = async () => {
    if (busy) stopped = true
    cfg.launchPath = ''
    if (cfg.launchMode === 'script') {
      cfg.launchMode = 'none'
      cfg.launchSummary = ''
    }
    $('cfg-launch').value = ''
    await saveConfig(cfg)
    renderCfgSummary()
    cfgStatus('已清除手动启动路径。')
  }

  $('cfg-stop').onclick = () => {
    stopped = true
    cfgStatus('正在停止等待…')
    report('正在停止等待…')
  }

  $('cfg-save').onclick = () => run(async () => {
    cfg.serverUrl = normalizeUrl($('cfg-url').value)
    cfg.launchPath = ($('cfg-launch').value || '').trim()
    $('cfg-url').value = cfg.serverUrl
    $('cfg-launch').value = cfg.launchPath
    await saveConfig(cfg)
    await refreshConnection(false, true)
  })

  $('repo-link').onclick = () => {
    shell.openExternal(REPO_URL, '在浏览器中打开 PSComfy Studio 的 GitHub 仓库。')
  }
  $('connect').onclick = () => run(() => refreshConnection(false, true))
  $('stop').onclick = () => { stopped = true; report('正在停止接收…') }
  $('retry').onclick = () => run(place)

  $('generate').onclick = () => run(async () => {
    const pickedId = getDropdownValue('wf-select')
    if (pickedId && cfg.workflows.some(w => w.id === pickedId) && pickedId !== cfg.activeWorkflowId) {
      cfg.activeWorkflowId = pickedId
      await saveConfig(cfg)
      renderWorkflowMeta()
    }
    const wf = activeWf()
    if (!wf) throw Error('请先选择工作流。')
    const mode = wf.mapping?.mode || 'inpaint'
    const rawSeed = ($('seed').value || '').trim()
    if (!/^\d{0,15}$/.test(rawSeed)) throw Error('种子应为 1 至 15 位数字。')
    const seed = rawSeed ? Number(rawSeed) : Math.floor(Math.random() * 1e14)
    const promptText = ($('prompt').value || '').trim()
    const negText = ($('negative').value || '').trim()

    progress('正在读取画布…')
    const task = await capture(mode)
    $('doc').textContent = `${task.w} × ${task.h}`
    check()

    if (!objectInfo) {
      const ok = await refreshConnection(false, true)
      if (!ok) throw Error('未能连接到 ComfyUI：' + cfg.serverUrl)
    }
    const checkRes = validateWorkflow(wf.graph, objectInfo)
    if (!checkRes.ok) {
      const msg = [
        checkRes.missingNodes.length ? '缺少节点：' + checkRes.missingNodes.map(n => n.classType).join(', ') : '',
        checkRes.missingModels.length ? '缺少模型：' + checkRes.missingModels.map(m => `${m.field}=${m.value}`).join(', ') : ''
      ].filter(Boolean).join('\n')
      throw Error(msg)
    }

    const result = await generate(
      cfg.serverUrl,
      task,
      (image, mask) => buildPromptGraph(wf, { image, mask, prompt: promptText, negative: negText, seed, pad: task.pad }, objectInfo),
      wf.mapping?.output?.nodeId,
      progress,
      check
    )
    check()
    pending = { ...task, result, name: `${wf.name} · ${seed}` }
    await place()
  })

  function onShow() {
    try {
      const d = app.activeDocument
      $('doc').textContent = d ? `${d.width} × ${d.height}` : '未打开文档'
    } catch { $('doc').textContent = '' }
    if (!busy) refreshConnection(true, false)
  }

  if ($('version')) $('version').textContent = 'v' + APP_VERSION
  entrypoints.setup({ panels: { psComfyStudioPanel: { show: onShow } } })
  renderCfgSummary()
  renderWorkflowDropdown()
  setTab('gen')
  onShow()

  loadConfig().then(async loaded => {
    cfg = loaded
    renderCfgSummary()
    renderWorkflowDropdown()
    if (!$('view-wf').classList.contains('hide')) renderMappingEditor()
    if (cfg.comfyDirToken) {
      const folder = await restoreComfyFolder(cfg.comfyDirToken)
      if (folder) await applyComfyFolder(folder, cfg.comfyDirToken)
    }
    if (!busy) refreshConnection(true, false)
  }).catch(() => {})
}

try {
  init()
  const { encode, decode } = require('fast-png')
  const sample = decode(encode({ width: 1, height: 1, channels: 3, data: new Uint8Array([12, 34, 56]) }))
  diagnostic('ready | PS ' + host.version + ' | PNG ' + sample.data[2])
} catch (e) {
  report('加载失败 · ' + (e.message || e), true)
  diagnostic('error ' + (e.message || e) + ' ' + (e.stack || ''))
}
