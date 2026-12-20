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

// Dilates by `radius` and runs 2-pass box blur of `floor(radius / 2)` so every
// originally opaque mask pixel (255) remains strictly 255 while the inward
// boundary into original pixels feathers smoothly over ~2 * radius pixels.
function featherMask(mask, w, h, radius) {
  const r = Math.max(1, Math.min(radius | 0, Math.min(w, h) - 1))
  const out = new Uint8Array(mask)
  if (w < 2 || h < 2) return out
  const tmp = new Uint8Array(mask.length)

  for (let y = 0; y < h; y++) {
    const off = y * w
    for (let x = 0; x < w; x++) {
      const x0 = x > r ? x - r : 0
      const x1 = x + r < w ? x + r : w - 1
      let m = 0
      for (let k = x0; k <= x1; k++) {
        const v = out[off + k]
        if (v > m) {
          m = v
          if (m === 255) break
        }
      }
      tmp[off + x] = m
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = y > r ? y - r : 0
      const y1 = y + r < h ? y + r : h - 1
      let m = 0
      for (let k = y0; k <= y1; k++) {
        const v = tmp[k * w + x]
        if (v > m) {
          m = v
          if (m === 255) break
        }
      }
      out[y * w + x] = m
    }
  }

  const br = Math.max(1, Math.floor(r / 2))
  const denom = 2 * br + 1
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      const off = y * w
      let sum = 0
      for (let k = -br; k <= br; k++) sum += out[off + Math.max(0, Math.min(w - 1, k))]
      for (let x = 0; x < w; x++) {
        tmp[off + x] = Math.round(sum / denom)
        const addX = x + br + 1 < w ? x + br + 1 : w - 1
        const subX = x - br > 0 ? x - br : 0
        sum += out[off + addX] - out[off + subX]
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0
      for (let k = -br; k <= br; k++) sum += tmp[Math.max(0, Math.min(h - 1, k)) * w + x]
      for (let y = 0; y < h; y++) {
        out[y * w + x] = Math.round(sum / denom)
        const addY = y + br + 1 < h ? y + br + 1 : h - 1
        const subY = y - br > 0 ? y - br : 0
        sum += tmp[addY * w + x] - tmp[subY * w + x]
      }
    }
  }
  return out
}

function buildColorRef(data, n, mask, w, h) {
  if (!data || !mask || w < 4 || h < 4) return null
  const scale = Math.min(1, 256 / Math.max(w, h))
  const pw = Math.max(4, Math.round(w * scale))
  const ph = Math.max(4, Math.round(h * scale))
  const sum = new Float32Array(pw * ph * 3)
  const cnt = new Uint32Array(pw * ph)
  const bad = new Uint8Array(pw * ph)
  const step = Math.max(1, Math.floor(Math.min(w, h) / 512))

  for (let y = 0; y < h; y += step) {
    const py = Math.min(ph - 1, Math.floor(y * ph / h))
    for (let x = 0; x < w; x += step) {
      const px = Math.min(pw - 1, Math.floor(x * pw / w))
      const pIdx = py * pw + px
      const k = y * w + x
      const a = n === 4 ? data[k * 4 + 3] : 255
      if (mask[k] > 0 || a < 255) {
        bad[pIdx] = 1
      } else {
        const i = k * n
        const p3 = pIdx * 3
        sum[p3] += data[i]
        sum[p3 + 1] += data[i + 1]
        sum[p3 + 2] += data[i + 2]
        cnt[pIdx]++
      }
    }
  }

  const orig = new Float32Array(pw * ph * 3)
  const rawValid = new Uint8Array(pw * ph)
  let rawCount = 0
  for (let i = 0; i < pw * ph; i++) {
    if (!bad[i] && cnt[i] > 0) {
      rawValid[i] = 1
      rawCount++
      orig[i * 3] = sum[i * 3] / cnt[i]
      orig[i * 3 + 1] = sum[i * 3 + 1] / cnt[i]
      orig[i * 3 + 2] = sum[i * 3 + 2] / cnt[i]
    }
  }
  if (!rawCount) return null

  // Erode valid cells by 1 proxy cell to stay clear of ComfyUI mask dilation/blur.
  const valid = new Uint8Array(pw * ph)
  let validCount = 0
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const i = y * pw + x
      if (!rawValid[i]) continue
      let ok = 1
      for (let dy = -1; dy <= 1 && ok; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= ph) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx
          if (nx < 0 || nx >= pw) continue
          if (!rawValid[ny * pw + nx]) { ok = 0; break }
        }
      }
      if (ok) { valid[i] = 1; validCount++ }
    }
  }
  return { pw, ph, rgb: orig, valid: validCount > 0 ? valid : rawValid }
}

function boxBlur3(src, w, h, r) {
  const tmp = new Float32Array(src.length)
  const dst = new Float32Array(src.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r)
      const n = x1 - x0 + 1
      let r0 = 0, g0 = 0, b0 = 0
      for (let k = x0; k <= x1; k++) {
        const i = (y * w + k) * 3
        r0 += src[i]; g0 += src[i + 1]; b0 += src[i + 2]
      }
      const o = (y * w + x) * 3
      tmp[o] = r0 / n; tmp[o + 1] = g0 / n; tmp[o + 2] = b0 / n
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r)
      const n = y1 - y0 + 1
      let r0 = 0, g0 = 0, b0 = 0
      for (let k = y0; k <= y1; k++) {
        const i = (k * w + x) * 3
        r0 += tmp[i]; g0 += tmp[i + 1]; b0 += tmp[i + 2]
      }
      const o = (y * w + x) * 3
      dst[o] = r0 / n; dst[o + 1] = g0 / n; dst[o + 2] = b0 / n
    }
  }
  return dst
}

function normBlur3(val, wgt, w, h, r) {
  const tV = new Float32Array(val.length), tW = new Float32Array(wgt.length)
  const dV = new Float32Array(val.length), dW = new Float32Array(wgt.length)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r)
      let r0 = 0, g0 = 0, b0 = 0, ws = 0
      for (let k = x0; k <= x1; k++) {
        const idx = y * w + k, wk = wgt[idx]
        if (wk > 0) {
          const i = idx * 3
          r0 += val[i] * wk; g0 += val[i + 1] * wk; b0 += val[i + 2] * wk
          ws += wk
        }
      }
      const idx = y * w + x
      tW[idx] = ws
      if (ws > 0) { tV[idx * 3] = r0 / ws; tV[idx * 3 + 1] = g0 / ws; tV[idx * 3 + 2] = b0 / ws }
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r)
      let r0 = 0, g0 = 0, b0 = 0, ws = 0
      for (let k = y0; k <= y1; k++) {
        const idx = k * w + x, wk = tW[idx]
        if (wk > 0) {
          const i = idx * 3
          r0 += tV[i] * wk; g0 += tV[i + 1] * wk; b0 += tV[i + 2] * wk
          ws += wk
        }
      }
      const idx = y * w + x
      dW[idx] = ws
      if (ws > 0) { dV[idx * 3] = r0 / ws; dV[idx * 3 + 1] = g0 / ws; dV[idx * 3 + 2] = b0 / ws }
    }
  }
  return { val: dV, wgt: dW }
}

// Low-frequency seam-anchored color match for outpaint outputs whose unmasked
// region drifted through VAE encode/decode (e.g. rotated corners or non-Stitch
// workflows). No-op when the unmasked region already matches the original.
function matchOutpaintColor(genData, w, h, channels, ref) {
  if (!ref || !genData || (channels !== 3 && channels !== 4)) return genData
  const { pw, ph, rgb: orig, valid } = ref
  const sum = new Float32Array(pw * ph * 3)
  const cnt = new Uint32Array(pw * ph)
  const step = Math.max(1, Math.floor(Math.min(w, h) / 512))

  for (let y = 0; y < h; y += step) {
    const py = Math.min(ph - 1, Math.floor(y * ph / h))
    for (let x = 0; x < w; x += step) {
      const px = Math.min(pw - 1, Math.floor(x * pw / w))
      const pIdx = py * pw + px
      if (!valid[pIdx]) continue
      const i = (y * w + x) * channels
      const p3 = pIdx * 3
      sum[p3] += genData[i]
      sum[p3 + 1] += genData[i + 1]
      sum[p3 + 2] += genData[i + 2]
      cnt[pIdx]++
    }
  }

  const delta = new Float32Array(pw * ph * 3)
  const wgt = new Float32Array(pw * ph)
  let meanAbs = 0, vCnt = 0
  for (let i = 0; i < pw * ph; i++) {
    if (valid[i] && cnt[i] > 0) {
      wgt[i] = 1
      for (let c = 0; c < 3; c++) {
        const d = Math.max(-40, Math.min(40, orig[i * 3 + c] - sum[i * 3 + c] / cnt[i]))
        delta[i * 3 + c] = d
        meanAbs += Math.abs(d)
      }
      vCnt++
    }
  }
  if (!vCnt || meanAbs / (vCnt * 3) < 0.25) return genData

  const rSmooth = Math.max(2, Math.round(Math.min(pw, ph) * 0.04))
  const curV = delta
  const curW = wgt
  for (let p = 0; p < 2; p++) {
    const res = normBlur3(curV, curW, pw, ph, rSmooth)
    for (let i = 0; i < pw * ph; i++) {
      if (valid[i] && cnt[i] > 0) {
        curV[i * 3] = res.val[i * 3]
        curV[i * 3 + 1] = res.val[i * 3 + 1]
        curV[i * 3 + 2] = res.val[i * 3 + 2]
        curW[i] = 1
      } else {
        curV[i * 3] = curV[i * 3 + 1] = curV[i * 3 + 2] = 0
        curW[i] = 0
      }
    }
  }

  const filledV = new Float32Array(curV)
  const filledW = new Float32Array(curW)
  for (const r of [2, 4, 8, 16, 32, 64, 128]) {
    let missing = false
    for (let i = 0; i < pw * ph; i++) {
      if (filledW[i] === 0) { missing = true; break }
    }
    if (!missing) break
    const res = normBlur3(filledV, filledW, pw, ph, r)
    for (let i = 0; i < pw * ph; i++) {
      if (filledW[i] === 0 && res.wgt[i] > 0) {
        filledV[i * 3] = res.val[i * 3]
        filledV[i * 3 + 1] = res.val[i * 3 + 1]
        filledV[i * 3 + 2] = res.val[i * 3 + 2]
        filledW[i] = 1
      }
    }
  }

  const rFinal = Math.max(2, Math.round(rSmooth / 2))
  const field = boxBlur3(boxBlur3(filledV, pw, ph, rFinal), pw, ph, rFinal)

  const out = new Uint8Array(genData.length)
  const rx = pw / w, ry = ph / h
  for (let y = 0; y < h; y++) {
    const sy = Math.min(ph - 1, Math.max(0, (y + 0.5) * ry - 0.5))
    const y0 = Math.floor(sy), y1 = Math.min(ph - 1, y0 + 1), fy = sy - y0
    const fy0 = 1 - fy
    for (let x = 0; x < w; x++) {
      const sx = Math.min(pw - 1, Math.max(0, (x + 0.5) * rx - 0.5))
      const x0 = Math.floor(sx), x1 = Math.min(pw - 1, x0 + 1), fx = sx - x0
      const fx0 = 1 - fx
      const i00 = (y0 * pw + x0) * 3, i10 = (y0 * pw + x1) * 3
      const i01 = (y1 * pw + x0) * 3, i11 = (y1 * pw + x1) * 3
      const di = (y * w + x) * channels
      for (let c = 0; c < 3; c++) {
        const d = (field[i00 + c] * fx0 + field[i10 + c] * fx) * fy0 + (field[i01 + c] * fx0 + field[i11 + c] * fx) * fy
        const v = Math.round(genData[di + c] + d)
        out[di + c] = v < 0 ? 0 : (v > 255 ? 255 : v)
      }
      if (channels === 4) out[di + 3] = genData[di + 3]
    }
  }
  return out
}

function prepare(data, w, h, n, mode, selection) {
  if (mode === 'txt2img') {
    return { mode, rgb: null, width: w, height: h, w, h, mask: null, straight: false, pad: { left: 0, top: 0, right: 0, bottom: 0 }, colorRef: null }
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

  let colorRef = null
  if (straight && mask) {
    const start = l ? l + 64 : 0, end = r ? w - r - 64 : w
    const topEnd = t ? t + 64 : 0, botStart = b ? h - b - 64 : h
    if (end > start && botStart > topEnd) {
      // Smooth 16px transition along the inner 64px boundary so non-Stitch workflows never show a hard edge.
      const ramp = 16
      for (let y = 0; y < h; y++) {
        const row = y * w
        for (let x = 0; x < w; x++) {
          let v = 0
          if (l) {
            const d = x - (l + 64 - ramp)
            v = Math.max(v, d <= 0 ? 255 : (d < ramp ? Math.round(255 * (ramp - d) / ramp) : 0))
          }
          if (r) {
            const d = (w - r - 64 + ramp) - x
            v = Math.max(v, d <= 0 ? 255 : (d < ramp ? Math.round(255 * (ramp - d) / ramp) : 0))
          }
          if (t) {
            const d = y - (t + 64 - ramp)
            v = Math.max(v, d <= 0 ? 255 : (d < ramp ? Math.round(255 * (ramp - d) / ramp) : 0))
          }
          if (b) {
            const d = (h - b - 64 + ramp) - y
            v = Math.max(v, d <= 0 ? 255 : (d < ramp ? Math.round(255 * (ramp - d) / ramp) : 0))
          }
          mask[row + x] = v
        }
      }
    } else {
      mask.fill(255)
    }
    colorRef = buildColorRef(data, n, mask, w, h)
  } else if (mode === 'outpaint' && mask) {
    soften(mask, w, h)
    colorRef = buildColorRef(data, n, mask, w, h)
  }

  return { mode, rgb, width, height, w, h, mask, straight, pad: { left: l, top: t, right: r, bottom: b }, colorRef }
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

module.exports = { prepare, raster, resizeRGB, buildColorRef, matchOutpaintColor, featherMask }
