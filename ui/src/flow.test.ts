import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildFlowElements, nodeListRows } from './flow'
import { nodeSize, parseLayoutSidecar } from './layout'
import { replay } from './reducer'
import { type Event, parseBundle } from './types'

const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples')
const bundle = parseBundle(
  JSON.parse(readFileSync(join(examplesDir, 'parallel-run.bundle.json'), 'utf8')),
)
const events = bundle.events as Event[]

describe('buildFlowElements', () => {
  const run = replay(bundle.graph, events)
  const { nodes, edges } = buildFlowElements(bundle, run, {}, null)

  it('marks joins and branches visibly', () => {
    const byId = new Map(nodes.map((node) => [node.id, node.data]))
    expect(byId.get('gather')?.join).toBe(true)
    expect(byId.get('gather')?.branch).toBe(false)
    expect(byId.get('condition')?.join).toBe(false)
    expect(byId.get('condition')?.branch).toBe(true)
    expect(byId.get('square')?.join).toBe(false)
    expect(byId.get('square')?.branch).toBe(false)
  })

  it('names every port and keeps required vs optional', () => {
    const generator = nodes.find((node) => node.id === 'generator')
    const inputs = generator?.data.inputs ?? []
    expect(inputs.map((port) => port.name)).toEqual(['value', 'record'])
    expect(inputs.every((port) => !port.required)).toBe(true)
    const gather = nodes.find((node) => node.id === 'gather')
    expect(gather?.data.inputs.every((port) => port.required)).toBe(true)
  })

  it('keys edges by from->to, like the event log', () => {
    expect(edges.map((edge) => edge.id).sort()).toEqual(
      [
        'condition.even->cowsay.value',
        'condition.odd->figlet.value',
        'double.value->gather.double',
        'gather.value->condition.value',
        'generator.value->double.value',
        'generator.value->square.value',
        'square.value->gather.square',
      ],
    )
    const edge = edges.find((candidate) => candidate.id === 'square.value->gather.square')
    expect(edge?.source).toBe('square')
    expect(edge?.target).toBe('gather')
    expect(edge?.sourceHandle).toBe('value')
    expect(edge?.targetHandle).toBe('square')
    expect(edge?.data?.transferCount).toBe(1)
    expect(edge?.data?.from).toBe('square.value')
    expect(edge?.data?.to).toBe('gather.square')
  })

  it('carries run status per node and skips on the unselected branch', () => {
    const byId = new Map(nodes.map((node) => [node.id, node.data.status]))
    expect(byId.get('figlet')).toBe('ok')
    expect(byId.get('cowsay')).toBe('skipped')
  })

  it('flashes exactly the edges of the current wave', () => {
    const mid = replay(bundle.graph, events, 5)
    const flash = new Set(mid.wave)
    const flashed = buildFlowElements(bundle, mid, {}, null, flash).edges.filter(
      (edge) => edge.data?.flash,
    )
    expect(flashed.map((edge) => edge.id).sort()).toEqual([
      'generator.value->double.value',
      'generator.value->square.value',
    ])
    expect(mid.waveIndex).toBe(1)
  })

  it('connects only ports that have an edge', () => {
    const generator = nodes.find((node) => node.id === 'generator')
    expect(generator?.data.outputs[0].connected).toBe(true)
    const gather = nodes.find((node) => node.id === 'gather')
    expect(gather?.data.inputs.every((port) => port.connected)).toBe(true)
    // generator's inputs are run parameters: nothing feeds them
    expect(generator?.data.inputs.every((port) => !port.connected)).toBe(true)
  })
})

describe('nodeListRows', () => {
  it('reports labels, statuses and topology badges', () => {
    const run = replay(bundle.graph, events)
    const rows = nodeListRows(bundle, run)
    const gather = rows.find((row) => row.nodeId === 'gather')
    expect(gather?.label).toBe('Gather')
    expect(gather?.join).toBe(true)
    const figlet = rows.find((row) => row.nodeId === 'figlet')
    expect(figlet?.logCount).toBe(1)
  })
})

describe('layout helpers', () => {
  it('grows node height with the port count', () => {
    const small = nodeSize({ protocol: 1, execution: 'one-shot', inputs: { a: { schema: 's', required: true } }, outputs: {} })
    const large = nodeSize({
      protocol: 1,
      execution: 'one-shot',
      inputs: { a: { schema: 's', required: true }, b: { schema: 's', required: true }, c: { schema: 's', required: true } },
      outputs: {},
    })
    expect(large.height - small.height).toBeGreaterThan(0)
  })

  it('parses sidecar positions and ignores malformed entries', () => {
    expect(parseLayoutSidecar({ a: { x: 1, y: 2 }, b: { x: 'no', y: 3 }, c: 4 })).toEqual({
      a: { x: 1, y: 2 },
    })
    expect(() => parseLayoutSidecar([1, 2])).toThrow(/layout sidecar/)
    expect(() => parseLayoutSidecar('nope')).toThrow(/layout sidecar/)
  })

  it('prefers the bundle layout that ships in the demo run bundle', () => {
    expect(bundle.layout?.generator).toEqual({ x: 0, y: 140 })
    expect(bundle.layout?.figlet).toEqual({ x: 1120, y: 0 })
  })
})
