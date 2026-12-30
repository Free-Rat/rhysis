/**
 * Wire contract types: bundle, graph document, interface and events.
 *
 * See docs/adr/0001-json-graph-documents-replace-nix-graphs.md,
 * docs/adr/0003-runtime-event-stream.md and docs/adr/0005-viewer-and-server-architecture.md.
 */

import { parseVmSpec } from './vm-validation'

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonSchema = {
  $schema?: string
  $id?: string
  type?: string | string[]
  title?: string
  description?: string
  default?: JsonValue
  enum?: JsonValue[]
  properties?: Record<string, JsonSchema>
  items?: JsonSchema
  required?: string[]
  minimum?: number
  maximum?: number
  [key: string]: JsonValue | JsonSchema | JsonSchema[] | undefined
};

/** A port of a node: payload schema path, whether a run must supply it. */
export type Port = {
  schema: string
  required: boolean
  description?: string
}

export type Interface = {
  protocol: number
  execution: string
  inputs: Record<string, Port>
  outputs: Record<string, Port>
  label?: string
  description?: string
  category?: string
}

/** An endpoint of an edge, written `[node, port]` in documents and `node.port` in ids. */
export type Endpoint = readonly [string, string]

export function endpointId(endpoint: Endpoint): string {
  return `${endpoint[0]}.${endpoint[1]}`
}

export type Edge = {
  from: Endpoint
  to: Endpoint
}

/**
 * The VM spec of ADR 0010: the microVM a node (or the graph itself) asks for.
 * Field order follows the ADR table; names match the wire format.
 */
export type VmSpec = {
  version: number
  /** `worker` (transient) or `service` (persistent). */
  kind: VmKind
  entrypoint: { path: string; args: string[] }
  /** Extra store paths beyond the entrypoint's own closure. */
  packages: string[]
  vcpu: number
  memMiB: number
  /** Writable store layer, MiB; `0` means the read-only store only. */
  diskMiB: number
  deadlineS: number
  /** Network profile name; `none` means no network. */
  network: string
  /** Roles (OpenBao AppRoles) the VM may get an identity for. */
  roles: string[]
  workspace: boolean
}

export type VmKind = 'worker' | 'service'

/**
 * A `vm` value that is not a valid spec: kept as written with what is wrong,
 * so the viewer never shows made-up values for it.
 */
export type InvalidVmSpec = {
  invalid: true
  problems: string[]
  raw: unknown
}

/** What a document says about a VM: a valid spec, or an invalid one. */
export type VmDeclaration = VmSpec | InvalidVmSpec

export function isInvalidVm(vm: VmDeclaration | undefined): vm is InvalidVmSpec {
  return vm !== undefined && 'invalid' in vm && vm.invalid === true
}

/** A catalog package name, or that name pinned to one catalog build's hash. */
export type PackageRef = string | { name: string; hash: string }

/** A node of a graph document: its catalog package and, optionally, its VM spec. */
export type DocumentNode = {
  package: PackageRef
  vm?: VmDeclaration
}

/** The declarative graph as authored: nodes named by catalog package, and edges. */
export type Document = {
  version: number
  /** The graph's own execution host (the graph VM, ADR 0007 and 0010). */
  vm?: VmDeclaration
  nodes: Record<string, DocumentNode>
  edges: Edge[]
}

/** One node of a bundle: its catalog package, store hash and resolved interface. */
export type BundleNode = {
  package: string
  hash: string
  interface: Interface
  /** The node's VM spec, always the one in the graph document (ADR 0010). */
  vm?: VmDeclaration
}

export type Bundle = {
  version: 1
  graph: Document
  hash: string
  nodes: Record<string, BundleNode>
  schemas: Record<string, JsonSchema>
  events?: Event[]
  layout?: Record<string, { x: number; y: number }>
}

export type RunStatus = 'ok' | 'failed'
/** `unknown`: the run is over, but the log has no result for the node. */
export type NodeStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped' | 'unknown'

export type EventBase = {
  run: string
  timestamp: number
}

export type RunStarted = EventBase & {
  type: 'run.started'
  protocol: number
  graph: string
  inputs: Record<string, JsonValue>
  /** Set together, on a nested run only; for inspection (ADR 0003). */
  parent_run?: string
  parent_node?: string
}

export type NodeStarted = EventBase & {
  type: 'node.started'
  node: string
}

export type NodeLog = EventBase & {
  type: 'node.log'
  node: string
  line: string
}

export type EdgeTransferred = EventBase & {
  type: 'edge.transferred'
  /** Destination endpoint id (`node.port`): each input has exactly one writer. */
  edge: string
  from: string
  to: string
  data: JsonValue
}

/**
 * A payload the engine rejected against its port's JSON Schema. The engine is
 * the only validator: the viewer shows these as given, never re-validates and
 * never reads them out of `message` or `error` strings.
 */
export type PayloadError = {
  node: string
  port: string
  direction: 'input' | 'output'
  /** RFC 6901 JSON Pointer into the payload; `''` is the payload itself. */
  pointer: string
  /** The port's schema file. */
  schema: string
  /** JSON Pointer of the failing keyword inside the schema. */
  keyword: string
  reason: string
}

/** A wire payload error, or undefined when it is not one (old logs have none). */
export function parsePayloadError(raw: unknown): PayloadError | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const keys = ['node', 'port', 'direction', 'pointer', 'schema', 'keyword', 'reason'] as const
  if (!keys.every((key) => typeof value[key] === 'string')) return undefined
  if (value.direction !== 'input' && value.direction !== 'output') return undefined
  const result = {} as Record<string, string>
  for (const key of keys) result[key] = value[key] as string
  return result as PayloadError
}

export function parsePayloadErrors(raw: unknown): PayloadError[] {
  if (!Array.isArray(raw)) return []
  return raw.map(parsePayloadError).filter((error): error is PayloadError => error !== undefined)
}

export type NodeFinished = EventBase & {
  type: 'node.finished'
  node: string
  status: RunStatus
  exit_code: number | null
  error?: string
  payload_error?: unknown
}

export type NodeSkipped = EventBase & {
  type: 'node.skipped'
  node: string
  reason: string
}

export type RunFinished = EventBase & {
  type: 'run.finished'
  status: RunStatus
  outputs: { port: string; data: JsonValue }[]
  error?: string
  payload_errors?: unknown
}

export type Event =
  | RunStarted
  | NodeStarted
  | NodeLog
  | EdgeTransferred
  | NodeFinished
  | NodeSkipped
  | RunFinished

export type EventType = Event['type']

const EVENT_TYPES: ReadonlySet<string> = new Set([
  'run.started',
  'node.started',
  'node.log',
  'edge.transferred',
  'node.finished',
  'node.skipped',
  'run.finished',
])

export function isEvent(value: unknown): value is Event {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    EVENT_TYPES.has((value as { type: string }).type)
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function normalizePort(raw: unknown): Port {
  const port = asRecord(raw)
  return {
    schema: asString(port.schema),
    // The contract defaults `required` to true.
    required: port.required === undefined ? true : Boolean(port.required),
    ...(typeof port.description === 'string' ? { description: port.description } : {}),
  }
}

function normalizePorts(raw: unknown): Record<string, Port> {
  const ports: Record<string, Port> = {}
  for (const [name, value] of Object.entries(asRecord(raw))) {
    ports[name] = normalizePort(value)
  }
  return ports
}

export function normalizeInterface(raw: unknown): Interface {
  const iface = asRecord(raw)
  const result: Interface = {
    protocol: asNumber(iface.protocol, 1),
    execution: asString(iface.execution, 'one-shot'),
    inputs: normalizePorts(iface.inputs),
    outputs: normalizePorts(iface.outputs),
  }
  if (typeof iface.label === 'string') result.label = iface.label
  if (typeof iface.description === 'string') result.description = iface.description
  if (typeof iface.category === 'string') result.category = iface.category
  return result
}

function normalizeEndpoint(raw: unknown): Endpoint {
  if (Array.isArray(raw)) {
    return [asString(raw[0]), asString(raw[1])] as const
  }
  const endpoint = asRecord(raw)
  return [asString(endpoint.node), asString(endpoint.port)] as const
}

/** A pin is kept as written; anything else is read as a bare name. */
function normalizePackage(raw: unknown): PackageRef {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const pin = raw as Record<string, unknown>
    return { name: asString(pin.name), hash: asString(pin.hash) }
  }
  return asString(raw)
}

export function normalizeDocument(raw: unknown): Document {
  const doc = asRecord(raw)
  const nodes: Record<string, DocumentNode> = {}
  for (const [id, value] of Object.entries(asRecord(doc.nodes))) {
    const node = asRecord(value)
    const vm = parseVmSpec(node.vm)
    nodes[id] = { package: normalizePackage(node.package), ...(vm ? { vm } : {}) }
  }
  const edges: Edge[] = (Array.isArray(doc.edges) ? doc.edges : []).map((rawEdge) => {
    const edge = asRecord(rawEdge)
    return { from: normalizeEndpoint(edge.from), to: normalizeEndpoint(edge.to) }
  })
  const vm = parseVmSpec(doc.vm)
  return { version: asNumber(doc.version, 1), ...(vm ? { vm } : {}), nodes, edges }
}

/**
 * Parse a bundle from JSON, filling in contract defaults. Throws a readable
 * `Error` when the value is not a bundle at all.
 */
export function parseBundle(raw: unknown): Bundle {
  const root = asRecord(raw)
  if (root.graph === undefined || root.nodes === undefined) {
    throw new Error('not a bundle: expected { version, graph, hash, nodes, schemas }')
  }
  const graph = normalizeDocument(root.graph)
  const nodes: Record<string, BundleNode> = {}
  for (const [id, value] of Object.entries(asRecord(root.nodes))) {
    const node = asRecord(value)
    // The spec lives in the graph document (ADR 0010), which the graph hash
    // covers; any `vm` on the bundle node itself is ignored.
    const vm = graph.nodes[id]?.vm
    // Likewise a pinned node's identity is the pin in the hashed document, not
    // whatever the bundle node says.
    const pin = graph.nodes[id]?.package
    nodes[id] = {
      package: typeof pin === 'object' ? pin.name : asString(node.package),
      hash: typeof pin === 'object' ? pin.hash : asString(node.hash),
      interface: normalizeInterface(node.interface),
      ...(vm ? { vm } : {}),
    }
  }
  const schemas: Record<string, JsonSchema> = {}
  for (const [path, value] of Object.entries(asRecord(root.schemas))) {
    schemas[path] = asRecord(value) as JsonSchema
  }
  const events = Array.isArray(root.events) ? root.events.filter(isEvent) : undefined
  const layout: Record<string, { x: number; y: number }> = {}
  for (const [id, value] of Object.entries(asRecord(root.layout))) {
    const position = asRecord(value)
    if (typeof position.x === 'number' && typeof position.y === 'number') {
      layout[id] = { x: position.x, y: position.y }
    }
  }
  return {
    version: 1,
    graph,
    hash: asString(root.hash),
    nodes,
    schemas,
    ...(events && events.length > 0 ? { events } : {}),
    ...(Object.keys(layout).length > 0 ? { layout } : {}),
  }
}

/**
 * JSON from bytes, refusing malformed UTF-8 and a leading BOM as the engine
 * (serde_json) does; a lenient decode would turn the first into U+FFFD and
 * drop the second, and accept the bundle.
 */
export function parseJsonBytes(bytes: ArrayBuffer, name: string): unknown {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(`${name} is not valid UTF-8`)
  }
  return JSON.parse(text)
}

export async function parseBundleFile(file: File): Promise<Bundle> {
  const bytes = await file.arrayBuffer()
  try {
    return parseBundle(parseJsonBytes(bytes, file.name))
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${file.name} is not valid JSON: ${error.message}`)
    }
    throw error
  }
}

/** Input ports no edge feeds: the parameters a run must supply. */
export function unconnectedInputs(bundle: Bundle): { node: string; port: string; spec: Port }[] {
  const connected = new Set(bundle.graph.edges.map((edge) => endpointId(edge.to)))
  const result: { node: string; port: string; spec: Port }[] = []
  for (const [nodeId, node] of Object.entries(bundle.nodes)) {
    for (const [port, spec] of Object.entries(node.interface.inputs)) {
      if (!connected.has(`${nodeId}.${port}`)) {
        result.push({ node: nodeId, port, spec })
      }
    }
  }
  return result
}

export function edgeId(edge: Edge): string {
  return endpointId(edge.to)
}

export type FlowEndpoint = {
  nodeId: string
  port: string
  edgeId: string
}
