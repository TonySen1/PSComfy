const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function makeMockElement(elements) {
  const el = {
    classList: {
      _set: new Set(),
      toggle(c, force) {
        if (force === undefined) this._set.has(c) ? this._set.delete(c) : this._set.add(c)
        else if (force) this._set.add(c)
        else this._set.delete(c)
      },
      contains(c) { return this._set.has(c) }
    },
    attributes: {},
    children: [],
    textContent: '',
    value: '',
    selectedIndex: 0,
    set innerHTML(_) { this.children = [] },
    setAttribute(k, v) { this.attributes[k] = v },
    getAttribute(k) { return this.attributes[k] },
    removeAttribute(k) { delete this.attributes[k] },
    appendChild(c) { this.children.push(c) },
    replaceChild(newEl, oldEl) {
      const i = this.children.indexOf(oldEl)
      if (i >= 0) this.children[i] = newEl
      else this.children.push(newEl)
      if (newEl.id) elements.set(newEl.id, newEl)
      return oldEl
    },
    querySelectorAll() {
      const menu = this.children.find(c => c.children && c.children.length)
      return menu ? menu.children : this.children
    },
    addEventListener() {}
  }
  return el
}

function runBundleInSandbox(codecMode) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'uxp', 'main.js'), 'utf8')
  const elements = new Map()
  const getEl = id => {
    if (!elements.has(id)) elements.set(id, makeMockElement(elements))
    return elements.get(id)
  }
  let setupPanels = null
  let statusWritten = ''

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    fetch: async () => { throw Error('offline') },
    document: {
      getElementById: getEl,
      createElement: () => makeMockElement(elements)
    },
    require(name) {
      if (name === 'photoshop') {
        return { app: { activeDocument: null }, core: {}, imaging: {}, constants: { DocumentMode: { RGB: 'RGB' }, BitsPerChannelType: { THIRTYTWO: 32 } } }
      }
      if (name === 'uxp') {
        return {
          host: { version: '28.0.0' },
          shell: { async openPath() { return '' } },
          entrypoints: { setup(cfg) { setupPanels = cfg.panels } },
          storage: {
            localFileSystem: {
              async getDataFolder() {
                return {
                  async getEntry() { throw Error('no config') },
                  async createFile(name) {
                    return {
                      async write(txt) { if (name === 'status.txt') statusWritten = txt }
                    }
                  }
                }
              }
            }
          }
        }
      }
      throw Error('Unexpected require: ' + name)
    }
  }

  if (codecMode === 'missing') {
    sandbox.TextEncoder = undefined
    sandbox.TextDecoder = undefined
  } else if (codecMode === 'no-latin1') {
    sandbox.TextEncoder = TextEncoder
    sandbox.TextDecoder = function (enc) {
      if (String(enc).toLowerCase() === 'latin1') throw new RangeError('latin1 unsupported')
      return new TextDecoder(enc)
    }
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox

  vm.runInNewContext(code, sandbox)
  return { setupPanels, elements, getStatus: () => statusWritten }
}

test('uxp/main.js boots cleanly without TextEncoder/TextDecoder', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'uxp', 'manifest.json'), 'utf8'))
  const res = runBundleInSandbox('missing')
  assert.ok(res.setupPanels?.psComfyStudioPanel?.show, 'entrypoints.setup must register synchronously')
  assert.equal(res.elements.get('version').textContent, 'v' + manifest.version)
  assert.equal(typeof res.elements.get('tab-wf').onclick, 'function')
  assert.equal(typeof res.elements.get('quick-import').onclick, 'function')
  await new Promise(r => setTimeout(r, 20))
  assert.match(res.getStatus(), /^.*ready \| PS 28\.0\.0 \| PNG 56$/)
})

test('uxp/main.js boots cleanly when TextDecoder rejects latin1', async () => {
  const res = runBundleInSandbox('no-latin1')
  assert.ok(res.setupPanels?.psComfyStudioPanel?.show)
  await new Promise(r => setTimeout(r, 20))
  assert.match(res.getStatus(), /^.*ready \| PS 28\.0\.0 \| PNG 56$/)
})
