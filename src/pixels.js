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

// Keep the uploaded selection untouched. Limit the softened result to its support.
function blurSelection(mask, w, h, radius) {
  const tmp = new Uint8Array(mask.length), out = new Uint8Array(mask.length)
  for (const [src, dst, size, lines, stride, pitch] of [[mask, tmp, w, h, 1, w], [tmp, out, h, w, w, 1]]) {
    for (let line = 0; line < lines; line++) {
      const base = line * pitch
      let sum = 0
      for (let i = -radius; i < size; i++) {
        if (i + radius < size) sum += src[base + (i + radius) * stride]
        if (i > radius) sum -= src[base + (i - radius - 1) * stride]
        if (i >= 0) dst[base + i * stride] = Math.round(sum / (1 + Math.min(i, radius) + Math.min(size - i - 1, radius)))
      }
    }
  }
  for (let i = 0; i < mask.length; i++) out[i] = Math.min(mask[i], out[i])
  return out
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
  const anchors = validCount > 0 ? valid : rawValid
  // Keep a bounded full-resolution sample for translation, even on large canvases.
  const samples = []
  const stride = Math.max(1, Math.ceil(Math.sqrt(w * h / 4096)))
  for (let y = 2; y < h - 2; y += stride) {
    for (let x = 2; x < w - 2; x += stride) {
      const k = y * w + x
      if (!mask[k] && anchors[Math.floor(y * ph / h) * pw + Math.floor(x * pw / w)]) {
        samples.push(k, luminance(data, k * n))
      }
    }
  }
  return { pw, ph, rgb: orig, valid: anchors, samples }
}

function luminance(data, i) {
  return (data[i] + 2 * data[i + 1] + data[i + 2]) / 4
}

function registerOverlap(data, w, h, channels, ref) {
  const samples = ref?.samples
  if (!samples || samples.length < 64) return data
  // Compare variance of residuals, ignoring a constant exposure shift.
  function score(offset) {
    let sum = 0, sq = 0
    for (let i = 0; i < samples.length; i += 2) {
      const d = luminance(data, (samples[i] + offset) * channels) - samples[i + 1]
      sum += d
      sq += d * d
    }
    return sq - sum * sum / (samples.length / 2)
  }
  const base = score(0)
  let best = base, dx = 0, dy = 0
  if (base < samples.length) return data
  for (let y = -2; y <= 2; y++) {
    for (let x = -2; x <= 2; x++) {
      const v = score(y * w + x)
      if (v < best) { best = v; dx = x; dy = y }
    }
  }
  if (best >= base * 0.8) return data
  const out = new Uint8Array(data.length)
  for (let y = 0; y < h; y++) {
    const row = Math.max(0, Math.min(h - 1, y + dy)) * w
    for (let x = 0; x < w; x++) {
      const src = (row + Math.max(0, Math.min(w - 1, x + dx))) * channels
      for (let c = 0; c < channels; c++) out[(y * w + x) * channels + c] = data[src + c]
    }
  }
  return out
}

// Joint bilateral interpolation on a sparse pyramid. Only missing cells
// propagate after the initial smoothing, so distant colors cannot overwrite anchors.
function interpolateField(delta, known, guide, pw, ph) {
  const dist = new Float32Array(known.length)
  for (const step of [1, 1, 2, 4, 8, 16, 32, 64, 128]) {
    const next = delta.slice(), ready = known.slice()
    for (let i = 0; i < known.length; i++) {
      if (known[i] && step > 1) continue
      const x = i % pw, y = Math.floor(i / pw)
      let total = 0, r = 0, g = 0, b = 0, nearest = Infinity
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const u = x + dx * step, v = y + dy * step
          if (u < 0 || u >= pw || v < 0 || v >= ph) continue
          const j = v * pw + u
          if (!known[j]) continue
          const d2 = dx * dx + dy * dy
          const weight = Math.exp(-d2 / 4 - ((guide[i] - guide[j]) / 28) ** 2)
          nearest = Math.min(nearest, dist[j] + step * Math.sqrt(d2))
          total += weight
          r += weight * delta[j * 3]
          g += weight * delta[j * 3 + 1]
          b += weight * delta[j * 3 + 2]
        }
      }
      if (total < 1e-6) continue
      ready[i] = 1
      dist[i] = nearest
      next[i * 3] = r / total
      next[i * 3 + 1] = g / total
      next[i * 3 + 2] = b / total
    }
    delta = next
    known = ready
    if (known.every(Boolean)) break
  }
  for (let i = 0; i < dist.length; i++) {
    const attenuation = 1 / (1 + (dist[i] / Math.max(12, Math.max(pw, ph) * 0.42)) ** 4)
    for (let c = 0; c < 3; c++) delta[i * 3 + c] *= attenuation
  }
  return delta
}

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
      if (channels === 4 && !genData[(y * w + x) * 4 + 3]) continue
      const i = (y * w + x) * channels
      const p3 = pIdx * 3
      sum[p3] += genData[i]
      sum[p3 + 1] += genData[i + 1]
      sum[p3 + 2] += genData[i + 2]
      cnt[pIdx]++
    }
  }

  const delta = new Float32Array(pw * ph * 3)
  const guide = new Float32Array(cnt.length)
  const known = new Uint8Array(cnt.length)
  const validation = []
  let count = 0, magnitude = 0
  for (let i = 0; i < cnt.length; i++) {
    if (!cnt[i]) continue
    guide[i] = luminance(sum, i * 3) / cnt[i]
    if (!valid[i]) continue
    if (++count % 7 === 0) { validation.push(i); continue }
    known[i] = 1
    for (let c = 0; c < 3; c++) {
      const k = i * 3 + c
      delta[k] = Math.max(-40, Math.min(40, orig[k] - sum[k] / cnt[i]))
      magnitude += Math.abs(delta[k])
    }
  }
  if (!validation.length || magnitude < count * 0.75) return genData
  const field = interpolateField(delta, known, guide, pw, ph)
  // Same sample count, so comparing squared error is equivalent to comparing RMSE.
  let before = 0, after = 0
  for (const i of validation) {
    for (let c = 0; c < 3; c++) {
      const k = i * 3 + c
      const error = orig[k] - sum[k] / cnt[i]
      before += error ** 2
      after += (error - Math.round(field[k])) ** 2
    }
  }
  if (after >= before) return genData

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

// Reflect each gap from the nearer visible run. Empty rows are filled vertically.
function extendEdges(rgb, mask, w, h) {
  const fill = rgb.slice()
  const empty = new Uint8Array(h)
  function reflect(base, length, stride, missing) {
    let i = 0, previous = 0
    while (i < length) {
      const start = i
      while (i < length && missing(i)) i++
      const end = i
      while (i < length && !missing(i)) i++
      if (end - start === length) return false
      for (let x = start; x < end; x++) {
        const left = previous && (end === length || x - start < end - x)
        const span = left ? previous : i - end
        const pos = (left ? x - start : end - 1 - x) % (2 * span)
        const d = Math.min(pos, 2 * span - 1 - pos)
        const src = base + (left ? start - 1 - d : end + d) * stride
        for (let c = 0; c < 3; c++) fill[base + x * stride + c] = fill[src + c]
      }
      previous = i - end
    }
    return true
  }
  for (let y = 0; y < h; y++) empty[y] = !reflect(y * w * 3, w, 3, x => mask[y * w + x] === 255)
  if (empty.some(Boolean)) {
    for (let x = 0; x < w; x++) reflect(x * 3, h, w * 3, y => empty[y])
  }
  const tmp = new Uint8Array(rgb.length)
  const radius = Math.max(1, Math.min(12, Math.round(Math.min(w, h) / 128)))
  function blur(src, dst, size, lines, stride, pitch) {
    for (let line = 0; line < lines; line++) {
      for (let c = 0; c < 3; c++) {
        const base = line * pitch + c
        let sum = 0
        for (let j = 0; j < radius && j < size; j++) sum += src[base + j * stride]
        for (let j = 0; j < size; j++) {
          if (j + radius < size) sum += src[base + (j + radius) * stride]
          if (j > radius) sum -= src[base + (j - radius - 1) * stride]
          dst[base + j * stride] = Math.round(sum / (1 + Math.min(j, radius) + Math.min(size - j - 1, radius)))
        }
      }
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    blur(fill, tmp, w, h, 3, w * 3)
    blur(tmp, fill, h, w, w * 3, 3)
  }
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    const noise = 4 * Math.sin((i % w) / 13) * Math.cos(Math.floor(i / w) / 17)
    for (let c = 0; c < 3; c++) {
      const j = i * 3 + c
      rgb[j] = Math.max(0, Math.min(255, Math.round(rgb[j] + (fill[j] + noise - rgb[j]) * mask[i] / 255)))
    }
  }
}

function opaque(data, n) {
  if (n === 3) return true
  if (n !== 4) return false
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false
  return true
}

function sameColor(data, i, j, tolerance) {
  return Math.abs(data[i] - data[j]) <= tolerance &&
    Math.abs(data[i + 1] - data[j + 1]) <= tolerance &&
    Math.abs(data[i + 2] - data[j + 2]) <= tolerance
}

function detectSolidBorders(data, w, h, n, tolerance = 2) {
  if (w < 4 || h < 4 || !opaque(data, n)) return null
  let color = null
  const pad = { left: 0, top: 0, right: 0, bottom: 0 }
  for (const [side, start, step, stride, length, depth] of [
    ['top', 0, w, 1, w, h], ['bottom', (h - 1) * w, -w, 1, w, h],
    ['left', 0, 1, w, h, w], ['right', w - 1, -1, w, h, w]
  ]) {
    let d = 0
    scan: for (; d < depth; d++) {
      const base = start + d * step
      for (let x = 0; x < length; x++) {
        if (!sameColor(data, start * n, (base + x * stride) * n, tolerance)) break scan
      }
    }
    if (d === depth) return null
    if (d < 4) continue
    if (color !== null && !sameColor(data, color, start * n, tolerance)) return null
    color = start * n
    pad[side] = d
  }
  if (color === null || w - pad.left - pad.right < 4 || h - pad.top - pad.bottom < 4) return null
  return pad
}

function mergeSolidBorders(detected, solid, w, h) {
  if (!detected || !solid) return detected || solid
  // detectSolidBorders already requires uniform full edges sharing one color.
  // Preserve measured nonzero offsets even if the photograph matches the fill.
  const merged = {}
  for (const side of ['left', 'top', 'right', 'bottom']) {
    merged[side] = detected[side] || solid[side]
  }
  if (w - merged.left - merged.right < 4 || h - merged.top - merged.bottom < 4) return detected
  return merged
}

function detectRotatedSolidCorners(data, w, h, n, tolerance = 2) {
  if (!opaque(data, n)) return null
  const size = w * h
  for (const k of [w - 1, size - w, size - 1]) {
    if (!sameColor(data, 0, k * n, tolerance)) return null
  }
  const mask = new Uint8Array(size)
  // Reuse visited slots so even a mostly blank canvas only stores the active frontier.
  let queue = new Uint32Array(Math.min(size, 4096)), head = 0, tail = 0, count = 0
  function visit(k) {
    if (mask[k] || !sameColor(data, 0, k * n, tolerance)) return
    mask[k] = 255
    if (tail === queue.length) {
      if (head >= tail / 2) {
        queue.copyWithin(0, head, tail)
      } else {
        const next = new Uint32Array(Math.min(size, tail * 2))
        next.set(queue.subarray(head, tail))
        queue = next
      }
      tail -= head
      head = 0
    }
    queue[tail++] = k
    count++
  }
  for (let x = 0; x < w; x++) { visit(x); visit(size - w + x) }
  for (let y = 0; y < h; y++) { visit(y * w); visit(y * w + w - 1) }
  while (head < tail) {
    if (count > size * 0.85) return null
    const k = queue[head++]
    if (k % w) visit(k - 1)
    if (k % w !== w - 1) visit(k + 1)
    if (k >= w) visit(k - w)
    if (k < size - w) visit(k + w)
  }
  return count >= 16 ? mask : null
}

function prepare(data, w, h, n, mode, selection, externalMask = false, detectedOutpaint = null) {
  if (mode === 'txt2img') {
    return { mode, rgb: null, width: w, height: h, w, h, mask: null, straight: false, pad: { left: 0, top: 0, right: 0, bottom: 0 }, colorRef: null }
  }
  if (n !== 3 && n !== 4) throw Error('请使用 RGB 文档。')
  let l = 0, t = 0, r = 0, b = 0, straight = false

  let corners = null, transparent = false
  if (mode === 'outpaint') {
    let x0 = w, x1 = -1, y0 = h, y1 = -1, count = 0
    if (n === 4) {
      for (let y = 0, i = 3; y < h; y++) {
        for (let x = 0; x < w; x++, i += 4) {
          if (!data[i]) { transparent = true; continue }
          count++
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
      }
      if (!count) throw Error('画布没有可见内容。')
    }
    if (transparent) {
      if (count === (x1 - x0 + 1) * (y1 - y0 + 1)) {
        l = x0; t = y0; r = w - x1 - 1; b = h - y1 - 1
        straight = true
      }
    } else {
      if (detectedOutpaint?.rotated) {
        corners = detectRotatedSolidCorners(data, w, h, n)
      } else {
        const solid = detectSolidBorders(data, w, h, n)
        const sides = mergeSolidBorders(detectedOutpaint, solid, w, h)
        if (sides) {
          l = sides.left; t = sides.top; r = sides.right; b = sides.bottom
          straight = [l, t, r, b].every(v => Number.isInteger(v) && v >= 0) &&
            l + r < w && t + b < h && l + t + r + b > 0
        }
      }
      if (!straight && !corners) throw Error('未检测到扩图区域，请直接用裁剪工具（C）拉大画布（无需解锁背景层）或保留透明区域。')
    }
    if (Math.max(l, t, r, b) > 8192) throw Error('单边扩图不能超过 8192 像素。')
  } else if (mode === 'inpaint') {
    if (!selection || !selection.some(v => v > 0)) throw Error('请先用套索或选框建立选区。')
  }

  const paddedInput = mode === 'outpaint' && (!straight || externalMask)
  const pad = paddedInput ? { left: 0, top: 0, right: 0, bottom: 0 } : { left: l, top: t, right: r, bottom: b }
  const width = w - pad.left - pad.right, height = h - pad.top - pad.bottom
  const rgb = new Uint8Array(width * height * 3)
  let mask = null
  if (mode === 'inpaint') mask = selection
  else if (mode === 'outpaint') mask = corners || new Uint8Array(w * h)

  for (let y = pad.top, j = 0; y < h - pad.bottom; y++) {
    for (let x = pad.left; x < w - pad.right; x++) {
      const k = y * w + x, i = k * n, a = n === 4 ? data[i + 3] : 255
      if (paddedInput && !corners) {
        const border = x < l || x >= w - r || y < t || y >= h - b
        mask[k] = transparent ? 255 - a : (border ? 255 : 0)
      }
      for (let c = 0; c < 3; c++) {
        rgb[j++] = a === 255 || mode === 'outpaint' ? data[i + c] : Math.round((data[i + c] * a + 255 * (255 - a)) / 255)
      }
    }
  }

  let uploadMask = null
  if (paddedInput) {
    extendEdges(rgb, mask, w, h)
    if (straight) uploadMask = mask.slice()
    else soften(mask, w, h)
  }
  if (straight) {
    const radius = Math.min(64, Math.floor(Math.min(w - l - r, h - t - b) / 4))
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.min(l ? x - l : Infinity, r ? w - r - 1 - x : Infinity,
          t ? y - t : Infinity, b ? h - b - 1 - y : Infinity)
        mask[y * w + x] = d < 0 ? 255 : d >= radius ? 0 : Math.round(127.5 * (1 + Math.cos(Math.PI * d / radius)))
      }
    }
  }
  const colorRef = mode === 'outpaint' ? buildColorRef(data, n, mask, w, h) : null
  return { mode, rgb, width, height, w, h, mask, uploadMask, straight, pad, colorRef }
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
      if (channels === 4) {
        const a = data[i00 + 3] * (1 - fx) * (1 - fy), b = data[i10 + 3] * fx * (1 - fy)
        const d = data[i01 + 3] * (1 - fx) * fy, e = data[i11 + 3] * fx * fy
        const alpha = a + b + d + e
        out[dstIdx + 3] = Math.round(alpha)
        if (alpha) for (let c = 0; c < 3; c++) {
          out[dstIdx + c] = Math.round((data[i00 + c] * a + data[i10 + c] * b + data[i01 + c] * d + data[i11 + c] * e) / alpha)
        }
        continue
      }
      for (let c = 0; c < channels; c++) {
        const top = data[i00 + c] * (1 - fx) + data[i10 + c] * fx
        const bot = data[i01 + c] * (1 - fx) + data[i11 + c] * fx
        out[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy)
      }
    }
  }
  return out
}

module.exports = { detectSolidBorders, detectRotatedSolidCorners, blurSelection, registerOverlap, prepare, raster, resizeRGB, buildColorRef, matchOutpaintColor, featherMask }
