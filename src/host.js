const { app, core, imaging, constants } = require('photoshop')
const { prepare, raster, resizeRGB } = require('./pixels')
const profile = 'sRGB IEC61966-2.1'

async function read(obj, w, h, alpha = false) {
  const image = obj.imageData
  if (!image) throw Error('没有可读取的像素，请确认画布和选区。')
  try {
    let data = await image.getData({ chunky: true })
    if (image.componentSize === 16) data = Uint8Array.from(data, v => Math.min(255, Math.round(v * 255 / 32768)))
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
    return { n, data: raster(data, w, h, n, image.width, image.height, obj.sourceBounds || {}) }
  } finally {
    image.dispose()
  }
}

async function capture(mode) {
  const doc = app.activeDocument
  if (!doc) throw Error('请先打开图像。')
  if (doc.mode !== constants.DocumentMode.RGB || doc.bitsPerChannel === constants.BitsPerChannelType.THIRTYTWO) {
    throw Error('请使用 RGB 8 位或 16 位文档。')
  }
  const w = doc.width, h = doc.height, documentID = doc.id
  if (w > 16384 || h > 16384) throw Error('画布单边不能超过 16384 像素。')
  if (mode === 'txt2img') {
    return { documentID, ...prepare(null, w, h, 3, 'txt2img', null) }
  }
  if (mode === 'inpaint' && !doc.selection.bounds) {
    throw Error('请先用套索或选框选中要编辑的区域。')
  }

  const sourceBounds = { left: 0, top: 0, right: w, bottom: h }
  let selection = null, rgb = null
  await core.executeAsModal(async () => {
    if (mode === 'inpaint') {
      selection = (await read(await imaging.getSelection({ documentID, sourceBounds }), w, h)).data
    }
    rgb = await read(await imaging.getPixels({
      documentID,
      sourceBounds,
      colorSpace: 'RGB',
      colorProfile: profile,
      componentSize: 8,
      applyAlpha: false
    }), w, h, mode === 'outpaint')
  }, { commandName: 'PSComfy Studio 读取画布' })

  return { documentID, ...prepare(rgb.data, w, h, rgb.n, mode, selection) }
}

async function receive(task) {
  const { documentID, w, h, result, name, mask } = task
  const resized = result.width !== w || result.height !== h
  const pixelData = resized ? resizeRGB(result.data, result.width, result.height, result.channels, w, h) : result.data

  await core.executeAsModal(async ctx => {
    const doc = app.activeDocument
    if (!doc || doc.id !== documentID) throw Error('请切回原文档再点「重新导入」。')
    if (doc.width !== w || doc.height !== h) throw Error('画布尺寸已变，请恢复原尺寸再导入。')
    const history = await ctx.hostControl.suspendHistory({ documentID, name })
    let success = false, rgb, gray
    try {
      const layer = await doc.createLayer({ name })
      if (doc.layers[0].id !== layer.id) await layer.move(doc.layers[0], constants.ElementPlacement.PLACEBEFORE)
      const opts = { documentID, layerID: layer.id, replace: true, targetBounds: { left: 0, top: 0 } }
      rgb = await imaging.createImageDataFromBuffer(pixelData, {
        width: w,
        height: h,
        components: result.channels,
        chunky: true,
        colorSpace: 'RGB',
        colorProfile: profile
      })
      await imaging.putPixels({ ...opts, imageData: rgb })
      if (mask) {
        gray = await imaging.createImageDataFromBuffer(mask, {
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

  return { resized, srcW: result.width, srcH: result.height }
}

module.exports = { capture, receive }
