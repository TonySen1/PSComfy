const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const { prepare, resizeRGB, registerOverlap, buildColorRef, matchOutpaintColor, blurSelection } = require('../src/pixels')
const { applyModelOverrides, validateWorkflow, buildPromptGraph } = require('../src/workflow')
const { needsMask, cancelPrompt, ping } = require('../src/network')

test('tiny straight expansions preserve core and unexpanded sides', () => {
  for (const size of [1, 2, 4, 32, 64, 128]) {
    const w = size + 2
    const rgba = new Uint8Array(w * size * 4).fill(255)
    for (let y = 0; y < size; y++) rgba[(y * w) * 4 + 3] = rgba[(y * w + w - 1) * 4 + 3] = 0
    const { mask } = prepare(rgba, w, size, 4, 'outpaint')
    assert.equal(mask[0], 255)
    for (let y = 0; y < size; y++) assert.equal(mask[y * w + Math.floor(w / 2)], 0)
    if (size >= 32) assert.equal(mask[1 + size / 8], 128)
    const external = prepare(rgba, w, size, 4, 'outpaint', null, true)
    assert.deepEqual(external.mask, mask)
    assert.equal(external.uploadMask[1], 0)
    assert.equal(external.uploadMask[0], 255)
  }
})

test('mirror extension blurs reflected stripes, fills empty rows and retains visible pixels', () => {
  const rgba = new Uint8Array(32 * 16 * 4)
  for (let y = 1; y < 16; y++) {
    for (let x = 12; x < 32; x++) rgba.set([x < 17 ? 200 : 80, 30, 50, 255], (y * 32 + x) * 4)
  }
  const { rgb, straight } = prepare(rgba, 32, 16, 4, 'outpaint', null, true)
  assert.equal(straight, true)
  assert.ok(rgb[0] < 90 && rgb[10 * 3] > 190)
  assert.ok(rgb[7 * 3] > 100 && rgb[7 * 3] < 190)
  assert.deepEqual([...rgb.slice(132, 135)], [200, 30, 50])
})

test('RGBA resampling excludes hidden color and keeps alpha', () => {
  const rgb = resizeRGB(Uint8Array.of(255, 0, 0, 0, 0, 0, 255, 255), 2, 1, 4, 3, 1)
  assert.deepEqual([...rgb.slice(4, 8)], [0, 0, 255, 128])
})

test('overlap registration resolves integer offsets even with exposure drift', () => {
  const w = 48, h = 32
  const data = Uint8Array.from({ length: w * h * 3 }, (_, i) => (Math.floor(i / 3) ** 2 % 221))
  const ref = buildColorRef(data, 3, new Uint8Array(w * h), w, h)
  const shifted = new Uint8Array(data.length)
  shifted.set(data.subarray(0, data.length - 3).map(v => v + 7), 3)
  const aligned = registerOverlap(shifted, w, h, 3, ref)
  assert.equal(aligned[300], data[300] + 7)
  assert.equal(registerOverlap(data, w, h, 3, ref), data)
})

test('bilateral corrections stay on their own side of a luminance edge and reject worse validation RMSE', () => {
  const w = 32, h = 16
  const mask = new Uint8Array(w * h)
  const orig = Uint8Array.from({ length: mask.length * 3 }, (_, i) => i % 96 < 48 ? 20 : 230)
  const gen = orig.map(v => v === 20 ? 40 : 210)
  const fixed = matchOutpaintColor(gen, w, h, 3, buildColorRef(orig, 3, mask, w, h))
  assert.equal(fixed[45], 20)
  assert.equal(fixed[48], 230)
  const flat = gen.map(() => 120)
  const conflicting = flat.map((v, i) => Math.floor(i / 3) % 7 === 6 ? 110 : 130)
  assert.equal(matchOutpaintColor(flat, w, h, 3, buildColorRef(conflicting, 3, mask, w, h)), flat)
})

test('mapped straight masks, rotation fallback and unmapped masks are distinct', () => {
  const task = { mode: 'outpaint', straight: true, mask: Uint8Array.of(255) }
  assert.equal(needsMask(task), false)
  assert.equal(needsMask({ ...task, maskMapped: true }), true)
  assert.equal(needsMask({ ...task, straight: false }), true)
  assert.equal(needsMask({ ...task, mode: 'inpaint', straight: false }), false)
})

test('object_info failure is unchecked and model replacements leave the source graph intact', async t => {
  t.mock.method(global, 'fetch', async url => {
    if (url.endsWith('/object_info')) throw Error('offline')
    return { ok: true, json: async () => ({ system: {} }) }
  })
  const graph = { 1: { class_type: 'Loader', inputs: { ckpt_name: 'old' } } }
  const status = validateWorkflow(graph, (await ping('localhost')).objectInfo)
  assert.equal(status.ok, false)
  assert.equal(status.unchecked, true)
  const info = { Loader: { input: { required: { ckpt_name: [['new']] } } } }
  assert.deepEqual(validateWorkflow(graph, info).missingModels[0].choices, ['new'])
  const wf = applyModelOverrides({ graph }, { 1: { ckpt_name: 'new' } })
  assert.equal(validateWorkflow(wf.graph, info).ok, true)
  assert.equal(buildPromptGraph(wf, {}, info)[1].inputs.ckpt_name, 'new')
  assert.equal(graph[1].inputs.ckpt_name, 'old')
})

test('cancel only the matching prompt, including a pending-to-running race', async t => {
  const posts = []
  let pending = true, running = 'other', race = false
  t.mock.method(global, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      posts.push([url.split('/').pop(), JSON.parse(options.body)])
      if (race) { pending = false; running = 'ours' }
    }
    return { ok: true, json: async () => ({ queue_pending: pending ? [[1, 'ours']] : [], queue_running: [[2, running]] }) }
  })
  await cancelPrompt('localhost', 'ours')
  assert.deepEqual(posts, [['queue', { delete: ['ours'] }]])
  pending = false
  await cancelPrompt('localhost', 'ours')
  assert.equal(posts.length, 1)
  running = 'ours'
  await cancelPrompt('localhost', 'ours')
  assert.deepEqual(posts[1], ['interrupt', { prompt_id: 'ours' }])
  pending = race = true
  running = 'other'
  await cancelPrompt('localhost', 'ours')
  assert.deepEqual(posts.slice(2), posts.slice(0, 2))
})

function mockHost(t) {
  const events = [], buffers = [], requests = []
  const doc = {
    id: 7, mode: 'RGB', bitsPerChannel: 16, width: 96, height: 80, colorProfileName: 'Display P3',
    selection: { bounds: { left: 44, top: 36, right: 52, bottom: 44 } },
    layers: [{ id: 9 }], async createLayer() { events.push('layer'); return this.layers[0] }
  }
  const ps = {
    app: { activeDocument: doc },
    constants: { DocumentMode: { RGB: 'RGB' }, BitsPerChannelType: { SIXTEEN: 16, THIRTYTWO: 32 } },
    core: { executeAsModal: fn => fn({ hostControl: {
      suspendHistory() { events.push('begin'); return 42 },
      resumeHistory(id, ok) { assert.equal(id, 42); events.push(ok ? 'commit' : 'rollback') }
    } }) },
    action: { async batchPlay([op]) {
      assert.equal(op._obj, 'crop')
      assert.equal(op.delete, false)
      events.push('crop')
      doc.width = op.to.right._value - op.to.left._value
      doc.height = op.to.bottom._value - op.to.top._value
      return [{}]
    } },
    imaging: {
      async getSelection() {
        return { sourceBounds: doc.selection.bounds, imageData: {
          width: 8, height: 8, components: 1, componentSize: 8, dispose() {},
          getData: () => Uint8Array.from({ length: 64 }, (_, i) => i % 2 ? 255 : 0)
        } }
      },
      async getPixels(opts) {
        requests.push(opts)
        const { left, top, right, bottom } = opts.sourceBounds
        const width = right - left, height = bottom - top
        return { sourceBounds: opts.sourceBounds, imageData: {
          width, height, components: 3, componentSize: 16, dispose() {},
          getData(o) {
            assert.equal(o.fullRange, true)
            return new Uint16Array(width * height * 3).fill(32768)
          }
        } }
      },
      createImageDataFromBuffer(data, opts) { buffers.push({ data, opts }); return { dispose() {} } },
      putPixels(o) { events.push('pixels'); requests.push(o) },
      putLayerMask(o) { events.push('mask'); requests.push(o) }
    }
  }
  const original = Module._load
  const mock = t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'photoshop' ? ps : original.call(this, name, ...args)
  })
  delete require.cache[require.resolve('../src/host')]
  const host = require('../src/host')
  mock.mock.restore()
  return { host, doc, ps, events, buffers, requests }
}

function result(task) {
  return { ...task, result: { width: task.w, height: task.h, data: new Uint8Array(task.w * task.h * 3), channels: 3 } }
}

test('crop is aligned and clipped, selection and returned pixels share document offsets', async t => {
  const { host, requests, buffers } = mockHost(t)
  const task = await host.capture('inpaint')
  assert.deepEqual(requests[0].sourceBounds, { left: 40, top: 32, right: 56, bottom: 48 })
  assert.equal(task.rgb[0], 128)
  assert.equal(task.colorProfile, 'Display P3')
  assert.equal(task.mask[4 * 16 + 4], 0)
  assert.equal(task.mask[4 * 16 + 5], 255)
  assert.equal(blurSelection(task.mask, 16, 16, 2)[4 * 16 + 4], 0)
  await host.receive(result(task))
  assert.equal(buffers[1].data, task.mask)
  for (const o of requests.slice(1)) assert.deepEqual(o.targetBounds, { left: 40, top: 32 })
  assert.deepEqual(host.cropBounds({ left: -1, top: -5, right: 95, bottom: 81 }, 95, 79),
    { left: 0, top: 0, right: 95, bottom: 79 })
})

test('forced and text generation use explicit sRGB', async t => {
  const { host, requests, buffers } = mockHost(t)
  const task = await host.capture('canvas', { colorMode: 'srgb' })
  assert.equal(requests[0].colorProfile, 'sRGB IEC61966-2.1')
  await host.receive(result(task))
  await host.receive(result(await host.capture('txt2img')))
  for (const buf of buffers) assert.equal(buf.opts.colorProfile, 'sRGB IEC61966-2.1')
})

test('panel expansion checks document and size before a single reversible history operation', async t => {
  const { host, doc, events } = mockHost(t)
  const expand = host.presetMargins(96, 80, '1.5')
  const task = result(await host.capture('outpaint', { expand }))
  assert.equal(doc.width, 96)
  doc.id++
  await assert.rejects(host.receive(task), /原文档/)
  doc.id--
  doc.width++
  await assert.rejects(host.receive(task), /尺寸/)
  doc.width--
  assert.deepEqual(events, [])
  await host.receive(task)
  assert.equal(doc.width, 144)
  assert.equal(doc.height, 120)
  assert.deepEqual(events, ['begin', 'crop', 'layer', 'pixels', 'mask', 'commit'])
})

test('failed mask placement rolls back expansion', async t => {
  const { host, ps, events } = mockHost(t)
  const expand = host.presetMargins(96, 80, '16:9')
  const task = await host.capture('outpaint', { expand })
  ps.imaging.putLayerMask = () => { throw Error('mask failed') }
  await assert.rejects(host.receive(result(task)), /mask failed/)
  assert.equal(events.at(-1), 'rollback')
})

test('16-bit documents request 8-bit pixels first and do not retry read errors', async t => {
  const { host, ps } = mockHost(t)
  const sizes = []
  ps.imaging.getPixels = async opts => {
    sizes.push(opts.componentSize)
    return { imageData: {
      width: 96, height: 80, components: 3, componentSize: 8, dispose() {},
      getData() {
        if (sizes.length > 1) throw Error('read failed')
        return new Uint8Array(96 * 80 * 3).fill(199)
      }
    } }
  }
  assert.equal((await host.capture('canvas')).rgb[0], 199)
  await assert.rejects(host.capture('canvas'), /read failed/)
  assert.deepEqual(sizes, [8, 8])
})

test('rejected 8-bit request retries native depth with unchanged bounds and profile', async t => {
  const { host, ps } = mockHost(t)
  const original = ps.imaging.getPixels
  const calls = []
  ps.imaging.getPixels = async opts => {
    calls.push(opts)
    if ('componentSize' in opts) throw Error('unsupported depth')
    return original(opts)
  }
  const task = await host.capture('inpaint', { colorMode: 'srgb' })
  assert.equal(calls.length, 2)
  assert.equal('componentSize' in calls[1], false)
  assert.deepEqual(calls[0], { ...calls[1], componentSize: 8 })
  assert.equal(calls[1].colorProfile, 'sRGB IEC61966-2.1')
  assert.equal(task.rgb[0], 128)
})

test('legacy 16-bit hosts fall back to the half-range read when fullRange throws', async t => {
  const { host, ps } = mockHost(t)
  const original = ps.imaging.getPixels
  const flags = []
  ps.imaging.getPixels = async opts => {
    if (opts.componentSize === 8) throw Error('unsupported depth')
    const obj = await original(opts)
    obj.imageData.getData = o => {
      flags.push(o.fullRange)
      if (o.fullRange) throw Error('unsupported')
      return new Uint16Array(96 * 80 * 3).fill(16384)
    }
    return obj
  }
  const task = await host.capture('canvas')
  assert.deepEqual(flags, [true, undefined])
  assert.equal(task.rgb[0], 128)
})

test('legacy config defaults and per-workflow overrides survive storage round trip', async t => {
  let json = '{}'
  const file = { read: () => json, write: value => { json = value } }
  const folder = { getEntry: () => file, createFile: () => file }
  const original = Module._load
  const mock = t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'uxp') return { storage: { localFileSystem: { getDataFolder: () => folder } } }
    return original.call(this, name, ...args)
  })
  const { loadConfig, saveConfig } = require('../src/storage')
  mock.mock.restore()
  const cfg = await loadConfig()
  assert.equal(cfg.crop, true)
  assert.equal(cfg.context, 0.5)
  assert.equal(cfg.colorMode, 'native')
  cfg.modelOverrides[cfg.activeWorkflowId] = { 1: { ckpt_name: 'new' } }
  await saveConfig({ ...cfg, colorMode: 'srgb', crop: false, feather: 5 })
  const loaded = await loadConfig()
  assert.deepEqual(loaded.modelOverrides, cfg.modelOverrides)
  assert.equal(loaded.feather, 5)
  assert.equal(loaded.crop, false)
  assert.equal(loaded.colorMode, 'srgb')
})

function trackingHost(t) {
  const fixture = mockHost(t)
  const { host, ps, doc } = fixture
  let emit
  ps.action.addNotificationListener = (events, callback) => {
    assert.deepEqual(events, ['crop', 'canvasSize', 'open', 'select', 'historyStateChanged'])
    emit = callback
  }
  host.startCropTracking()
  function resize(width, height, descriptor, event = 'crop') {
    Object.assign(doc, { width, height })
    emit(event, descriptor)
    return host.getDetectedCrop(doc)
  }
  return { ...fixture, emit, resize }
}

test('crop notifications combine DPI units, successive expansions and mixed trimming', t => {
  const { doc, host, resize, emit } = trackingHost(t)
  doc.resolution = 144
  const first = resize(110, 90, { to: {
    left: { _unit: 'pixelsUnit', _value: -10 }, top: { _unit: 'distanceUnit', _value: -2 },
    right: 100, bottom: 86
  }, angle: { _value: 0.01 } })
  assert.deepEqual(first, { left: 10, top: 4, right: 4, bottom: 6, width: 110, height: 90, rotated: false, source: 'crop' })
  const second = resize(120, 95, { to: { left: -6, top: -2, right: 114, bottom: 93 } })
  assert.deepEqual([second.left, second.top, second.right, second.bottom], [16, 6, 8, 9])
  const mixed = resize(110, 95, { to: { left: 20, top: 0, right: 130, bottom: 95 } })
  assert.deepEqual([mixed.left, mixed.right], [0, 18])
  emit('historyStateChanged', {})
  assert.equal(host.getDetectedCrop(doc), mixed)
  doc.width--
  assert.equal(host.getDetectedCrop(doc), null)
  doc.width++
  assert.equal(host.getDetectedCrop(doc), null)
  assert.equal(resize(110, 95, { angle: { _value: -1 } }).rotated, true)
  emit('historyStateChanged', { undo: true })
  assert.equal(host.getDetectedCrop(doc), null)
})

test('canvas size honors anchors and records are isolated by document', t => {
  const { resize, host, doc, ps, emit } = trackingHost(t)
  const crop = resize(106, 100, { horizontal: { _value: 'right' }, vertical: { _value: 'top' } }, 'canvasSize')
  assert.deepEqual([crop.left, crop.top, crop.right, crop.bottom], [10, 0, 0, 20])
  ps.app.activeDocument = { id: 42, width: 32, height: 32 }
  emit('open', {})
  assert.equal(host.getDetectedCrop(ps.app.activeDocument), null)
  assert.equal(host.getDetectedCrop(doc), crop)
  ps.app.activeDocument = doc
  host.clearDetectedCrop(doc.id)
  const center = resize(116, 106, {}, 'canvasSize')
  assert.deepEqual([center.left, center.top, center.right, center.bottom], [5, 3, 5, 3])
})

test('locked background capture consumes a tracked expansion only after successful import', async t => {
  const { resize, host, doc, ps, events } = trackingHost(t)
  const crop = resize(98, 80, { to: { left: -2, top: 0, right: 96, bottom: 80 } })
  const task = await host.capture('outpaint')
  assert.equal(task.pad.left, 2)
  assert.equal(host.getDetectedCrop(doc), crop)
  await host.receive(result(task))
  assert.equal(host.getDetectedCrop(doc), null)
  assert.deepEqual(events, ['begin', 'layer', 'pixels', 'mask', 'commit'])
  ps.action.batchPlay = async ([op]) => {
    assert.equal(op._obj, 'select')
    assert.equal(op._target[0]._ref, 'cropTool')
    return [{}]
  }
  await host.activateCropTool()
})

test('plugin canvas expansion does not create a tracked user crop', async t => {
  const { host, ps, doc, emit } = trackingHost(t)
  const original = ps.action.batchPlay
  ps.action.batchPlay = async ops => {
    const response = await original(ops)
    emit('crop', ops[0])
    return response
  }
  const expand = host.presetMargins(doc.width, doc.height, '1.5')
  await host.receive(result(await host.capture('outpaint', { expand })))
  assert.equal(host.getDetectedCrop(doc), null)
})

test('history notification preceding crop keeps prior geometry, including accumulated margins', t => {
  const { host, doc, resize, emit } = trackingHost(t)
  resize(100, 80, { to: { left: -4, top: 0, right: 96, bottom: 80 } })
  doc.width = 110
  emit('historyStateChanged', { ID: 12 })
  assert.equal(host.getDetectedCrop(doc), null)
  emit('crop', { to: { left: -5, top: 0, right: 105, bottom: 80 } })
  const crop = host.getDetectedCrop(doc)
  assert.equal(crop.left, 9)
  assert.equal(crop.right, 5)
  emit('historyStateChanged', { ID: 11 })
  assert.equal(host.getDetectedCrop(doc), null)
})

test('delayed large crop keeps both side extensions while trimming top and bottom', async t => {
  const { host, doc, emit } = trackingHost(t)
  Object.assign(doc, { width: 9400, height: 7200 })
  emit('open', {})
  Object.assign(doc, { width: 11496, height: 6467 })
  emit('historyStateChanged', { ID: 20 })
  await new Promise(resolve => setTimeout(resolve, 35))
  emit('select', {})
  emit('crop', { to: { left: -900, top: 300, right: 10596, bottom: 6767 } })
  const crop = host.getDetectedCrop(doc)
  assert.deepEqual([crop.left, crop.right, crop.top, crop.bottom], [900, 1196, 0, 0])
})

test('first status lookup seeds the baseline of a previously unseen document', t => {
  const { host, ps, emit } = trackingHost(t)
  const doc = ps.app.activeDocument = { id: 88, width: 100, height: 80 }
  assert.equal(host.getDetectedCrop(doc), null)
  doc.width = 120
  emit('crop', { to: { left: -7, top: 0, right: 113, bottom: 80 } })
  assert.equal(host.getDetectedCrop(doc).right, 13)
})

test('high DPI crop accepts a two-pixel distanceUnit discrepancy before rounding', t => {
  const { doc, resize } = trackingHost(t)
  doc.resolution = 600
  const point = pixels => ({ _unit: 'distanceUnit', _value: pixels * 72 / doc.resolution })
  const crop = resize(116, 70, { to: {
    left: point(-8.25), right: point(109.75), top: point(5.25), bottom: point(73.25)
  } })
  assert.deepEqual([crop.left, crop.right, crop.top, crop.bottom], [8, 12, 0, 0])
  assert.equal(resize(126, 70, { to: {
    left: point(-5.1), right: point(124.1), top: point(0), bottom: point(70)
  } }), null)
})
