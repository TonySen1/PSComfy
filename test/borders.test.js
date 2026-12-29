const test = require('node:test')
const assert = require('node:assert/strict')
const { detectSolidBorders, detectRotatedSolidCorners, prepare } = require('../src/pixels')

const w = 64, h = 48
function image(color, n = 3) {
  const data = new Uint8Array(w * h * n)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * n
      const v = color(x, y)
      data.set(Array.isArray(v) ? v : [v, v, v], i)
      if (n === 4) data[i + 3] = 255
    }
  }
  return data
}

test('solid borders require shared colors, four pixels depth and real interior', () => {
  const detect = fn => detectSolidBorders(image(fn), w, h, 3)
  const content = (x, y) => 30 + (x + y) % 120
  for (const depth of [1, 2, 3]) assert.equal(detect((x, y) => x < depth ? 255 : content(x, y)), null)
  assert.deepEqual(detect((x, y) => y < 4 ? 255 : content(x, y)), { left: 0, top: 4, right: 0, bottom: 0 })
  assert.deepEqual(detect((x, y) => x >= 58 ? [30, 5, 180] : content(x, y)), { left: 0, top: 0, right: 6, bottom: 0 })
  assert.equal(detect((x, y) => y < 4 ? 255 : y >= 40 ? 0 : content(x, y)), null)
  assert.equal(detect(() => 255), null)
  assert.equal(detect((x, y) => x < 61 ? 255 : content(x, y)), null)
  assert.equal(detect((x, y) => x < 8 && y !== 15 ? 255 : content(x, y)), null)
})

test('locked white borders are cropped or mirrored and excluded from color reference', () => {
  for (const n of [3, 4]) {
    const data = image((x, y) => x < 8 || x >= 58 || y < 5 || y >= 44 ? 255 : 60, n)
    for (const external of [false, true]) {
      const task = prepare(data, w, h, n, 'outpaint', null, external)
      assert.equal(task.straight, true)
      assert.ok(task.rgb.every(v => v >= 56 && v <= 64))
      assert.ok(task.colorRef.valid.some(Boolean))
      assert.ok(task.colorRef.rgb.every(v => v === 0 || v === 60))
      if (external) {
        assert.equal(task.width, w)
        assert.equal(task.uploadMask[0], 255)
        assert.equal(task.uploadMask[20 * w + 20], 0)
      } else {
        assert.deepEqual(task.pad, { left: 8, top: 5, right: 6, bottom: 4 })
        assert.equal(task.width, 50)
        assert.equal(task.height, 39)
      }
    }
  }
})

test('only recorded rotation floods connected white corners, preserving isolated white detail', () => {
  const data = image((x, y) => Math.min(x, w - 1 - x) + Math.min(y, h - 1 - y) < 9 ||
    (x === 32 && y === 24) ? 255 : 50)
  const mask = detectRotatedSolidCorners(data, w, h, 3)
  assert.equal(mask.filter(Boolean).length, 180)
  assert.equal(mask[24 * w + 32], 0)
  assert.throws(() => prepare(data, w, h, 3, 'outpaint'), /未检测到扩图区域/)
  const task = prepare(data, w, h, 3, 'outpaint', null, false, { rotated: true })
  assert.equal(task.straight, false)
  assert.ok(task.rgb[0] < 60)
  assert.equal(task.mask[0], 255)
  assert.equal(detectRotatedSolidCorners(image(() => 255), w, h, 3), null)
  assert.equal(detectRotatedSolidCorners(image((x, y) => (x === 0 || x === w - 1) && (y === 0 || y === h - 1) ? 255 : 0), w, h, 3), null)
})

test('transparent pixels take priority over a conflicting crop record', () => {
  const data = image(() => 80, 4)
  for (let x = 0; x < w; x++) data[x * 4 + 3] = 0
  assert.equal(detectSolidBorders(data, w, h, 4), null)
  const task = prepare(data, w, h, 4, 'outpaint', null, false, { rotated: true })
  assert.deepEqual(task.pad, { left: 0, top: 1, right: 0, bottom: 0 })
})

test('a left-only crop record recovers the missing white right edge in both workflows', () => {
  const detected = { left: 7, right: 0, top: 0, bottom: 0 }
  for (const n of [3, 4]) {
    const data = image(x => x < 7 || x >= w - 11 ? 255 : 75, n)
    const task = prepare(data, w, h, n, 'outpaint', null, false, detected)
    assert.deepEqual(task.pad, { ...detected, right: 11 })
    assert.equal(task.width, w - 18)
    assert.ok(task.rgb.every(v => v === 75))
    const external = prepare(data, w, h, n, 'outpaint', null, true, detected)
    assert.ok(external.rgb.every(v => v >= 71 && v <= 79))
    for (const mask of [task.mask, external.uploadMask]) {
      for (let y = 0; y < h; y++) {
        assert.equal(mask[y * w + 6], 255)
        assert.equal(mask[y * w + w - 11], 255)
        assert.equal(mask[y * w + 32], 0)
      }
    }
    assert.equal(detected.right, 0)
  }
})

test('nonuniform snow and sky edges do not enlarge a recorded left margin', () => {
  const detected = { left: 6, right: 0, top: 0, bottom: 0 }
  const data = image((x, y) => x < 6 || ((y < 9 || y >= h - 10) && x !== 25) ? 255 : 80)
  assert.deepEqual(prepare(data, w, h, 3, 'outpaint', null, false, detected).pad, detected)
})

test('solid color detection fills a missing bottom without widening the recorded edge', () => {
  const detected = { left: 0, right: 0, top: 4, bottom: 0 }
  const data = image((x, y) => y < 6 || y >= h - 7 ? [20, 70, 135] : 80)
  assert.deepEqual(prepare(data, w, h, 3, 'outpaint', null, false, detected).pad, { ...detected, bottom: 7 })
})
