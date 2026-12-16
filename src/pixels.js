// Bounds returned by Photoshop can be smaller than the canvas (including selections).
function raster(data, w, h, components, width, height, origin = {}, fill = 0) {
  const left = origin.left || 0, top = origin.top || 0
  if (!left && !top && width === w && height === h) return data
  const dst = new Uint8Array(w * h * components)
  if (fill) dst.fill(fill)
  for (let y = Math.max(0, -top); y < Math.min(height, h - top); y++) {
    const x = Math.max(0, -left), end = Math.min(width, w - left)
    if (end > x) {
      dst.set(
        data.subarray((y * width + x) * components, (y * width + end) * components),
        ((top + y) * w + left + x) * components
      )
    }
  }
  return dst
}

function soften(mask, w, h) {
  const tmp = new Uint8Array(mask.length)
  for (const [stride, inner, outer, step] of [[1, w, h, w], [w, h, w, 1]]) {
    for (let row = 0; row < outer; row++) {
      const off = row * step
      for (let i = 0; i < inner; i++) {
        let v = 0
        for (let j = Math.max(0, i - 5); j <= Math.min(inner - 1, i + 5); j++) {
          v = Math.max(v, mask[off + j * stride])
        }
        tmp[off + i * stride] = v
      }
      for (let i = 0; i < inner; i++) {
        let v = 0
        for (let j = -2; j <= 2; j++) {
          v += tmp[off + Math.max(0, Math.min(inner - 1, i + j)) * stride]
        }
        mask[off + i * stride] = Math.round(v / 5)
      }
    }
  }
}

function prepare(data, w, h, n, mode, selection) {
  if (mode === 'txt2img') {
    return { rgb: null, width: w, height: h, w, h, mask: null, straight: false, pad: { left: 0, top: 0, right: 0, bottom: 0 } }
  }
  if (n !== 3 && n !== 4) throw Error('请使用 RGB 文档。')
  let l = 0, t = 0, r = 0, b = 0, straight = false

  if (mode === 'outpaint') {
    if (n !== 4) throw Error('未检测到透明区域，请隐藏背景或向外扩展画布。')
    let x0 = w, x1 = -1, y0 = h, y1 = -1, count = 0
    for (let y = 0, i = 3; y < h; y++) {
      for (let x = 0; x < w; x++, i += 4) {
        if (data[i] === 0) continue
        count++
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
    if (!count) throw Error('画布没有可见内容。')
    if (count === w * h) throw Error('画布没有完全透明的区域，请保留棋盘格。')
    if (count === (x1 - x0 + 1) * (y1 - y0 + 1)) {
      l = x0; t = y0; r = w - x1 - 1; b = h - y1 - 1
      straight = true
      if (Math.max(l, t, r, b) > 8192) throw Error('单边扩图不能超过 8192 像素。')
    }
  } else if (mode === 'inpaint') {
    if (!selection || !selection.some(v => v > 0)) throw Error('请先用套索或选框建立选区。')
  }

  const width = w - l - r, height = h - t - b
  const rgb = new Uint8Array(width * height * 3)
  let mask = null
  if (mode === 'inpaint') mask = selection
  else if (mode === 'outpaint') mask = new Uint8Array(w * h)

  for (let y = t, j = 0; y < h - b; y++) {
    for (let x = l; x < w - r; x++) {
      const k = y * w + x, i = k * n, a = n === 4 ? data[i + 3] : 255
      if (mode === 'outpaint' && !straight) mask[k] = 255 - a
      for (let c = 0; c < 3; c++) {
        rgb[j++] = a === 255 ? data[i + c] : Math.round((data[i + c] * a + (mode === 'outpaint' ? 128 : 255) * (255 - a)) / 255)
      }
    }
  }

  if (straight && mask) {
    mask.fill(255)
    const start = l ? l + 64 : 0, end = r ? w - r - 64 : w
    if (end > start) {
      for (let y = t ? t + 64 : 0; y < (b ? h - b - 64 : h); y++) {
        mask.fill(0, y * w + start, y * w + end)
      }
    }
  } else if (mode === 'outpaint' && mask) {
    soften(mask, w, h)
  }

  return { rgb, width, height, w, h, mask, straight, pad: { left: l, top: t, right: r, bottom: b } }
}

function resizeRGB(data, sw, sh, channels, dw, dh) {
  if (sw === dw && sh === dh) return data
  const out = new Uint8Array(dw * dh * channels)
  const rx = sw / dw, ry = sh / dh
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.max(0, (y + 0.5) * ry - 0.5))
    const y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), fy = sy - y0
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.max(0, (x + 0.5) * rx - 0.5))
      const x0 = Math.floor(sx), x1 = Math.min(sw - 1, x0 + 1), fx = sx - x0
      const dstIdx = (y * dw + x) * channels
      const i00 = (y0 * sw + x0) * channels
      const i10 = (y0 * sw + x1) * channels
      const i01 = (y1 * sw + x0) * channels
      const i11 = (y1 * sw + x1) * channels
      for (let c = 0; c < channels; c++) {
        const top = data[i00 + c] * (1 - fx) + data[i10 + c] * fx
        const bot = data[i01 + c] * (1 - fx) + data[i11 + c] * fx
        out[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy)
      }
    }
  }
  return out
}

module.exports = { prepare, raster, resizeRGB }
