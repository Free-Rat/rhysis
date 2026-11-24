/**
 * Wire contract types: bundle, graph document, interface and events.
 *
 * See docs/adr/0001-json-graph-documents-replace-nix-graphs.md,
 * docs/adr/0003-runtime-event-stream.md and docs/adr/0005-viewer-and-server-architecture.md.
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

/** A node of a graph document: its catalog package and, optionally, its VM spec. */
export type DocumentNode = {
  package: string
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

export type NodeFinished = EventBase & {
  type: 'node.finished'
  node: string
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

/** The only VM spec schema version understood today (ADR 0010). */
export const VM_SPEC_VERSION = 1

const VM_FIELDS = [
  'version',
  'kind',
  'entrypoint',
  'packages',
  'vcpu',
  'memMiB',
  'diskMiB',
  'deadlineS',
  'network',
  'roles',
  'workspace',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Read a VM spec. Every field is required and nothing is defaulted (ADR
 * 0010), so a spec with a missing, unknown or mistyped field, or an
 * unsupported version, comes back as an `InvalidVmSpec` listing what is
 * wrong. The viewer checks the shape only; bounds, store paths and names are
 * for rhysis-server and stocznia. An absent (or null) value means no VM.
 */
export function parseVmSpec(raw: unknown): VmDeclaration | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return { invalid: true, problems: ['vm is not an object'], raw }
  const problems: string[] = []
  const known: ReadonlySet<string> = new Set(VM_FIELDS)
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) problems.push(`unknown field ${key}`)
  }
  for (const key of VM_FIELDS) {
    if (!(key in raw)) problems.push(`${key} is missing`)
  }
  const field = (key: string, ok: boolean, expected: string) => {
    if (key in raw && !ok) problems.push(`${key} must be ${expected}`)
  }
  if ('version' in raw) {
    if (!Number.isInteger(raw.version)) problems.push('version must be an integer')
    else if (raw.version !== VM_SPEC_VERSION) {
      problems.push(`version ${String(raw.version)} is not supported (expected ${VM_SPEC_VERSION})`)
    }
  }
  field('kind', raw.kind === 'worker' || raw.kind === 'service', '"worker" or "service"')
  if ('entrypoint' in raw) {
    const entrypoint = raw.entrypoint
    if (!isPlainObject(entrypoint)) {
      problems.push('entrypoint must be an object { path, args }')
    } else {
      for (const key of Object.keys(entrypoint)) {
        if (key !== 'path' && key !== 'args') problems.push(`unknown field entrypoint.${key}`)
      }
      if (!('path' in entrypoint)) problems.push('entrypoint.path is missing')
      else if (typeof entrypoint.path !== 'string') problems.push('entrypoint.path must be a string')
      if (!('args' in entrypoint)) problems.push('entrypoint.args is missing')
      else if (!isStringList(entrypoint.args)) {
        problems.push('entrypoint.args must be a list of strings')
      }
    }
  }
  field('packages', isStringList(raw.packages), 'a list of strings')
  for (const key of ['vcpu', 'memMiB', 'diskMiB', 'deadlineS']) {
    field(key, isCount(raw[key]), 'a non-negative integer')
  }
  field('network', typeof raw.network === 'string', 'a string')
  field('roles', isStringList(raw.roles), 'a list of strings')
  field('workspace', typeof raw.workspace === 'boolean', 'true or false')
  if (problems.length > 0) return { invalid: true, problems, raw }
  const entrypoint = raw.entrypoint as { path: string; args: string[] }
  return {
    version: raw.version as number,
    kind: raw.kind as VmKind,
    entrypoint: { path: entrypoint.path, args: [...entrypoint.args] },
    packages: [...(raw.packages as string[])],
    vcpu: raw.vcpu as number,
    memMiB: raw.memMiB as number,
    diskMiB: raw.diskMiB as number,
    deadlineS: raw.deadlineS as number,
    network: raw.network as string,
    roles: [...(raw.roles as string[])],
    workspace: raw.workspace as boolean,
  }
}

export function normalizeDocument(raw: unknown): Document {
  const doc = asRecord(raw)
  const nodes: Record<string, DocumentNode> = {}
  for (const [id, value] of Object.entries(asRecord(doc.nodes))) {
    const node = asRecord(value)
    const vm = parseVmSpec(node.vm)
    nodes[id] = { package: asString(node.package), ...(vm ? { vm } : {}) }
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
    nodes[id] = {
      package: asString(node.package),
      hash: asString(node.hash),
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

export function edgeId(edge: Edge): string {
  return endpointId(edge.to)
}

export type FlowEndpoint = {
  nodeId: string
  port: string
  edgeId: string
}
