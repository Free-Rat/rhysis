/**
 * Canvas positions for a graph (the Layout of GLOSSARY.md): ELK auto-layout by
 * default, overridden by explicit positions from a bundle's `layout` field or a
 * `<graph>.layout.json` sidecar. Layout never affects execution.
 */

import ELK from 'elkjs/lib/elk.bundled.js'
import type { Bundle, Interface, VmSpec } from './types'
import { vmFooterHeight } from './vm'

export type Position = { x: number; y: number }
export type Size = { width: number; height: number }
export type Positions = Record<string, Position>

export const NODE_WIDTH = 248
const PORT_ROW = 22
const HEADER_HEIGHT = 78
const FOOTER_HEIGHT = 10

/** Node height follows its port count and VM rows so ELK and the canvas agree. */
export function nodeSize(iface: Interface, vm?: VmSpec): Size {
  const rows = Math.max(Object.keys(iface.inputs).length, Object.keys(iface.outputs).length)
  return {
    width: NODE_WIDTH,
    height: HEADER_HEIGHT + Math.max(rows, 1) * PORT_ROW + FOOTER_HEIGHT + vmFooterHeight(vm),
  }
}

/**
 * Layout every node. Explicit positions (bundle layout or sidecar) win; the
 * rest is auto-laid-out with ELK and parked below the explicit block when the
 * sidecar covers only some nodes.
 */
export async function layoutGraph(
  bundle: Bundle,
  overrides: Positions = {},
): Promise<Positions> {
  const ids = Object.keys(bundle.graph.nodes)
  const sizes: Record<string, Size> = {}
  for (const id of ids) {
    sizes[id] = nodeSize(
      bundle.nodes[id]?.interface ?? {
        protocol: 1,
        execution: 'one-shot',
        inputs: {},
        outputs: {},
      },
      bundle.nodes[id]?.vm,
    )
  }

  const explicit: Positions = {}
  for (const id of ids) {
    const position = overrides[id] ?? bundle.layout?.[id]
    if (position) explicit[id] = position
  }

  const free = ids.filter((id) => !explicit[id])
  const automatic = free.length > 0 ? await elkLayout(free, bundle, sizes) : {}

  if (free.length === 0) return explicit
  if (Object.keys(explicit).length === 0) return automatic

  // Partial sidecar: keep explicit nodes exactly where they are and move the
  // auto-laid-out ones clear of them.
  let explicitBottom = 0
  for (const position of Object.values(explicit)) {
    explicitBottom = Math.max(explicitBottom, position.y + 64)
  }
  let automaticTop = Infinity
  let automaticLeft = Infinity
  for (const id of free) {
    const position = automatic[id]
    if (!position) continue
    automaticTop = Math.min(automaticTop, position.y)
    automaticLeft = Math.min(automaticLeft, position.x)
  }
  const shiftY = Number.isFinite(automaticTop) ? explicitBottom + 80 - automaticTop : 0
  const shiftX = Number.isFinite(automaticLeft) ? -automaticLeft : 0
  const merged: Positions = { ...explicit }
  for (const id of free) {
    const position = automatic[id]
    if (position) merged[id] = { x: position.x + shiftX, y: position.y + shiftY }
  }
  return merged
}

async function elkLayout(
  ids: string[],
  bundle: Bundle,
  sizes: Record<string, Size>,
): Promise<Positions> {
  const idSet = new Set(ids)
  const elk = new ELK()
  const result = await elk.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': '48',
      'elk.layered.spacing.nodeNodeBetweenLayers': '96',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    },
    children: ids.map((id) => ({
      id,
      width: sizes[id]?.width ?? NODE_WIDTH,
      height: sizes[id]?.height ?? 120,
    })),
    edges: bundle.graph.edges
      .filter((edge) => idSet.has(edge.from[0]) && idSet.has(edge.to[0]))
      .map((edge) => ({
        id: `${edge.from[0]}.${edge.from[1]}->${edge.to[0]}.${edge.to[1]}`,
        sources: [edge.from[0]],
        targets: [edge.to[0]],
      })),
  })

  const positions: Positions = {}
  for (const child of result.children ?? []) {
    positions[child.id] = { x: child.x ?? 0, y: child.y ?? 0 }
  }
  for (const id of ids) {
    if (!positions[id]) positions[id] = { x: 0, y: 0 }
  }
  return positions
}

/** Parse a layout sidecar: `{ "<nodeId>": { "x": n, "y": n } }`. */
export function parseLayoutSidecar(raw: unknown): Positions {
  const positions: Positions = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('layout sidecar must be a JSON object of { x, y } positions')
  }
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue
    const { x, y } = value as { x?: unknown; y?: unknown }
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      positions[id] = { x, y }
    }
  }
  return positions
}
