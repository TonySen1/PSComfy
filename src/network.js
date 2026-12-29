const { encode, decode } = require('fast-png')

const delay = ms => new Promise(r => setTimeout(r, ms))
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2)

function normalizeUrl(url) {
  let u = String(url || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u
  return u
}

function toWsUrl(serverUrl, clientId) {
  return normalizeUrl(serverUrl).replace(/^http/i, 'ws') + '/ws?clientId=' + encodeURIComponent(clientId)
}

function isLocalUrl(serverUrl) {
  const u = normalizeUrl(serverUrl)
  const match = u.match(/^https?:\/\/(\[[^\]]+\]|[^:/?#]+)/i)
  if (!match) return false
  const host = match[1].toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

async function request(serverUrl, route, options = {}, binary = false, timeout = 60000) {
  const base = normalizeUrl(serverUrl)
  let timer
  const operation = async () => {
    const response = await fetch(base + route, options)
    if (!response.ok) throw Error('ComfyUI ' + response.status + ' · ' + (await response.text()).slice(0, 320))
    if (route === '/interrupt' || (route === '/queue' && options.method === 'POST')) return
    return binary ? new Uint8Array(await response.arrayBuffer()) : response.json()
  }
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('ComfyUI 响应超时')), timeout) })
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function ping(serverUrl) {
  try {
    const stats = await request(serverUrl, '/system_stats', {}, false, 4000)
    if (!stats || !stats.system) return { ok: false, stats: null, objectInfo: null, error: '无效的 /system_stats 响应' }
    let objectInfo = null
    try {
      objectInfo = await request(serverUrl, '/object_info', {}, false, 15000)
    } catch {}
    return { ok: true, stats, objectInfo, error: '' }
  } catch (e) {
    return { ok: false, stats: null, objectInfo: null, error: String(e && e.message || e) }
  }
}

async function upload(serverUrl, data, width, height, channels) {
  const png = encode({ data, width, height, channels, depth: 8 }, { zlib: { level: 2 } })
  const b = 'psc' + uid()
  const pre = '--' + b + '\r\nContent-Disposition: form-data; name="image"; filename="PS_' + uid() + '.png"\r\nContent-Type: image/png\r\n\r\n'
  const post = '\r\n--' + b + '--\r\n'
  const payload = new Uint8Array(pre.length + png.length + post.length)
  payload.set(Array.from(pre, c => c.charCodeAt(0)))
  payload.set(png, pre.length)
  payload.set(Array.from(post, c => c.charCodeAt(0)), pre.length + png.length)
  const result = await request(serverUrl, '/upload/image', {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=' + b },
    body: payload.buffer
  })
  if (!result.name) throw Error('上传图像失败')
  return result.name
}

function pickOutputImage(outputs, preferredNodeId) {
  if (!outputs) return null
  if (preferredNodeId && outputs[preferredNodeId]?.images?.[0]) {
    return outputs[preferredNodeId].images[0]
  }
  const keys = Object.keys(outputs).reverse()
  for (const k of keys) {
    if (outputs[k]?.images?.[0]) return outputs[k].images[0]
  }
  return null
}

async function cancelPrompt(serverUrl, id) {
  if (!id) return
  const post = (route, payload) => request(serverUrl, route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  })
  let queue = await request(serverUrl, '/queue')
  if (queue.queue_pending?.some(item => item[1] === id)) {
    await post('/queue', { delete: [id] })
    // It might have started between inspection and deletion.
    queue = await request(serverUrl, '/queue')
  }
  if (queue.queue_running?.length === 1 && queue.queue_running[0][1] === id) {
    await post('/interrupt', { prompt_id: id })
  }
}

function needsMask(task) {
  return !!task.mask && (!!task.maskMapped || (task.mode === 'outpaint' && !task.straight))
}

async function generate(serverUrl, task, promptBuilder, outputNodeId, notify, check, onSubmitted) {
  check()
  let imageName = null, maskName = null
  if (task.rgb) {
    notify('正在上传画布图像…')
    imageName = await upload(serverUrl, task.rgb, task.width, task.height, 3)
    task.rgb = null
  }
  check()
  if (needsMask(task)) {
    notify('正在上传选区蒙版…')
    maskName = await upload(serverUrl, task.uploadMask || task.mask, task.w, task.h, 1)
    task.uploadMask = null
  }

  const prompt = promptBuilder(imageName, maskName)
  const client_id = 'pscomfy-' + uid()
  let socket, id, stage = '排队中', progress = null

  try {
    try {
      socket = new WebSocket(toWsUrl(serverUrl, client_id))
      await new Promise(resolve => { socket.onopen = socket.onerror = resolve; setTimeout(resolve, 1200) })
      socket.onmessage = event => {
        try {
          const { type, data: d } = JSON.parse(event.data)
          if (!id || d.prompt_id !== id) return
          if (type === 'progress' && d.max > 0) {
            progress = Math.round(100 * d.value / d.max)
            stage = '采样 ' + d.value + ' / ' + d.max + ' · ' + progress + '%'
          } else if (type === 'executing') {
            progress = null
            const cls = prompt[d.node]?.class_type || ''
            stage = cls === 'VAEDecode' ? '正在解码' : /PreviewImage|SaveImage|Stitch|Restore/.test(cls) ? '正在输出' : '正在处理'
          }
        } catch {}
      }
    } catch {}

    check()
    id = (await request(serverUrl, '/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id, prompt })
    })).prompt_id
    if (!id) throw Error('未收到 ComfyUI 任务编号')

    onSubmitted?.(() => cancelPrompt(serverUrl, id))
    const start = Date.now()
    while (Date.now() - start < 3600000) {
      check()
      if (stage.startsWith('排队')) {
        const q = await request(serverUrl, '/queue')
        const i = q.queue_pending.findIndex(x => x[1] === id)
        if (i >= 0) stage = '排队中 · 前方 ' + (i + q.queue_running.length) + ' 个任务'
        else if (q.queue_running.some(x => x[1] === id)) stage = '正在处理'
      }
      notify(stage + ' · ' + Math.floor((Date.now() - start) / 1000) + ' 秒', progress)
      await delay(1000)
      check()

      const item = (await request(serverUrl, '/history/' + id))[id]
      if (!item) continue
      const out = pickOutputImage(item.outputs, outputNodeId)
      if (!out) {
        const e = item.status?.messages?.find(m => m[0] === 'execution_error')?.[1]
        throw Error(e ? e.node_type + ' · ' + e.exception_message : '任务中断或没有图像输出')
      }
      notify('正在下载结果…')
      const query = ['filename', 'subfolder', 'type'].map(k => k + '=' + encodeURIComponent(out[k] || '')).join('&')
      const raw = await request(serverUrl, '/view?' + query, {}, true)
      check()
      const result = decode(raw)
      if (result.depth !== 8 || ![3, 4].includes(result.channels)) {
        throw Error('输出颜色格式不支持（仅支持 8 位 RGB/RGBA）。')
      }
      return result
    }
    throw Error('等待超过 60 分钟，请检查 ComfyUI 队列。')
  } finally {
    if (socket) socket.close()
  }
}

async function connectWithLaunch(serverUrl, launchFn, notify, check, maxWaitSec = 180, pingFn = ping, delayMs = 1000) {
  const first = await pingFn(serverUrl)
  if (first.ok) return first
  if (!launchFn || !isLocalUrl(serverUrl)) return first
  if (check) check()
  if (notify) notify('正在启动本机 ComfyUI…')
  await launchFn()
  let last = first
  const start = Date.now()
  const useWallClock = delayMs >= 100
  for (let i = 1; ; i++) {
    await delay(delayMs)
    if (check) check()
    last = await pingFn(serverUrl)
    if (last.ok) return last
    const elapsedMs = Date.now() - start
    const elapsedSec = useWallClock ? Math.floor(elapsedMs / 1000) : i
    if (useWallClock ? elapsedMs >= maxWaitSec * 1000 : i >= maxWaitSec) break
    if (notify) {
      const shownSec = Math.max(1, elapsedSec)
      const suffix = (shownSec > 10 && last.error) ? ' · ' + last.error.slice(0, 80) : ''
      notify(`正在启动 ComfyUI · ${shownSec} 秒${suffix}`)
    }
  }
  throw Error('启动超时（' + maxWaitSec + ' 秒），请检查 ComfyUI 是否正常监听：' + (last.error || ''))
}

async function fetchRemoteWorkflows(serverUrl) {
  for (const route of ['/api/userdata?dir=workflows', '/userdata?dir=workflows']) {
    try {
      const list = await request(serverUrl, route, {}, false, 4000)
      if (!Array.isArray(list)) continue
      const out = []
      for (const name of list) {
        if (typeof name !== 'string' || !/\.json$/i.test(name)) continue
        const fileRoute = route.split('?')[0] + '/' + encodeURIComponent('workflows/' + name)
        try {
          const text = await fetch(normalizeUrl(serverUrl) + fileRoute).then(r => r.ok ? r.text() : '')
          if (text) out.push({ name: name.replace(/\.json$/i, ''), text })
        } catch {}
      }
      return out
    } catch {}
  }
  return []
}

module.exports = { cancelPrompt, needsMask, normalizeUrl, isLocalUrl, ping, connectWithLaunch, fetchRemoteWorkflows, generate }
