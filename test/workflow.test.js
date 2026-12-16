const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  parseWorkflowJson,
  analyzeWorkflow,
  validateWorkflow,
  buildPromptGraph
} = require('../src/workflow')
const { BUILTIN_PRESETS } = require('../src/presets')

test('parseWorkflowJson accepts both UI and API formats and rejects empty graphs', () => {
  assert.throws(
    () => parseWorkflowJson(JSON.stringify({ nodes: [], links: [] })),
    /为空/
  )
  const uiParsed = parseWorkflowJson(JSON.stringify({
    nodes: [{ id: 1, type: 'PreviewImage', mode: 0, inputs: [], widgets_values: [] }],
    links: []
  }))
  assert.equal(uiParsed['1'].class_type, 'PreviewImage')
  const plain = fs.readFileSync(path.join(__dirname, '..', 'examples', 'inpaint-plain-api.json'), 'utf8')
  const parsed = parseWorkflowJson(plain)
  assert.equal(parsed['10'].class_type, 'CheckpointLoaderSimple')
})

test('analyzeWorkflow prioritizes PS_* title tags', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'examples', 'outpaint-standard-api.json'), 'utf8')
  const graph = parseWorkflowJson(raw)
  const res = analyzeWorkflow(graph)
  assert.equal(res.mode, 'outpaint')
  assert.equal(res.mapping.image.nodeId, '2')
  assert.equal(res.mapping.outpaint.nodeId, '3')
  assert.equal(res.mapping.prompt.nodeId, '4')
  assert.equal(res.mapping.negative.nodeId, '5')
  assert.equal(res.mapping.seed.nodeId, '7')
  assert.equal(res.mapping.output.nodeId, '9')
})

test('analyzeWorkflow heuristically detects untagged inpaint workflow', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'examples', 'inpaint-plain-api.json'), 'utf8')
  const graph = parseWorkflowJson(raw)
  const res = analyzeWorkflow(graph)
  assert.equal(res.mode, 'inpaint')
  assert.equal(res.mapping.image.nodeId, '11')
  assert.equal(res.mapping.mask.nodeId, '12')
  assert.equal(res.mapping.prompt.nodeId, '13')
  assert.equal(res.mapping.negative.nodeId, '14')
  assert.equal(res.mapping.seed.nodeId, '16')
  assert.equal(res.mapping.output.nodeId, '18')
})

test('validateWorkflow checks nodes, models, slash normalization, and __AUTO__', () => {
  const objectInfo = {
    CheckpointLoaderSimple: {
      input: { required: { ckpt_name: [['flux\\modelA.safetensors', 'sd_xl_base_1.0.safetensors']] } }
    },
    LoadImage: { input: { required: { image: [['example.png']] } } },
    LoadImageMask: { input: { required: { image: [['mask.png']] } } },
    CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
    VAEEncodeForInpaint: { input: { required: {} } },
    KSampler: { input: { required: {} } },
    VAEDecode: { input: { required: {} } },
    PreviewImage: { input: { required: {} } }
  }

  // Builtin preset with __AUTO__
  const builtin = BUILTIN_PRESETS[0]
  const v1 = validateWorkflow(builtin.graph, objectInfo)
  assert.equal(v1.ok, true)
  assert.equal(v1.autoModelFixes[0].chosen, 'flux\\modelA.safetensors')

  // Cross-platform slash mismatch auto-fix
  const slashGraph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux/modelA.safetensors' } }
  }
  const v2 = validateWorkflow(slashGraph, objectInfo)
  assert.equal(v2.ok, true)
  assert.equal(v2.slashFixes.length, 1)
  assert.equal(v2.slashFixes[0].to, 'flux\\modelA.safetensors')

  // Missing node & missing model
  const badGraph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'missing.safetensors' } },
    '2': { class_type: 'NonExistentCustomNode', inputs: {} }
  }
  const v3 = validateWorkflow(badGraph, objectInfo)
  assert.equal(v3.ok, false)
  assert.equal(v3.missingNodes[0].classType, 'NonExistentCustomNode')
  assert.equal(v3.missingModels[0].value, 'missing.safetensors')

  // buildPromptGraph injects all slots and applies __AUTO__
  const analyzed = analyzeWorkflow(builtin.graph)
  const prompt = buildPromptGraph(
    { graph: builtin.graph, mapping: analyzed.mapping },
    { image: 'ps_img.png', mask: 'ps_mask.png', prompt: 'hello', negative: 'bad', seed: 42 },
    objectInfo
  )
  assert.equal(prompt['1'].inputs.ckpt_name, 'flux\\modelA.safetensors')
  assert.equal(prompt['2'].inputs.image, 'ps_img.png')
  assert.equal(prompt['3'].inputs.image, 'ps_mask.png')
  assert.equal(prompt['4'].inputs.text, 'hello')
  assert.equal(prompt['5'].inputs.text, 'bad')
  assert.equal(prompt['7'].inputs.seed, 42)
})

test('analyzeWorkflow deduplicates negative when sharing prompt node', () => {
  const shared = {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '2': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 0] } },
    '3': { class_type: 'KSampler', inputs: { seed: 0, positive: ['1', 0], negative: ['2', 0] } },
    '4': { class_type: 'PreviewImage', inputs: { images: ['3', 0] } }
  }
  const res = analyzeWorkflow(shared)
  assert.equal(res.mapping.prompt.nodeId, '1')
  assert.equal(res.mapping.negative, null)
  const g = buildPromptGraph({ graph: shared, mapping: res.mapping }, { prompt: 'keep me', negative: '', seed: 7 })
  assert.equal(g['1'].inputs.text, 'keep me')
})

test('buildPromptGraph updates Pixaroma OutpaintState alongside ImagePadForOutpaint', () => {
  const flux = {
    '21': { class_type: 'ImagePadForOutpaint', inputs: { left: 456, top: 0, right: 0, bottom: 120, feathering: 15 } },
    '24': {
      class_type: 'PixaromaOutpaint',
      inputs: {
        OutpaintState: JSON.stringify({ version: 1, mode: 'sides', top: 0, bottom: 120, left: 456, right: 0, limit: 1.5, snap: 8 })
      }
    },
    '25': { class_type: 'PreviewImage', inputs: { images: ['24', 0] } }
  }
  const analyzed = analyzeWorkflow(flux)
  assert.equal(analyzed.mode, 'outpaint')
  const pad = { left: 100, top: 200, right: 300, bottom: 0 }
  const g = buildPromptGraph({ graph: flux, mapping: analyzed.mapping }, { pad })
  assert.equal(g['21'].inputs.left, 100)
  assert.equal(g['21'].inputs.top, 200)
  assert.equal(g['21'].inputs.right, 300)
  assert.equal(g['21'].inputs.bottom, 0)
  const state = JSON.parse(g['24'].inputs.OutpaintState)
  assert.equal(state.limit, 1.5)
  assert.equal(state.snap, 8)
  assert.equal(state.mode, 'sides')
  assert.equal(state.left, 100)
  assert.equal(state.top, 200)
  assert.equal(state.right, 300)
  assert.equal(state.bottom, 0)
})

test('buildPromptGraph switches outpaint to rotation mask and replaces Stitch when pad is all zero', () => {
  const flux = {
    '5': { class_type: 'LoadImage', inputs: { image: '' } },
    '13': { class_type: 'VAEDecode', inputs: { samples: ['19', 0] } },
    '17': { class_type: 'LayerMask: MaskGrow', inputs: { mask: ['21', 1], grow: 10 } },
    '21': { class_type: 'ImagePadForOutpaint', inputs: { image: ['5', 0], left: 456, top: 0, right: 0, bottom: 120 } },
    '24': { class_type: 'PixaromaOutpaint', inputs: { image: ['5', 0], OutpaintState: '{"mode":"sides","left":456,"top":0,"right":0,"bottom":120}' } },
    '25': { class_type: 'PixaromaOutpaintStitch', inputs: { image: ['13', 0], outpaint_info: ['24', 3] } },
    '4': { class_type: 'SaveImage', inputs: { images: ['25', 0] } }
  }
  const analyzed = analyzeWorkflow(flux)
  const g = buildPromptGraph(
    { graph: flux, mapping: analyzed.mapping },
    { image: 'src.png', mask: 'rot_mask.png', pad: { left: 0, top: 0, right: 0, bottom: 0 } }
  )
  assert.equal(g['21'], undefined)
  assert.equal(g.__ps_rot_mask__.class_type, 'LoadImageMask')
  assert.equal(g.__ps_rot_mask__.inputs.image, 'rot_mask.png')
  assert.deepEqual(g['17'].inputs.mask, ['__ps_rot_mask__', 0])
  assert.equal(g.__ps_img_size__.class_type, 'GetImageSize')
  assert.deepEqual(g.__ps_img_size__.inputs.image, ['5', 0])
  assert.equal(g['25'].class_type, 'ImageScale')
  assert.deepEqual(g['25'].inputs.image, ['13', 0])
})
