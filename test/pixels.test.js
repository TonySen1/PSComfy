const test = require('node:test')
const assert = require('node:assert/strict')
const { prepare, raster, resizeRGB } = require('../src/pixels')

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
