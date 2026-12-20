const test = require('node:test')
const assert = require('node:assert/strict')
const { isLocalUrl, connectWithLaunch } = require('../src/network')

test('isLocalUrl identifies local hosts and rejects remote hosts', () => {
  assert.equal(isLocalUrl('http://127.0.0.1:8188'), true)
  assert.equal(isLocalUrl('http://localhost:8188/'), true)
  assert.equal(isLocalUrl('https://[::1]:8188'), true)
  assert.equal(isLocalUrl('http://192.168.1.50:8188'), false)
  assert.equal(isLocalUrl('https://comfy.example.com'), false)
})

test('connectWithLaunch skips launch if already online or remote', async () => {
  let launched = 0
  const okPing = async () => ({ ok: true, stats: { system: {} }, objectInfo: {}, error: '' })
  const r1 = await connectWithLaunch('http://127.0.0.1:8188', async () => { launched++ }, null, null, 5, okPing, 1)
  assert.equal(r1.ok, true)
  assert.equal(launched, 0)

  const failPing = async () => ({ ok: false, stats: null, objectInfo: null, error: 'offline' })
  const r2 = await connectWithLaunch('http://192.168.1.50:8188', async () => { launched++ }, null, null, 5, failPing, 1)
  assert.equal(r2.ok, false)
  assert.equal(launched, 0)
})

test('connectWithLaunch launches local script and polls until ready', async () => {
  let launched = 0
  let calls = 0
  const notes = []
  const mockPing = async () => {
    calls++
    if (calls < 3) return { ok: false, stats: null, objectInfo: null, error: 'starting' }
    return { ok: true, stats: { system: { comfyui_version: '0.48.1' } }, objectInfo: {}, error: '' }
  }
  const res = await connectWithLaunch(
    'http://127.0.0.1:8188',
    async () => { launched++ },
    msg => notes.push(msg),
    () => {},
    5,
    mockPing,
    1
  )
  assert.equal(launched, 1)
  assert.equal(res.ok, true)
  assert.ok(notes[0].includes('正在启动本机 ComfyUI'))
})

test('connectWithLaunch enforces wall-clock timeout when ping is slow', async () => {
  let calls = 0
  const slowFailPing = async () => {
    calls++
    await new Promise(r => setTimeout(r, 120))
    return { ok: false, stats: null, objectInfo: null, error: 'offline' }
  }
  const t0 = Date.now()
  await assert.rejects(
    () => connectWithLaunch('http://127.0.0.1:8188', async () => {}, null, null, 0.3, slowFailPing, 100),
    /启动超时（0\.3 秒）/
  )
  const elapsed = Date.now() - t0
  assert.ok(calls >= 2 && calls <= 4, `expected 2-4 pings within 0.3s, got ${calls}`)
  assert.ok(elapsed >= 250 && elapsed < 1500, `unexpected elapsed ${elapsed}ms`)
})
