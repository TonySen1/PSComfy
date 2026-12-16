const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { isUiWorkflow, convertUiToApi } = require('../src/convert')
const { parseWorkflowJson, analyzeWorkflow, validateWorkflow } = require('../src/workflow')

test('convertUiToApi handles Reroute, PrimitiveNode, muted/bypassed nodes, seed control, and mask slot 1', () => {
  const ui = {
    nodes: [
      { id: 1, type: 'LoadImage', mode: 0, inputs: [{ name: 'image', widget: { name: 'image' }, link: null }], widgets_values: ['a.png', 'image'] },
      { id: 2, type: 'Reroute', mode: 0, inputs: [{ name: '', link: 10 }], widgets_values: [] },
      { id: 3, type: 'PrimitiveNode', mode: 0, inputs: [], widgets_values: ['hello world'] },
      { id: 4, type: 'CLIPTextEncode', mode: 0, title: 'PS_PROMPT', inputs: [{ name: 'text', widget: { name: 'text' }, link: 12 }], widgets_values: [''] },
      { id: 5, type: 'Note', mode: 0, inputs: [], widgets_values: ['ignore me'] },
      { id: 6, type: 'SaveImage', mode: 2, inputs: [{ name: 'images', link: 13 }], widgets_values: ['x'] },
      { id: 7, type: 'ImageScale', mode: 4, inputs: [{ name: 'image', link: 11 }], widgets_values: [] },
      {
        id: 8,
        type: 'KSampler',
        mode: 0,
        inputs: [
          { name: 'seed', widget: { name: 'seed' }, link: null },
          { name: 'steps', widget: { name: 'steps' }, link: null },
          { name: 'positive', link: 14 },
          { name: 'latent_image', link: 18 }
        ],
        widgets_values: [999, 'randomize', 20]
      },
      {
        id: 9,
        type: 'VAEEncodeForInpaint',
        mode: 0,
        inputs: [
          { name: 'pixels', link: 15 },
          { name: 'mask', link: 16 }
        ],
        widgets_values: []
      },
      { id: 10, type: 'PreviewImage', mode: 0, inputs: [{ name: 'images', link: 17 }], widgets_values: [] }
    ],
    links: [
      [10, 1, 0, 2, 0, 'IMAGE'],
      [11, 2, 0, 7, 0, 'IMAGE'],
      [12, 3, 0, 4, 0, 'STRING'],
      [14, 4, 0, 8, 2, 'CONDITIONING'],
      [15, 7, 0, 9, 0, 'IMAGE'],
      [16, 1, 1, 9, 1, 'MASK'],
      [17, 8, 0, 10, 0, 'IMAGE'],
      [18, 9, 0, 8, 3, 'LATENT']
    ]
  }

  assert.equal(isUiWorkflow(ui), true)
  const api = convertUiToApi(ui)
  assert.equal(api['5'], undefined) // Note skipped
  assert.equal(api['6'], undefined) // mode=2 skipped
  assert.equal(api['7'], undefined) // mode=4 bypassed
  assert.equal(api['4'].inputs.text, 'hello world') // PrimitiveNode inlined
  assert.equal(api['8'].inputs.seed, 999)
  assert.equal(api['8'].inputs.steps, 20) // 'randomize' skipped
  assert.deepEqual(api['9'].inputs.pixels, ['1', 0]) // bypassed + Reroute resolved
  assert.deepEqual(api['9'].inputs.mask, ['__ps_mask__', 0]) // slot 1 redirected
  assert.equal(api.__ps_mask__.class_type, 'LoadImageMask')
})

test('convertUiToApi resolves SetNode/GetNode and prunes unreachable decoration nodes', () => {
  const ui = {
    nodes: [
      { id: 1, type: 'LoadImage', mode: 0, inputs: [{ name: 'image', widget: { name: 'image' }, link: null }], widgets_values: ['a.png'] },
      { id: 2, type: 'SetNode', mode: 0, inputs: [{ name: 'IMAGE', link: 10 }], widgets_values: ['my_img'] },
      { id: 3, type: 'GetNode', mode: 0, inputs: [], widgets_values: ['my_img'] },
      { id: 4, type: 'PreviewImage', mode: 0, inputs: [{ name: 'images', link: 11 }], widgets_values: [] },
      { id: 5, type: '孤海注释', mode: 0, inputs: [], widgets_values: ['note'] }
    ],
    links: [
      [10, 1, 0, 2, 0, 'IMAGE'],
      [11, 3, 0, 4, 0, 'IMAGE']
    ]
  }
  const api = convertUiToApi(ui)
  assert.deepEqual(api['4'].inputs.images, ['1', 0])
  assert.equal(api['2'], undefined)
  assert.equal(api['3'], undefined)
  assert.equal(api['5'], undefined)
})

test('convertUiToApi preserves widgets_values_named such as GoohaiDisplayAny gh_input_type', () => {
  const ui = {
    nodes: [
      {
        id: 277,
        type: 'GoohaiDisplayAny',
        mode: 0,
        inputs: [{ name: 'Any', link: null }],
        widgets_values: ['STRING'],
        widgets_values_named: { gh_input_type: 'STRING' }
      }
    ],
    links: []
  }
  const api = convertUiToApi(ui)
  assert.equal(api['277'].inputs.gh_input_type, 'STRING')
})

test('parseWorkflowJson and analyzeWorkflow handle real local ComfyUI workflows if present', {
  skip: !fs.existsSync('G:/ComfyUI-aki-v3.2/ComfyUI/user/default/workflows')
}, () => {
  const dir = 'G:/ComfyUI-aki-v3.2/ComfyUI/user/default/workflows'
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  assert.ok(files.length > 0)
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), 'utf8')
    const graph = parseWorkflowJson(raw)
    const analyzed = analyzeWorkflow(graph)
    assert.ok(analyzed.mapping.output?.nodeId, `${f} should detect output node`)
  }
})
