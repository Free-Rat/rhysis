/**
 * Build React Flow elements from a bundle plus replay state. The custom node
 * renders named input/output ports with required vs optional made visible, and
 * join/branch marked; edges carry transfer state for the replay animation.
 */

import type { Edge as FlowEdge, Node as FlowNode } from '@xyflow/react'
import { type Positions, nodeSize } from './layout'
import type { RunState, Transfer } from './reducer'
import {
  type Bundle,
  type Edge,
  type Endpoint,
  type Interface,
  type JsonSchema,
  edgeId,
  endpointId,
} from './types'

export const HEADER_HEIGHT = 78
export const PORT_ROW = 22

export function portTop(index: number): number {
  return HEADER_HEIGHT + index * PORT_ROW + PORT_ROW / 2
}

/** Payloads an input port received, over every edge that writes it. */
export function inputTransfers(bundle: Bundle, run: RunState, nodeId: string, port: string): Transfer[] {
  return portTransfers(bundle, run, (edge) => edge.to, `${nodeId}.${port}`)
}

/** Payloads an output port sent, over every edge that reads it. */
export function outputTransfers(bundle: Bundle, run: RunState, nodeId: string, port: string): Transfer[] {
  return portTransfers(bundle, run, (edge) => edge.from, `${nodeId}.${port}`)
}

function portTransfers(
  bundle: Bundle,
  run: RunState,
  side: (edge: Edge) => Endpoint,
  endpoint: string,
): Transfer[] {
  const transfers: Transfer[] = []
  for (const edge of bundle.graph.edges) {
    if (endpointId(side(edge)) === endpoint) transfers.push(...(run.transfers[edgeId(edge)] ?? []))
  }
  return transfers.sort((a, b) => a.seq - b.seq)
}

export type PortView = {
  name: string
  required: boolean
  sticky: boolean
  description?: string
  schemaPath: string
  schema: JsonSchema | undefined
  connected: boolean
  transferCount: number
}

export type NodeData = {
  nodeId: string
  label: string
  category?: string
  description?: string
  packageName: string
  hash: string
  execution: string
  protocol: number
  status: string
  error?: string
  reason?: string
  logCount: number
  /** The latest activation number; above 1 the node ran several times. */
  activation: number
  join: boolean
  branch: boolean
  inputs: PortView[]
  outputs: PortView[]
  width: number
  height: number
  [key: string]: unknown
}

export type RhysisNode = FlowNode<NodeData, 'rhysis'>

export type EdgeData = {
  edgeId: string
  from: string
  to: string
  label: string
  schemaPath: string
  schema: JsonSchema | undefined
  transferCount: number
  lastData?: unknown
  flash: boolean
  [key: string]: unknown
}

export type Selection =
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edgeId: string }
  | { kind: 'input'; nodeId: string; port: string }
  | { kind: 'output'; nodeId: string; port: string }
  | null

export type FlowElements = {
  nodes: FlowNode<NodeData>[]
  edges: FlowEdge<EdgeData>[]
}

function portViews(
  iface: Interface,
  side: 'inputs' | 'outputs',
  bundle: Bundle,
  nodeId: string,
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
  run: RunState,
): PortView[] {
  return Object.entries(iface[side]).map(([name, spec]) => {
    const endpoint = `${nodeId}.${name}`
    const connected = side === 'inputs' ? incoming.has(endpoint) : outgoing.has(endpoint)
    const transfers = side === 'inputs' ? inputTransfers : outputTransfers
    const transferCount = transfers(bundle, run, nodeId, name).length
    return {
      name,
      required: spec.required,
      sticky: spec.sticky === true,
      description: spec.description,
      schemaPath: spec.schema,
      schema: bundle.schemas[spec.schema],
      connected,
      transferCount,
    }
  })
}

export function buildFlowElements(
  bundle: Bundle,
  run: RunState,
  positions: Positions,
  selection: Selection,
  flashEdges: ReadonlySet<string> = new Set(),
): FlowElements {
  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const edge of bundle.graph.edges) {
    const source = endpointId(edge.from)
    const target = endpointId(edge.to)
    incoming.set(target, [...(incoming.get(target) ?? []), source])
    outgoing.set(source, [...(outgoing.get(source) ?? []), target])
  }

  const nodes: FlowNode<NodeData>[] = Object.entries(bundle.graph.nodes).map(([nodeId]) => {
    const bundleNode = bundle.nodes[nodeId]
    const iface = bundleNode.interface
    const size = nodeSize(iface)
    const runNode = run.nodes[nodeId]
    const inputs = portViews(iface, 'inputs', bundle, nodeId, incoming, outgoing, run)
    const outputs = portViews(iface, 'outputs', bundle, nodeId, incoming, outgoing, run)
    return {
      id: nodeId,
      type: 'rhysis',
      position: positions[nodeId] ?? { x: 0, y: 0 },
      data: {
        nodeId,
        label: iface.label ?? nodeId,
        category: iface.category,
        description: iface.description,
        packageName: bundleNode.package,
        hash: bundleNode.hash,
        execution: iface.execution,
        protocol: iface.protocol,
        status: runNode?.status ?? 'pending',
        error: runNode?.error,
        reason: runNode?.reason,
        logCount: runNode?.logs.length ?? 0,
        activation: runNode?.activation ?? 0,
        join: inputs.filter((port) => port.required && !port.sticky).length > 1,
        branch: outputs.length > 1,
        inputs,
        outputs,
        width: size.width,
        height: size.height,
      },
      selected: selection?.kind === 'node' && selection.nodeId === nodeId,
      width: size.width,
      height: size.height,
    }
  })

  const edges: FlowEdge<EdgeData>[] = bundle.graph.edges.map((edge) => {
    const id = edgeId(edge)
    const transfers = run.transfers[id] ?? []
    const last = transfers[transfers.length - 1]
    const toBundleNode = bundle.nodes[edge.to[0]]
    const spec = toBundleNode?.interface.inputs[edge.to[1]]
    return {
      id,
      source: edge.from[0],
      target: edge.to[0],
      sourceHandle: edge.from[1],
      targetHandle: edge.to[1],
      type: 'smoothstep',
      animated: flashEdges.has(id),
      className: [
        transfers.length > 0 ? 'edge-transferred' : '',
        flashEdges.has(id) ? 'edge-flash' : '',
        selection?.kind === 'edge' && selection.edgeId === id ? 'edge-selected' : '',
      ]
        .filter(Boolean)
        .join(' '),
      data: {
        edgeId: id,
        from: endpointId(edge.from),
        to: endpointId(edge.to),
        label: `${edge.from[1]} → ${edge.to[1]}`,
        schemaPath: spec?.schema ?? '',
        schema: spec ? bundle.schemas[spec.schema] : undefined,
        transferCount: transfers.length,
        lastData: last?.data,
        flash: flashEdges.has(id),
      },
    }
  })

  return { nodes, edges }
}

export function nodeListRows(bundle: Bundle, run: RunState): {
  nodeId: string
  label: string
  status: string
  logCount: number
  join: boolean
  branch: boolean
}[] {
  return Object.entries(bundle.graph.nodes).map(([nodeId]) => {
    const iface = bundle.nodes[nodeId]?.interface
    const inputs = Object.values(iface?.inputs ?? {})
    const outputs = Object.values(iface?.outputs ?? {})
    return {
      nodeId,
      label: iface?.label ?? nodeId,
      status: run.nodes[nodeId]?.status ?? 'pending',
      logCount: run.nodes[nodeId]?.logs.length ?? 0,
      join: inputs.filter((port) => port.required && !port.sticky).length > 1,
      branch: outputs.length > 1,
    }
  })
}
