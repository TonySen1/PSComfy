const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const { prepare, raster, resizeRGB, buildColorRef, matchOutpaintColor, featherMask } = require('../src/pixels')

test('prepare handles outpaint straight borders and txt2img', () => {
  const rgba = new Uint8Array(4 * 4 * 4).fill(255)
  for (let x = 0; x < 4; x++) rgba[x * 4 + 3] = 0
  const out = prepare(rgba, 4, 4, 4, 'outpaint', null)
  assert.equal(out.straight, true)
  assert.deepEqual(out.pad, { left: 0, top: 1, right: 0, bottom: 0 })
  assert.equal(out.width, 4)
  assert.equal(out.height, 3)

  const txt = prepare(null, 512, 512, 3, 'txt2img', null)
  assert.equal(txt.rgb, null)
  assert.equal(txt.mask, null)
  assert.equal(txt.colorRef, null)
  assert.equal(txt.w, 512)
})

test('raster and resizeRGB produce expected dimensions', () => {
  const small = new Uint8Array([10, 20, 30, 40])
  const padded = raster(small, 4, 4, 1, 2, 2, { left: 1, top: 1 })
  assert.equal(padded.length, 16)
  assert.equal(padded[1 * 4 + 1], 10)
  assert.equal(padded[2 * 4 + 2], 40)

  const src = new Uint8Array(2 * 2 * 3).fill(100)
  const dst = resizeRGB(src, 2, 2, 3, 6, 4)
  assert.equal(dst.length, 6 * 4 * 3)
  assert.equal(dst[0], 100)
})

test('matchOutpaintColor corrects VAE color drift on rotated outpaint and skips exact matches', () => {
  const w = 128, h = 128
  const rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const corner = (x + y < 28) || ((w - 1 - x) + (h - 1 - y) < 28)
      rgba[i] = 180
      rgba[i + 1] = 190
      rgba[i + 2] = 200
      rgba[i + 3] = corner ? 0 : 255
    }
  }
  const prep = prepare(rgba, w, h, 4, 'outpaint', null)
  assert.equal(prep.straight, false)
  assert.ok(prep.colorRef)

  // Exact match (e.g. stitched output): early-out returns identical buffer reference
  const exact = new Uint8Array(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    exact[i * 3] = 180; exact[i * 3 + 1] = 190; exact[i * 3 + 2] = 200
  }
  assert.equal(matchOutpaintColor(exact, w, h, 3, prep.colorRef), exact)

  // Simulated VAE warm/dark shift (-6, -10, -14) across the whole generated canvas
  const drifted = new Uint8Array(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    drifted[i * 3] = 174; drifted[i * 3 + 1] = 180; drifted[i * 3 + 2] = 186
  }
  const fixed = matchOutpaintColor(drifted, w, h, 3, prep.colorRef)
  assert.notEqual(fixed, drifted)
  // Corner (0, 0) was masked out in original, yet should be corrected back to (180, 190, 200)
  assert.ok(Math.abs(fixed[0] - 180) <= 1, `R=${fixed[0]}`)
  assert.ok(Math.abs(fixed[1] - 190) <= 1, `G=${fixed[1]}`)
  assert.ok(Math.abs(fixed[2] - 200) <= 1, `B=${fixed[2]}`)
  // Input buffer was not mutated (idempotent retry)
  assert.equal(drifted[0], 174)
})

test('featherMask preserves all 255 transparent pixels while smoothly feathering inward', () => {
  const w = 100, h = 100
  const mask = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < 20; x++) mask[y * w + x] = 255
  }
  const feathered = featherMask(mask, w, h, 10)
  // Every originally 255 pixel stays strictly 255 (no transparency bleed)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < 20; x++) {
      assert.equal(feathered[y * w + x], 255)
    }
  }
  // Smooth transition inside original region (x between 21 and 39)
  assert.ok(feathered[50 * w + 30] > 0 && feathered[50 * w + 30] < 255)
  // Far interior stays 0
  assert.equal(feathered[50 * w + 80], 0)
  // Original mask untouched
  assert.equal(mask[50 * w + 30], 0)
})

test('straight outpaint mask has smooth 16px ramp inside 64px border', () => {
  const w = 240, h = 240
  const rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      rgba[i] = 120; rgba[i + 1] = 130; rgba[i + 2] = 140
      rgba[i + 3] = x < 40 ? 0 : 255
    }
  }
  const out = prepare(rgba, w, h, 4, 'outpaint', null)
  assert.equal(out.straight, true)
  assert.equal(out.pad.left, 40)
  assert.equal(out.mask[120 * w + 20], 255) // padded area
  assert.equal(out.mask[120 * w + 88], 255) // l + 48
  assert.ok(out.mask[120 * w + 96] > 0 && out.mask[120 * w + 96] < 255) // l + 56 mid-ramp
  assert.equal(out.mask[120 * w + 104], 0) // l + 64 interior
  assert.ok(out.colorRef)
})

test('host capture/receive preserves wide-gamut native colorProfile instead of forcing sRGB', async () => {
  const calls = { getPixels: null, createBuf: [] }
  const fakeDoc = {
    id: 1,
    width: 4,
    height: 4,
    mode: 'RGB',
    bitsPerChannel: 16,
    colorProfileName: 'Adobe RGB (1998)',
    layers: [{ id: 10 }],
    async createLayer() { return { id: 11, async move() {} } }
  }
  const fakePs = {
    app: { activeDocument: fakeDoc },
    constants: {
      DocumentMode: { RGB: 'RGB' },
      BitsPerChannelType: { THIRTYTWO: 32 },
      ElementPlacement: { PLACEBEFORE: 'before' }
    },
    core: {
      async executeAsModal(fn) {
        return fn({
          hostControl: {
            async suspendHistory() { return 'h1' },
            async resumeHistory() {}
          }
        })
      }
    },
    imaging: {
      async getPixels(opts) {
        calls.getPixels = opts
        return {
          sourceBounds: { left: 0, top: 0, right: 4, bottom: 4 },
          imageData: {
            width: 4,
            height: 4,
            components: 3,
            componentSize: 8,
            colorProfile: 'Adobe RGB (1998) (Linear RGB Profile)',
            async getData() { return new Uint8Array(4 * 4 * 3).fill(120) },
            dispose() {}
          }
        }
      },
      async createImageDataFromBuffer(_buf, opts) {
        calls.createBuf.push(opts)
        return { dispose() {} }
      },
      async putPixels() {},
      async putLayerMask() {}
    }
  }

  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'photoshop') return fakePs
    return origLoad.apply(this, arguments)
  }
  try {
    delete require.cache[require.resolve('../src/host')]
    const { capture, receive, normalizeColorProfile } = require('../src/host')
    assert.equal(normalizeColorProfile('Adobe RGB (1998) (Linear RGB Profile)'), 'Adobe RGB (1998)')
    assert.equal(normalizeColorProfile('None'), '')
    assert.equal(normalizeColorProfile(''), '')

    const task = await capture('canvas')
    assert.equal(calls.getPixels.colorProfile, undefined)
    assert.equal(task.colorProfile, 'Adobe RGB (1998)')

    await receive({
      ...task,
      name: 'test',
      result: { width: 4, height: 4, channels: 3, data: new Uint8Array(4 * 4 * 3).fill(120) }
    })
    assert.equal(calls.createBuf[0].colorProfile, 'Adobe RGB (1998)')
  } finally {
    Module._load = origLoad
    delete require.cache[require.resolve('../src/host')]
  }
})
