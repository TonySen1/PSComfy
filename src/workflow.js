const { isUiWorkflow, convertUiToApi } = require('./convert')

const MODEL_FIELD_RE = /(ckpt|checkpoint|unet|lora|vae|clip|control_?net|model)/i
const OUTPUT_TYPES = new Set(['PreviewImage', 'SaveImage', 'SaveImageWebsocket'])
const PAD_KEYS = ['left', 'top', 'right', 'bottom']

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isLoadImageType(cls) {
  return /^LoadImage/i.test(cls || '') && cls !== 'LoadImageMask'
}

function isOutputType(cls) {
  return OUTPUT_TYPES.has(cls) || /SaveImage|PreviewImage/i.test(cls || '')
}

function parseWorkflowJson(rawText) {
  let data
  try {
    data = JSON.parse(String(rawText).replace(/^\uFEFF/, ''))
  } catch (e) {
    throw Error('工作流 JSON 解析失败：' + e.message)
  }
  if (!isPlainObject(data)) {
    throw Error('工作流 JSON 根节点必须是对象。')
  }
  if (isUiWorkflow(data)) {
    data = convertUiToApi(data)
  }
  const entries = Object.entries(data)
  if (!entries.length) {
    throw Error('工作流 JSON 为空或所有节点均被禁用。')
  }
  const valid = entries.some(([, node]) => isPlainObject(node) && typeof node.class_type === 'string' && isPlainObject(node.inputs))
  if (!valid) {
    throw Error('未识别为有效的 ComfyUI 工作流（缺少 class_type 或 inputs）。')
  }
  return data
}

function nodeLabel(id, node) {
  const title = node?._meta?.title
  return title ? `#${id} ${title} (${node.class_type})` : `#${id} ${node.class_type}`
}

function pickField(inputs, preferred) {
  for (const k of preferred) {
    if (k in inputs && !Array.isArray(inputs[k])) return k
  }
  return preferred[0]
}

function hasPadFields(inputs) {
  return isPlainObject(inputs) && (PAD_KEYS.every(k => typeof inputs[k] === 'number') || typeof inputs.OutpaintState === 'string')
}

function resolveTextTarget(graph, startRef, visited = new Set()) {
  if (!Array.isArray(startRef) || !startRef[0]) return null
  const id = String(startRef[0])
  if (visited.has(id)) return null
  visited.add(id)
  const node = graph[id]
  if (!node || !isPlainObject(node.inputs)) return null
  for (const field of ['text', 'prompt', 'Text']) {
    if (typeof node.inputs[field] === 'string') return { nodeId: id, field }
  }
  for (const v of Object.values(node.inputs)) {
    if (Array.isArray(v)) {
      const hit = resolveTextTarget(graph, v, visited)
      if (hit) return hit
    }
  }
  return null
}

function collectCandidates(graph) {
  const c = { image: [], mask: [], prompt: [], negative: [], seed: [], outpaint: [], output: [] }
  for (const [id, node] of Object.entries(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue
    const inputs = node.inputs
    const lbl = nodeLabel(id, node)
    if (isLoadImageType(node.class_type) || (typeof inputs.image === 'string' && node.class_type !== 'LoadImageMask')) {
      c.image.push({ nodeId: id, field: 'image', label: lbl })
    }
    if (node.class_type === 'LoadImageMask' || (typeof inputs.image === 'string' && 'channel' in inputs)) {
      c.mask.push({ nodeId: id, field: 'image', label: lbl })
    }
    for (const f of ['text', 'prompt', 'Text', 'positive', 'negative', 'negative_prompt']) {
      if (typeof inputs[f] === 'string') {
        c.prompt.push({ nodeId: id, field: f, label: `${lbl}.${f}` })
        c.negative.push({ nodeId: id, field: f, label: `${lbl}.${f}` })
      }
    }
    for (const f of ['seed', 'noise_seed']) {
      if (f in inputs && !Array.isArray(inputs[f])) {
        c.seed.push({ nodeId: id, field: f, label: `${lbl}.${f}` })
      }
    }
    if (hasPadFields(inputs)) {
      c.outpaint.push({ nodeId: id, fields: PAD_KEYS, label: lbl })
    }
    if (isOutputType(node.class_type) || 'images' in inputs) {
      c.output.push({ nodeId: id, label: lbl })
    }
  }
  return c
}

function inferMode(mapping) {
  if (mapping.outpaint?.nodeId) return 'outpaint'
  if (mapping.image?.nodeId && mapping.mask?.nodeId) return 'inpaint'
  if (mapping.image?.nodeId) return 'canvas'
  return 'txt2img'
}

function analyzeWorkflow(graph) {
  const candidates = collectCandidates(graph)
  const mapping = {
    mode: 'txt2img',
    image: null,
    mask: null,
    prompt: null,
    negative: null,
    seed: null,
    outpaint: null,
    output: null
  }

  // Layer 1: Explicit _meta.title tags
  for (const [id, node] of Object.entries(graph)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) continue
    const title = String(node._meta?.title || '').toUpperCase()
    if (!title) continue
    const inputs = node.inputs
    if (!mapping.image && title.includes('PS_IMAGE')) {
      mapping.image = { nodeId: id, field: pickField(inputs, ['image']) }
    }
    if (!mapping.mask && title.includes('PS_MASK')) {
      mapping.mask = { nodeId: id, field: pickField(inputs, ['image']) }
    }
    if (!mapping.prompt && title.includes('PS_PROMPT')) {
      mapping.prompt = { nodeId: id, field: pickField(inputs, ['text', 'prompt', 'Text', 'positive']) }
    }
    if (!mapping.negative && title.includes('PS_NEGATIVE')) {
      mapping.negative = { nodeId: id, field: pickField(inputs, ['text', 'prompt', 'Text', 'negative', 'negative_prompt']) }
    }
    if (!mapping.seed && title.includes('PS_SEED')) {
      mapping.seed = { nodeId: id, field: pickField(inputs, ['seed', 'noise_seed']) }
    }
    if (!mapping.outpaint && title.includes('PS_OUTPAINT') && hasPadFields(inputs)) {
      mapping.outpaint = { nodeId: id, fields: PAD_KEYS }
    }
    if (!mapping.output && title.includes('PS_OUTPUT')) {
      mapping.output = { nodeId: id }
    }
  }

  // Layer 2: Heuristic fallback
  if (!mapping.image) {
    const imgNode = Object.entries(graph).find(([, n]) => n?.class_type === 'LoadImage')
      || Object.entries(graph).find(([, n]) => isLoadImageType(n?.class_type))
    if (imgNode) mapping.image = { nodeId: imgNode[0], field: 'image' }
  }
  if (!mapping.mask) {
    const maskNode = Object.entries(graph).find(([, n]) => n?.class_type === 'LoadImageMask')
    if (maskNode) mapping.mask = { nodeId: maskNode[0], field: 'image' }
  }
  if (!mapping.outpaint && candidates.outpaint.length) {
    mapping.outpaint = { nodeId: candidates.outpaint[0].nodeId, fields: PAD_KEYS }
  }
  if (!mapping.output) {
    const previews = Object.entries(graph).filter(([, n]) => n?.class_type === 'PreviewImage')
    const saves = Object.entries(graph).filter(([, n]) => isOutputType(n?.class_type))
    const chosen = previews.length ? previews[previews.length - 1] : saves[saves.length - 1]
    if (chosen) mapping.output = { nodeId: chosen[0] }
  }
  if (!mapping.seed && candidates.seed.length) {
    const sampler = candidates.seed.find(s => /sampler/i.test(graph[s.nodeId]?.class_type || '')) || candidates.seed[0]
    mapping.seed = { nodeId: sampler.nodeId, field: sampler.field }
  }

  if (!mapping.prompt || !mapping.negative) {
    const samplerNode = mapping.seed ? graph[mapping.seed.nodeId] : null
    if (samplerNode?.inputs) {
      if (!mapping.prompt && Array.isArray(samplerNode.inputs.positive)) {
        mapping.prompt = resolveTextTarget(graph, samplerNode.inputs.positive)
      }
      if (!mapping.negative && Array.isArray(samplerNode.inputs.negative)) {
        mapping.negative = resolveTextTarget(graph, samplerNode.inputs.negative)
      }
    }
  }
  if (!mapping.prompt && candidates.prompt.length) {
    const nonNeg = candidates.prompt.find(c => !/neg|负|反/i.test(graph[c.nodeId]?._meta?.title || '') && !/negative/i.test(c.field))
    if (nonNeg) mapping.prompt = { nodeId: nonNeg.nodeId, field: nonNeg.field }
  }
  if (!mapping.negative && candidates.negative.length) {
    const neg = candidates.negative.find(c => (/neg|负|反/i.test(graph[c.nodeId]?._meta?.title || '') || /negative/i.test(c.field)) && c.nodeId !== mapping.prompt?.nodeId)
    if (neg) mapping.negative = { nodeId: neg.nodeId, field: neg.field }
  }
  if (
    mapping.negative &&
    mapping.prompt &&
    mapping.negative.nodeId === mapping.prompt.nodeId &&
    mapping.negative.field === mapping.prompt.field
  ) {
    mapping.negative = null
  }

  mapping.mode = inferMode(mapping)
  return { mode: mapping.mode, mapping, candidates }
}

function normPath(s) {
  return String(s).replace(/\\/g, '/').toLowerCase()
}

function validateWorkflow(graph, objectInfo) {
  const missingNodes = []
  const missingModels = []
  const slashFixes = []
  const autoModelFixes = []

  if (!isPlainObject(objectInfo) || !Object.keys(objectInfo).length) {
    return { ok: false, unchecked: true, missingNodes, missingModels, slashFixes, autoModelFixes }
  }

  for (const [nodeId, node] of Object.entries(graph)) {
    if (!isPlainObject(node)) continue
    const info = objectInfo[node.class_type]
    if (!info) {
      missingNodes.push({ nodeId, classType: node.class_type })
      continue
    }
    const specGroups = [info.input?.required, info.input?.optional].filter(isPlainObject)
    for (const group of specGroups) {
      for (const [field, def] of Object.entries(group)) {
        if (!Array.isArray(def) || !Array.isArray(def[0])) continue
        if (!MODEL_FIELD_RE.test(field)) continue
        const choices = def[0].filter(x => typeof x === 'string')
        const val = node.inputs?.[field]
        if (Array.isArray(val) || val === undefined || val === '') continue
        if (val === '__AUTO__') {
          if (choices.length) {
            autoModelFixes.push({ nodeId, field, chosen: choices[0] })
          } else {
            missingModels.push({ choices, nodeId, classType: node.class_type, field, value: '（服务端未找到可用模型）' })
          }
          continue
        }
        if (!choices.includes(val)) {
          const target = normPath(val)
          const matched = choices.find(c => normPath(c) === target)
          if (matched) {
            slashFixes.push({ nodeId, field, from: val, to: matched })
          } else {
            missingModels.push({ choices, nodeId, classType: node.class_type, field, value: String(val) })
          }
        }
      }
    }
  }

  return {
    ok: missingNodes.length === 0 && missingModels.length === 0,
    missingNodes,
    missingModels,
    slashFixes,
    autoModelFixes
  }
}

function applyModelOverrides(workflow, overrides = {}) {
  const graph = { ...workflow.graph }
  for (const [id, node] of Object.entries(graph)) {
    const fields = overrides?.[id]
    if (!fields || !node?.inputs) continue
    const inputs = { ...node.inputs }
    for (const [field, value] of Object.entries(fields)) {
      if (MODEL_FIELD_RE.test(field) && typeof inputs[field] === 'string' && typeof value === 'string') {
        inputs[field] = value
      }
    }
    graph[id] = { ...node, inputs }
  }
  return { ...workflow, graph }
}

function buildPromptGraph(workflow, params = {}, objectInfo = null) {
  const g = JSON.parse(JSON.stringify(workflow.graph))
  if (objectInfo) {
    const report = validateWorkflow(g, objectInfo)
    for (const fix of report.slashFixes) {
      if (g[fix.nodeId]?.inputs) g[fix.nodeId].inputs[fix.field] = fix.to
    }
    for (const fix of report.autoModelFixes) {
      if (g[fix.nodeId]?.inputs) g[fix.nodeId].inputs[fix.field] = fix.chosen
    }
    for (const node of Object.values(g)) {
      const req = objectInfo[node?.class_type]?.input?.required
      if (!isPlainObject(req) || !isPlainObject(node.inputs)) continue
      for (const [field, def] of Object.entries(req)) {
        if (field in node.inputs || !Array.isArray(def)) continue
        if (Array.isArray(def[0]) && def[0].length > 0) {
          node.inputs[field] = def[1]?.default ?? def[0][0]
        } else if (isPlainObject(def[1]) && 'default' in def[1]) {
          node.inputs[field] = def[1].default
        }
      }
    }
  }

  const m = workflow.mapping || {}
  if (m.image?.nodeId && params.image && g[m.image.nodeId]?.inputs) {
    g[m.image.nodeId].inputs[m.image.field || 'image'] = params.image
  }
  if (m.mask?.nodeId && params.mask && g[m.mask.nodeId]?.inputs) {
    g[m.mask.nodeId].inputs[m.mask.field || 'image'] = params.mask
  }
  if (m.prompt?.nodeId && params.prompt !== undefined && g[m.prompt.nodeId]?.inputs) {
    g[m.prompt.nodeId].inputs[m.prompt.field || 'text'] = params.prompt
  }
  const samePromptTarget =
    m.prompt?.nodeId &&
    m.negative?.nodeId === m.prompt.nodeId &&
    (m.negative.field || 'text') === (m.prompt.field || 'text')
  if (!samePromptTarget && m.negative?.nodeId && params.negative !== undefined && g[m.negative.nodeId]?.inputs) {
    g[m.negative.nodeId].inputs[m.negative.field || 'text'] = params.negative
  }
  if (m.seed?.nodeId && params.seed !== undefined && g[m.seed.nodeId]?.inputs) {
    g[m.seed.nodeId].inputs[m.seed.field || 'seed'] = params.seed
  }
  if (m.outpaint?.nodeId && params.pad && g[m.outpaint.nodeId]?.inputs) {
    for (const k of PAD_KEYS) {
      if (k in g[m.outpaint.nodeId].inputs && k in params.pad) g[m.outpaint.nodeId].inputs[k] = params.pad[k]
    }
  }
  if (params.pad) {
    for (const node of Object.values(g)) {
      if (typeof node?.inputs?.OutpaintState === 'string') {
        try {
          const state = JSON.parse(node.inputs.OutpaintState)
          node.inputs.OutpaintState = JSON.stringify({ ...state, ...params.pad, mode: 'sides' })
        } catch {}
      }
    }
    // Rotation corners / non-rectangular transparent holes (all pad sides == 0):
    // use the uploaded alpha mask directly and bypass Stitch so it won't paste gray corners back.
    if (m.mode === 'outpaint' && !params.externalMask && !Object.values(params.pad).some(Boolean) && params.mask) {
      g.__ps_rot_mask__ = {
        class_type: 'LoadImageMask',
        inputs: { image: params.mask, channel: 'red' }
      }
      const padIds = new Set(
        Object.entries(g)
          .filter(([, n]) => n?.class_type === 'ImagePadForOutpaint')
          .map(([id]) => id)
      )
      if (padIds.size) {
        for (const node of Object.values(g)) {
          if (!isPlainObject(node?.inputs)) continue
          for (const [k, v] of Object.entries(node.inputs)) {
            if (!Array.isArray(v) || !padIds.has(String(v[0]))) continue
            if (v[1] === 1) node.inputs[k] = ['__ps_rot_mask__', 0]
            else if (v[1] === 0 && m.image?.nodeId) node.inputs[k] = [m.image.nodeId, 0]
          }
        }
        for (const id of padIds) delete g[id]
      }
      if (m.image?.nodeId) {
        for (const [id, node] of Object.entries(g)) {
          if (/Stitch/i.test(node?.class_type || '') && isPlainObject(node.inputs) && 'image' in node.inputs) {
            g.__ps_img_size__ = {
              class_type: 'GetImageSize',
              inputs: { image: [m.image.nodeId, 0] }
            }
            g[id] = {
              class_type: 'ImageScale',
              inputs: {
                image: node.inputs.image,
                width: ['__ps_img_size__', 0],
                height: ['__ps_img_size__', 1],
                upscale_method: 'lanczos',
                crop: 'disabled'
              }
            }
          }
        }
      }
    }
  }
  return g
}

module.exports = {
  applyModelOverrides,
  parseWorkflowJson,
  analyzeWorkflow,
  inferMode,
  validateWorkflow,
  buildPromptGraph
}
