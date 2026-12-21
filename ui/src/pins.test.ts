import { describe, expect, it } from 'vitest'
import { normalizeDocument, parseBundle } from './types'

const iface = { protocol: 1, execution: 'one-shot', inputs: {}, outputs: {} }

const graph = {
  version: 1,
  nodes: {
    pinned: { package: { name: 'square', hash: 'h-pin' } },
    legacy: { package: 'double' },
  },
  edges: [],
}

describe('package pins', () => {
  it('keeps pins and bare names exactly as written', () => {
    expect(normalizeDocument(graph)).toEqual(graph)
    expect(JSON.stringify(normalizeDocument(graph))).toBe(JSON.stringify(graph))
  })

  it('takes a pinned node identity from the graph document', () => {
    const bundle = parseBundle({
      version: 1,
      graph,
      hash: 'g',
      nodes: {
        pinned: { package: 'other', hash: 'h-bundle', interface: iface },
        legacy: { package: 'double', hash: 'h-double', interface: iface },
      },
      schemas: {},
    })
    expect(bundle.graph).toEqual(graph)
    expect(bundle.nodes.pinned).toMatchObject({ package: 'square', hash: 'h-pin' })
    expect(bundle.nodes.legacy).toMatchObject({ package: 'double', hash: 'h-double' })
  })

  it('reads malformed pins without inventing values', () => {
    const doc = normalizeDocument({
      version: 1,
      nodes: { a: { package: { name: 'square' } }, b: { package: 7 } },
      edges: [],
    })
    expect(doc.nodes.a.package).toEqual({ name: 'square', hash: '' })
    expect(doc.nodes.b.package).toBe('')
  })
})
