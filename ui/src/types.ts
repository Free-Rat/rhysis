/**
 * Wire contract types: bundle, graph document, interface and events.
 *
 * See docs/adr/0001-json-graph-documents-replace-nix-graphs.md,
 * docs/adr/0003-runtime-event-stream.md, docs/adr/0005-viewer-and-server-architecture.md
 * and docs/adr/0013-native-cycles-and-event-protocol-2.md.
 */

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

/**
 * A port of a node: payload schema path, whether a run must supply it, and
 * whether an input keeps its last value across activations (sticky).
 */
export type Port = {
  schema: string
  required: boolean
  sticky?: boolean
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

/** The declarative graph as authored: nodes named by catalog package, and edges. */
export type Document = {
  version: number
  nodes: Record<string, { package: string }>
  edges: Edge[]
  /** Optional run limits (ADR 0013); absent means unlimited. */
  limits?: { max_activations: number }
}

/** One node of a bundle: its catalog package, store hash and resolved interface. */
export type BundleNode = {
  package: string
  hash: string
  interface: Interface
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
export type NodeStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped'

export type EventBase = {
  run: string
  timestamp: number
}

export type RunStarted = EventBase & {
  type: 'run.started'
  protocol: number
  graph: string
  inputs: Record<string, JsonValue>
}

/** `activation` counts a node's runs from 1; a node in a loop runs more than once. */
export type NodeStarted = EventBase & {
  type: 'node.started'
  node: string
  activation: number
}

export type NodeLog = EventBase & {
  type: 'node.log'
  node: string
  activation: number
  line: string
}

export type EdgeTransferred = EventBase & {
  type: 'edge.transferred'
  /** Edge id `from->to` (see `edgeId`): an input port may have several writers. */
  edge: string
  from: string
  to: string
  /** The activation of the source node that sent the payload. */
  activation: number
  data: JsonValue
}

export type NodeFinished = EventBase & {
  type: 'node.finished'
  node: string
  activation: number
  status: RunStatus
  exit_code: number | null
  error?: string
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
    ...(port.sticky === true ? { sticky: true } : {}),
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

export function normalizeDocument(raw: unknown): Document {
  const doc = asRecord(raw)
  const nodes: Record<string, { package: string }> = {}
  for (const [id, value] of Object.entries(asRecord(doc.nodes))) {
    nodes[id] = { package: asString(asRecord(value).package) }
  }
  const edges: Edge[] = (Array.isArray(doc.edges) ? doc.edges : []).map((rawEdge) => {
    const edge = asRecord(rawEdge)
    return { from: normalizeEndpoint(edge.from), to: normalizeEndpoint(edge.to) }
  })
  const limits = asRecord(doc.limits)
  return {
    version: asNumber(doc.version, 1),
    nodes,
    edges,
    ...(typeof limits.max_activations === 'number' ? { limits: { max_activations: limits.max_activations } } : {}),
  }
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
  const nodes: Record<string, BundleNode> = {}
  for (const [id, value] of Object.entries(asRecord(root.nodes))) {
    const node = asRecord(value)
    nodes[id] = {
      package: asString(node.package),
      hash: asString(node.hash),
      interface: normalizeInterface(node.interface),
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
    graph: normalizeDocument(root.graph),
    hash: asString(root.hash),
    nodes,
    schemas,
    ...(events && events.length > 0 ? { events } : {}),
    ...(Object.keys(layout).length > 0 ? { layout } : {}),
  }
}

export async function parseBundleFile(file: File): Promise<Bundle> {
  const text = await file.text()
  try {
    return parseBundle(JSON.parse(text))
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

/** The edge id the engine uses in events: `from.port->to.port`. */
export function edgeId(edge: Edge): string {
  return `${endpointId(edge.from)}->${endpointId(edge.to)}`
}

export type FlowEndpoint = {
  nodeId: string
  port: string
  edgeId: string
}
