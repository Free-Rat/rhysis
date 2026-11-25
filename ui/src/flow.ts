/**
 * Build React Flow elements from a bundle plus replay state. The custom node
 * renders named input/output ports with required vs optional made visible, and
 * join/branch marked; edges carry transfer state for the replay animation.
 */

import { MarkerType, type Edge as FlowEdge, type Node as FlowNode } from '@xyflow/react'
import { HEADER_HEIGHT, PORT_ROW, type Positions, nodeSize } from './layout'
import type { RunState } from './reducer'
import {
  type Bundle,
  type Interface,
  type JsonSchema,
  type VmDeclaration,
  edgeId,
  endpointId,
  isInvalidVm,
} from './types'
import { isPrivileged } from './vm'

export function portTop(index: number): number {
  return HEADER_HEIGHT + index * PORT_ROW + PORT_ROW / 2
}

export type PortView = {
  name: string
  required: boolean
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
  join: boolean
  branch: boolean
  /** The node's VM spec (ADR 0010), when it declares one. */
  vm?: VmDeclaration
  /** The VM may get a role or network access. */
  privileged: boolean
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
    let transferCount = 0
    if (side === 'inputs') {
      transferCount = (run.transfers[endpoint] ?? []).length
    } else {
      for (const edge of bundle.graph.edges) {
        if (endpointId(edge.from) === endpoint) {
          transferCount += (run.transfers[edgeId(edge)] ?? []).length
        }
      }
    }
    return {
      name,
      required: spec.required,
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
    const size = nodeSize(iface, bundleNode.vm)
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
        join: inputs.filter((port) => port.required).length > 1,
        branch: outputs.length > 1,
        ...(bundleNode.vm ? { vm: bundleNode.vm } : {}),
        privileged: isPrivileged(bundleNode.vm),
        inputs,
        outputs,
        width: size.width,
        height: size.height,
      },
      selected: selection?.kind === 'node' && selection.nodeId === nodeId,
      ...(bundleNode.vm ? { ariaLabel: nodeAriaLabel(iface.label ?? nodeId, bundleNode.vm) } : {}),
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
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: '#4a4a52' },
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
  vm: boolean
  privileged: boolean
}[] {
  return Object.entries(bundle.graph.nodes).map(([nodeId]) => {
    const iface = bundle.nodes[nodeId]?.interface
    const vm = bundle.nodes[nodeId]?.vm
    const inputs = Object.values(iface?.inputs ?? {})
    const outputs = Object.values(iface?.outputs ?? {})
    return {
      nodeId,
      label: iface?.label ?? nodeId,
      status: run.nodes[nodeId]?.status ?? 'pending',
      logCount: run.nodes[nodeId]?.logs.length ?? 0,
      join: inputs.filter((port) => port.required).length > 1,
      branch: outputs.length > 1,
      vm: vm !== undefined,
      privileged: isPrivileged(vm),
    }
  })
}

/** The canvas node's accessible name: its label, and its VM and privileged state. */
export function nodeAriaLabel(label: string, vm: VmDeclaration | undefined): string {
  if (vm === undefined) return label
  const parts = [label, isInvalidVm(vm) ? 'invalid VM spec' : 'VM']
  if (isPrivileged(vm)) parts.push('privileged')
  return parts.join(', ')
}
