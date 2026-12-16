const SKIP_TYPES = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode', 'SetNode', 'GetNode'])
const SEED_MODES = new Set(['fixed', 'increment', 'decrement', 'randomize'])
const OUTPUT_RE = /^(PreviewImage|SaveImage|SaveImageWebsocket)$|SaveImage|PreviewImage/i

function isUiWorkflow(data) {
  return !!data && typeof data === 'object' && Array.isArray(data.nodes) && Array.isArray(data.links)
}

function convertUiToApi(uiData) {
  const nodesById = new Map()
  const setMap = new Map()
  for (const n of uiData.nodes || []) {
    if (!n || n.id === undefined) continue
    nodesById.set(String(n.id), n)
    if (n.type === 'SetNode' && n.mode !== 2 && n.mode !== 4) {
      const varName = String(Array.isArray(n.widgets_values) && n.widgets_values[0] != null ? n.widgets_values[0] : (n.title || ''))
      const inp = (n.inputs || []).find(i => i && i.link != null)
      if (varName && inp) setMap.set(varName, inp.link)
    }
  }

  const linksById = new Map()
  for (const l of uiData.links || []) {
    if (Array.isArray(l) && l.length >= 4) {
      linksById.set(l[0], [String(l[1]), l[2]])
    }
  }

  function resolveLink(linkId, visited = new Set()) {
    const target = linksById.get(linkId)
    if (!target) return null
    const [srcId, srcSlot] = target
    if (visited.has(srcId)) return null
    visited.add(srcId)
    const srcNode = nodesById.get(srcId)
    if (!srcNode) return null
    if (srcNode.mode === 2) return null

    if (srcNode.type === 'PrimitiveNode') {
      const val = Array.isArray(srcNode.widgets_values) ? srcNode.widgets_values[0] : undefined
      return { primitive: true, value: val }
    }
    if (srcNode.type === 'GetNode') {
      const varName = String(Array.isArray(srcNode.widgets_values) && srcNode.widgets_values[0] != null ? srcNode.widgets_values[0] : (srcNode.title || ''))
      const setLink = setMap.get(varName)
      if (setLink == null) return null
      return resolveLink(setLink, visited)
    }
    if (srcNode.type === 'Reroute' || srcNode.mode === 4) {
      const nextInp = (srcNode.inputs || []).find(i => i && i.link != null)
      if (!nextInp) return null
      return resolveLink(nextInp.link, visited)
    }
    return { link: [srcId, srcSlot] }
  }

  const graph = {}
  const loadImageIds = new Set()

  for (const n of uiData.nodes || []) {
    if (!n || n.id === undefined || !n.type) continue
    if (n.mode === 2 || n.mode === 4) continue
    if (SKIP_TYPES.has(n.type)) continue

    const id = String(n.id)
    const widgets = Array.isArray(n.widgets_values) ? n.widgets_values : []
    let wi = 0
    const inputs = {}

    for (const inp of n.inputs || []) {
      if (!inp || !inp.name) continue
      const hasWidget = 'widget' in inp && inp.widget != null
      let widgetVal
      if (hasWidget) {
        widgetVal = widgets[wi++]
        if ((inp.name === 'seed' || inp.name === 'noise_seed') && typeof widgets[wi] === 'string' && SEED_MODES.has(widgets[wi].toLowerCase())) {
          wi++
        }
      }

      if (inp.link != null) {
        const resolved = resolveLink(inp.link)
        if (resolved) {
          inputs[inp.name] = resolved.primitive ? resolved.value : resolved.link
          continue
        }
      }
      if (hasWidget && widgetVal !== undefined) {
        inputs[inp.name] = widgetVal
      }
    }

    if (typeof n.properties?.outpaintState === 'string' && !('OutpaintState' in inputs)) {
      inputs.OutpaintState = n.properties.outpaintState
    }
    for (const extra of [n.widgets_values_named, !Array.isArray(n.widgets_values) ? n.widgets_values : null]) {
      if (extra && typeof extra === 'object') {
        for (const [k, v] of Object.entries(extra)) {
          if (!(k in inputs) && v !== undefined) inputs[k] = v
        }
      }
    }

    const entry = { class_type: n.type, inputs }
    if (n.title) entry._meta = { title: n.title }
    graph[id] = entry

    if (/^LoadImage/i.test(n.type) && n.type !== 'LoadImageMask') {
      loadImageIds.add(id)
    }
  }

  if (loadImageIds.size > 0) {
    let usedMask = false
    for (const node of Object.values(graph)) {
      for (const [k, v] of Object.entries(node.inputs)) {
        if (Array.isArray(v) && loadImageIds.has(String(v[0])) && v[1] === 1) {
          node.inputs[k] = ['__ps_mask__', 0]
          usedMask = true
        }
      }
    }
    if (usedMask) {
      graph.__ps_mask__ = {
        class_type: 'LoadImageMask',
        inputs: { image: '', channel: 'red' },
        _meta: { title: 'PS_MASK' }
      }
    }
  }

  // Prune frontend-only decoration/note nodes unreachable from any output node.
  const outputIds = Object.entries(graph)
    .filter(([, n]) => OUTPUT_RE.test(n.class_type || ''))
    .map(([id]) => id)
  if (outputIds.length > 0) {
    const keep = {}
    const stack = [...outputIds]
    while (stack.length) {
      const id = stack.pop()
      if (keep[id] || !graph[id]) continue
      keep[id] = graph[id]
      for (const v of Object.values(graph[id].inputs || {})) {
        if (Array.isArray(v) && v[0] != null) stack.push(String(v[0]))
      }
    }
    return keep
  }

  return graph
}

module.exports = { isUiWorkflow, convertUiToApi }
