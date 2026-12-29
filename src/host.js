const { app, action, core, imaging, constants } = require('photoshop')
const { prepare, blurSelection, raster, resizeRGB, registerOverlap, matchOutpaintColor, featherMask } = require('./pixels')
const FALLBACK_PROFILE = 'sRGB IEC61966-2.1'

const baselines = new Map()
const crops = new Map()
const expanding = new Set()
const pendingSizes = new Map()
const historyIDs = new Map()
let tracking = false, notifyCrop = () => {}

function rememberSize(doc) {
  baselines.set(doc.id, { width: doc.width, height: doc.height })
}

function getDetectedCrop(doc) {
  if (!doc) return null
  if (!baselines.has(doc.id)) rememberSize(doc)
  const crop = crops.get(doc.id)
  if (!crop) return null
  if (crop.width === doc.width && crop.height === doc.height) return crop
  crops.delete(doc.id)
  rememberSize(doc)
  return null
}

function clearDetectedCrop(docId) {
  if (crops.delete(docId)) notifyCrop()
}

function pixels(value, resolution) {
  const amount = value?._value ?? value
  return amount * (value?._unit === 'distanceUnit' ? resolution / 72 : 1)
}

function anchorOffset(delta, anchor, start, end) {
  const value = anchor?._value ?? anchor
  if (value === start) return 0
  if (value === end) return delta
  return Math.floor(delta / 2)
}

function parseExpansion(event, desc, doc, base, prior) {
  const { width, height } = doc
  const record = { left: 0, top: 0, right: 0, bottom: 0, width, height, rotated: false, source: event }
  let dx, dy
  if (event === 'crop') {
    if (Math.abs(desc.angle?._value ?? desc.angle ?? 0) > 0.01) return { ...record, rotated: true }
    if (!desc.to) return null
    const [left, top, right, bottom] = ['left', 'top', 'right', 'bottom'].map(k => pixels(desc.to[k], doc.resolution || 72))
    // Compare floating-point spans before rounding offsets on high-DPI documents.
    if (![left, top, right, bottom].every(Number.isFinite) ||
        Math.abs(right - left - width) > 3 || Math.abs(bottom - top - height) > 3) return null
    dx = -Math.round(left)
    dy = -Math.round(top)
  } else {
    dx = anchorOffset(width - base.width, desc.horizontal, 'left', 'right')
    dy = anchorOffset(height - base.height, desc.vertical, 'top', 'bottom')
  }
  if (prior?.rotated) return { ...record, rotated: true }
  // Translate the previous content rectangle, then intersect with the new canvas.
  record.left = Math.max(0, dx + (prior?.left || 0))
  record.top = Math.max(0, dy + (prior?.top || 0))
  record.right = Math.max(0, width - base.width - dx + (prior?.right || 0))
  record.bottom = Math.max(0, height - base.height - dy + (prior?.bottom || 0))
  const horizontal = record.left + record.right, vertical = record.top + record.bottom
  return horizontal < width && vertical < height && horizontal + vertical ? record : null
}

function trackEvent(event, desc = {}) {
  const active = app.activeDocument
  const id = desc.documentID ?? active?.id
  const doc = active?.id === id ? active : Array.from(app.documents || []).find(d => d.id === id)
  if (!doc || expanding.has(id)) return
  const base = baselines.get(id)
  const previous = crops.get(id)
  const historyID = desc.currentHistoryStateID ?? desc.ID
  const history = event === 'historyStateChanged'
  const undo = desc.undo || desc.direction?._value === 'previous' ||
    desc._target?.some(t => t._ref === 'historyState') ||
    (history && Number.isInteger(historyID) && historyID < historyIDs.get(id))
  if (history && Number.isInteger(historyID)) historyIDs.set(id, historyID)
  if (event === 'crop' || event === 'canvasSize') {
    const pending = pendingSizes.get(id)
    pendingSizes.delete(id)
    const before = pending?.width === doc.width && pending.height === doc.height ? pending : null
    const record = base && parseExpansion(event, desc, doc, before?.base || base, before ? before.previous : previous)
    if (record) crops.set(id, record)
    else crops.delete(id)
  } else if (event === 'open' || undo) {
    pendingSizes.delete(id)
    crops.delete(id)
    if (event === 'open') historyIDs.delete(id)
  } else if (base && (doc.width !== base.width || doc.height !== base.height)) {
    crops.delete(id)
    // Large documents can report crop long after the history notification.
    // Keep the old geometry until the matching operation or another size change.
    if (history) pendingSizes.set(id, { base, previous, width: doc.width, height: doc.height })
    else pendingSizes.delete(id)
  }
  rememberSize(doc)
  notifyCrop()
}

function startCropTracking(onChange = () => {}) {
  notifyCrop = onChange
  if (tracking || !action?.addNotificationListener) return
  const events = ['crop', 'canvasSize', 'open', 'select', 'historyStateChanged']
  try {
    for (const doc of Array.from(app.documents || [])) rememberSize(doc)
    if (app.activeDocument) rememberSize(app.activeDocument)
    tracking = true
    const registration = action.addNotificationListener(events, (event, desc) => {
      try { trackEvent(event, desc) } catch { /* A closing document may already be unavailable. */ }
    })
    registration?.catch?.(() => { tracking = false })
  } catch { tracking = false }
}

async function activateCropTool() {
  await core.executeAsModal(async () => {
    const [result] = await action.batchPlay([{
      _obj: 'select', _target: [{ _ref: 'cropTool' }], _options: { dialogOptions: 'dontDisplay' }
    }], {})
    if (result?._obj === 'error') throw Error(result.message || '无法激活裁剪工具，请按 C。')
  }, { commandName: '激活裁剪工具' })
}

function normalizeColorProfile(name) {
  if (typeof name !== 'string') return ''
  const cleaned = name.replace(/\s*\(Linear[^)]*\)\s*$/i, '').trim()
  if (!cleaned || /^none$/i.test(cleaned)) return ''
  return cleaned
}

function getDocumentProfile(doc) {
  try {
    return normalizeColorProfile(doc?.colorProfileName)
  } catch {
    return ''
  }
}

async function read(obj, w, h, origin, alpha = false) {
  const image = obj.imageData
  if (!image) throw Error('没有可读取的像素，请确认画布和选区。')
  try {
    const colorProfile = normalizeColorProfile(image.colorProfile)
    let data
    if (image.componentSize === 16) {
      let max = 65535
      try {
        data = await image.getData({ chunky: true, fullRange: true })
      } catch {
        max = 32768
        data = await image.getData({ chunky: true })
      }
      data = Uint8Array.from(data, v => Math.max(0, Math.min(255, Math.round(v * 255 / max))))
    } else data = await image.getData({ chunky: true })
    if (image.componentSize === 32) data = Uint8Array.from(data, v => Math.min(255, Math.max(0, Math.round(v * 255))))
    let n = image.components
    if (alpha && n === 3 && (image.width !== w || image.height !== h)) {
      const rgba = new Uint8Array(image.width * image.height * 4)
      for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
        rgba[j] = data[i]; rgba[j + 1] = data[i + 1]; rgba[j + 2] = data[i + 2]; rgba[j + 3] = 255
      }
      n = 4
      data = rgba
    }
    return { n, data: raster(data, w, h, n, image.width, image.height, {
      left: (obj.sourceBounds?.left ?? origin.left) - origin.left,
      top: (obj.sourceBounds?.top ?? origin.top) - origin.top
    }), colorProfile }
  } finally {
    image.dispose()
  }
}

function cropBounds(bounds, w, h, ratio = 0.5) {
  function axis(start, end, limit) {
    const lo = Math.max(0, Math.floor(start)), hi = Math.min(limit, Math.ceil(end))
    if (!(hi > lo)) throw Error('选区在画布范围外。')
    const length = Math.min(limit, Math.ceil((hi - lo) * (1 + 2 * ratio) / 16) * 16)
    const offset = Math.max(0, Math.min(limit - length, Math.floor((lo + hi - length) / 2)))
    return [offset, offset + length]
  }
  const [left, right] = axis(bounds.left, bounds.right, w)
  const [top, bottom] = axis(bounds.top, bounds.bottom, h)
  return { left, top, right, bottom }
}

function presetMargins(w, h, preset) {
  const [a, b] = preset.split(':').map(Number)
  const dx = Math.max(0, Math.round((b ? h * a / b : w * a) - w))
  const dy = Math.max(0, Math.round((b ? w * b / a : h * a) - h))
  return { left: Math.floor(dx / 2), right: Math.ceil(dx / 2), top: Math.floor(dy / 2), bottom: Math.ceil(dy / 2) }
}

function preflight(mode, options = {}) {
  const doc = app.activeDocument
  if (!doc) throw Error('请先打开图像。')
  if (doc.mode !== constants.DocumentMode.RGB || doc.bitsPerChannel === constants.BitsPerChannelType.THIRTYTWO) {
    throw Error('请使用 RGB 8 位或 16 位文档。')
  }
  const w = doc.width, h = doc.height, documentID = doc.id
  const expand = mode === 'outpaint' ? options.expand : null
  if (expand) {
    const sides = [expand.left, expand.right, expand.top, expand.bottom]
    if (!sides.some(Boolean) || sides.some(x => !Number.isInteger(x) || x < 0 || x > 8192)) {
      throw Error('请至少扩展一边，每边允许 0–8192 像素。')
    }
  }
  if (w + (expand ? expand.left + expand.right : 0) > 16384 ||
      h + (expand ? expand.top + expand.bottom : 0) > 16384) throw Error('画布单边不能超过 16384 像素。')
  let selectionBounds
  let sourceBounds = { left: 0, top: 0, right: w, bottom: h }
  if (mode === 'inpaint') {
    const bounds = doc.selection.bounds
    if (!bounds) throw Error('请先用套索或选框选中要编辑的区域。')
    selectionBounds = { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom }
    const crop = cropBounds(bounds, w, h, options.context)
    if (options.crop !== false) sourceBounds = crop
  }
  return { documentID, originalW: w, originalH: h, sourceBounds, selectionBounds, expand }
}

function checkDocument(task) {
  const doc = app.activeDocument
  if (!doc || doc.id !== task.documentID) throw Error('请切回原文档再点「重新导入」。')
  if (doc.width !== (task.originalW ?? task.w) || doc.height !== (task.originalH ?? task.h)) {
    throw Error('画布尺寸已变，请恢复原尺寸再导入。')
  }
  return doc
}

async function capture(mode, options = {}, plan = preflight(mode, options)) {
  const doc = checkDocument(plan)
  const { documentID, sourceBounds, expand } = plan
  const { left, top, right, bottom } = sourceBounds
  let w = right - left, h = bottom - top
  const forced = options.colorMode === 'srgb' || mode === 'txt2img'
  if (mode === 'txt2img') return { ...plan, colorProfile: FALLBACK_PROFILE, ...prepare(null, w, h, 3, mode) }
  let selection, rgb
  await core.executeAsModal(async () => {
    checkDocument(plan)
    if (mode === 'inpaint') {
      const current = doc.selection.bounds
      if (!current || Object.keys(plan.selectionBounds).some(key => plan.selectionBounds[key] !== current[key])) {
        throw Error('预检期间选区已改变，请重新生成。')
      }
      selection = (await read(await imaging.getSelection({ documentID, sourceBounds }), w, h, sourceBounds)).data
    }
    const pixelOptions = {
      documentID, sourceBounds, colorSpace: 'RGB', applyAlpha: false,
      ...(forced ? { colorProfile: FALLBACK_PROFILE } : {})
    }
    let pixels
    try {
      pixels = await imaging.getPixels({ ...pixelOptions, componentSize: 8 })
    } catch {
      pixels = await imaging.getPixels(pixelOptions)
    }
    rgb = await read(pixels, w, h, sourceBounds, mode === 'outpaint' || !!expand)
  }, { commandName: 'PSComfy Studio 读取画布' })

  const colorProfile = forced ? FALLBACK_PROFILE : rgb.colorProfile || getDocumentProfile(doc)
  if (expand) {
    const width = w + expand.left + expand.right, height = h + expand.top + expand.bottom
    const rgba = new Uint8Array(width * height * 4)
    for (let y = 0; y < h; y++) {
      let j = ((y + expand.top) * width + expand.left) * 4
      for (let x = 0, i = y * w * rgb.n; x < w; x++, i += rgb.n, j += 4) {
        rgba[j] = rgb.data[i]; rgba[j + 1] = rgb.data[i + 1]; rgba[j + 2] = rgb.data[i + 2]
        rgba[j + 3] = rgb.n === 4 ? rgb.data[i + 3] : 255
      }
    }
    rgb = { data: rgba, n: 4 }
    w = width; h = height
  }
  const detectedOutpaint = mode === 'outpaint' && !expand ? getDetectedCrop(doc) : null
  return { ...plan, detectedOutpaint, colorProfile, feather: options.feather || 0,
    ...prepare(rgb.data, w, h, rgb.n, mode, selection, options.externalMask, detectedOutpaint) }
}

async function expandCanvas({ expand, w, h }) {
  const px = _value => ({ _unit: 'pixelsUnit', _value })
  const [result] = await action.batchPlay([{
    _obj: 'crop', delete: false,
    to: { _obj: 'rectangle', left: px(-expand.left), top: px(-expand.top),
      right: px(w - expand.left), bottom: px(h - expand.top) },
    angle: { _unit: 'angleUnit', _value: 0 }, _options: { dialogOptions: 'dontDisplay' }
  }], {})
  if (result?._obj === 'error') throw Error(result.message || '扩展画布失败。')
}

async function receive(task) {
  checkDocument(task)
  const { documentID, w, h, result, name, mask, mode, straight, colorRef, colorProfile } = task
  const resized = result.width !== w || result.height !== h
  let pixelData = resized ? resizeRGB(result.data, result.width, result.height, result.channels, w, h) : result.data
  if (colorRef) {
    pixelData = registerOverlap(pixelData, w, h, result.channels, colorRef)
    pixelData = matchOutpaintColor(pixelData, w, h, result.channels, colorRef)
  }
  let layerMask = mask
  if (mask && mode === 'inpaint' && task.feather > 0) {
    layerMask = blurSelection(mask, w, h, task.feather)
  }
  if (mask && mode === 'outpaint' && !straight) {
    const radius = Math.max(6, Math.min(24, Math.round(Math.min(w, h) * 0.008)))
    layerMask = featherMask(mask, w, h, radius)
  }

  await core.executeAsModal(async ctx => {
    const doc = checkDocument(task)
    const history = await ctx.hostControl.suspendHistory({ documentID, name })
    let success = false, rgb, gray
    try {
      if (task.expand) {
        expanding.add(documentID)
        try {
          await expandCanvas(task)
        } finally {
          expanding.delete(documentID)
          rememberSize(doc)
        }
        if (doc.width !== w || doc.height !== h) throw Error('扩展尺寸不符，已取消导入。')
      }
      const layer = await doc.createLayer({ name })
      if (doc.layers[0].id !== layer.id) await layer.move(doc.layers[0], constants.ElementPlacement.PLACEBEFORE)
      const opts = { documentID, layerID: layer.id, replace: true, targetBounds: { left: task.sourceBounds?.left || 0, top: task.sourceBounds?.top || 0 } }
      const targetProfile = mode === 'txt2img' ? FALLBACK_PROFILE : colorProfile || getDocumentProfile(doc)
      const bufOpts = {
        width: w,
        height: h,
        components: result.channels,
        chunky: true,
        colorSpace: 'RGB'
      }
      if (targetProfile) bufOpts.colorProfile = targetProfile
      try {
        rgb = await imaging.createImageDataFromBuffer(pixelData, bufOpts)
      } catch (e) {
        if (!bufOpts.colorProfile) {
          rgb = await imaging.createImageDataFromBuffer(pixelData, { ...bufOpts, colorProfile: FALLBACK_PROFILE })
        } else {
          throw e
        }
      }
      await imaging.putPixels({ ...opts, imageData: rgb })
      if (layerMask) {
        gray = await imaging.createImageDataFromBuffer(layerMask, {
          width: w,
          height: h,
          components: 1,
          chunky: true,
          colorSpace: 'Grayscale',
          colorProfile: 'Gray Gamma 2.2'
        })
        await imaging.putLayerMask({ ...opts, imageData: gray, kind: 'user' })
      }
      success = true
    } finally {
      if (rgb) rgb.dispose()
      if (gray) gray.dispose()
      await ctx.hostControl.resumeHistory(history, success)
    }
  }, { commandName: name })

  if (mode === 'outpaint' && task.detectedOutpaint && crops.get(documentID) === task.detectedOutpaint) {
    clearDetectedCrop(documentID)
  }
  return { resized, srcW: result.width, srcH: result.height }
}

module.exports = { startCropTracking, getDetectedCrop, clearDetectedCrop, activateCropTool, cropBounds, presetMargins, preflight, capture, receive, normalizeColorProfile }
