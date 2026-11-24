/**
 * Canvas positions for a graph (the Layout of GLOSSARY.md): ELK auto-layout by
 * default, overridden by explicit positions from a bundle's `layout` field or a
 * `<graph>.layout.json` sidecar. Layout never affects execution.
 */

import ELK from 'elkjs/lib/elk.bundled.js'
import type { Bundle, Interface, VmDeclaration } from './types'
import { vmFooterHeight } from './vm'

export type Position = { x: number; y: number }
export type Size = { width: number; height: number }
export type Positions = Record<string, Position>

/*
 * Card geometry. NodeCard renders exactly this, top to bottom: the card's top
 * border, a fixed-height header box, the port rows with their padding, the VM
 * rows (vm.ts), and the bottom border.
 *
 * HEADER_HEIGHT = HEAD_BOX + 2 * CARD_BORDER (75 + 3 = 78). Port rows and
 * their handles are both placed from the card's inner (padding) edge: the
 * rows start after HEAD_BOX + PORTS_PADDING_TOP, and portTop() puts handle i
 * at HEADER_HEIGHT + i * PORT_ROW + PORT_ROW / 2. With PORTS_PADDING_TOP =
 * 2 * CARD_BORDER those two offsets are equal, so each handle sits on the
 * centre of its row. The outer height adds up to nodeSize: 2 * CARD_BORDER +
 * HEAD_BOX + PORTS_PADDING_TOP + rows * PORT_ROW + PORTS_PADDING_BOTTOM + VM
 * rows = HEADER_HEIGHT + rows * PORT_ROW + 10 + VM rows. PORT_ROW reaches
 * CSS as --port-row, set on each card.
 */
export const NODE_WIDTH = 248
export const CARD_BORDER = 1.5
export const PORT_ROW = 22
export const HEADER_HEIGHT = 78
/** The header box inside the top border. */
export const HEAD_BOX = HEADER_HEIGHT - 2 * CARD_BORDER
export const PORTS_PADDING_TOP = 2 * CARD_BORDER
/** Space under the port rows; with PORTS_PADDING_TOP, the old 10 px footer. */
export const PORTS_PADDING_BOTTOM = 10 - PORTS_PADDING_TOP
const FOOTER_HEIGHT = PORTS_PADDING_TOP + PORTS_PADDING_BOTTOM

/** Node height follows its port count and VM rows so ELK and the canvas agree. */
export function nodeSize(iface: Interface, vm?: VmDeclaration): Size {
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

  // Partial sidecar: keep explicit nodes exactly where they are and park the
  // auto-laid-out block below them. The long-standing placement (a fixed
  // 64 px under the lowest pinned top edge) stays when it already clears every
  // pinned card; only when it would overlap one is the block pushed below the
  // pinned cards' real bottom edge.
  const gap = 80
  let explicitTop = 0
  let explicitBottom = 0
  for (const [id, position] of Object.entries(explicit)) {
    explicitTop = Math.max(explicitTop, position.y)
    explicitBottom = Math.max(explicitBottom, position.y + sizes[id].height)
  }
  let automaticTop = Infinity
  let automaticLeft = Infinity
  for (const id of free) {
    const position = automatic[id]
    if (!position) continue
    automaticTop = Math.min(automaticTop, position.y)
    automaticLeft = Math.min(automaticLeft, position.x)
  }
  if (!Number.isFinite(automaticTop)) return { ...explicit, ...automatic }
  const shiftX = -automaticLeft
  const placedAt = (shiftY: number): Positions => {
    const merged: Positions = { ...explicit }
    for (const id of free) {
      const position = automatic[id]
      if (position) merged[id] = { x: position.x + shiftX, y: position.y + shiftY }
    }
    return merged
  }
  const usual = placedAt(explicitTop + 64 + gap - automaticTop)
  if (!overlapsAny(free, Object.keys(explicit), usual, sizes)) return usual
  return placedAt(explicitBottom + gap - automaticTop)
}

function overlapsAny(
  moved: string[],
  pinned: string[],
  positions: Positions,
  sizes: Record<string, Size>,
): boolean {
  return moved.some((a) =>
    pinned.some((b) => {
      const pa = positions[a]
      const pb = positions[b]
      if (!pa || !pb) return false
      return (
        pa.x < pb.x + sizes[b].width &&
        pb.x < pa.x + sizes[a].width &&
        pa.y < pb.y + sizes[b].height &&
        pb.y < pa.y + sizes[a].height
      )
    }),
  )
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
