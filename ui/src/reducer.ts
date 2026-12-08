/**
 * The replay reducer: fold a run's event log (ADR 0003, protocol 2 of ADR 0013)
 * into UI state.
 *
 * One reducer serves both replay of a recorded log and a live run fed over
 * SSE, so the two views cannot drift: `applyEvent` is a pure fold over the
 * events, and the cursor models a scrub position in the log. The engine routes
 * messages after each step, so transfers arrive in bursts; `wave` exposes the
 * burst currently being applied and `waveIndex` changes once per burst, which is
 * what the canvas animates. A node in a loop runs several times: its state is
 * that of its latest activation, plus the count.
 */

import {
  type Document,
  type Event,
  type JsonValue,
  type NodeStatus,
  edgeId,
} from './types'

export type Transfer = {
  from: string
  to: string
  /** The activation of the source node that sent it. */
  activation: number
  data: JsonValue
  timestamp: number
  /** Position of its event in the log, so merged transfer lists keep log order. */
  seq: number
}

export type LogLine = {
  activation: number
  line: string
}

export type NodeRunState = {
  status: NodeStatus
  /** The latest activation number; 0 before the node first starts. */
  activation: number
  logs: LogLine[]
  error?: string
  exitCode?: number | null
  reason?: string
  startedAt?: number
  finishedAt?: number
}

export type RunState = {
  run: string
  graph: string
  status: 'idle' | 'running' | 'ok' | 'failed'
  inputs: Record<string, JsonValue>
  outputs: { port: string; data: JsonValue }[]
  error?: string
  nodes: Record<string, NodeRunState>
  /** Payloads that crossed each edge, keyed by edge id (`from->to`). */
  transfers: Record<string, Transfer[]>
  /** Events folded in so far: the replay cursor. */
  cursor: number
  /** Edge ids of the most recent contiguous `edge.transferred` burst. */
  wave: string[]
  /** Increments once per transfer burst; an animation key for the canvas. */
  waveIndex: number
  /** True while the cursor sits inside a transfer burst. */
  inWave: boolean
  startedAt?: number
  finishedAt?: number
}

function emptyNodeState(): NodeRunState {
  return { status: 'pending', activation: 0, logs: [] }
}

/** State before any event: every node pending, no transfer on any edge. */
export function initialRunState(graph: Document): RunState {
  const nodes: Record<string, NodeRunState> = {}
  for (const id of Object.keys(graph.nodes)) nodes[id] = emptyNodeState()
  const transfers: Record<string, Transfer[]> = {}
  for (const edge of graph.edges) transfers[edgeId(edge)] = []
  return {
    run: '',
    graph: '',
    status: 'idle',
    inputs: {},
    outputs: [],
    nodes,
    transfers,
    cursor: 0,
    wave: [],
    waveIndex: 0,
    inWave: false,
  }
}

function ensureNode(state: RunState, id: string): NodeRunState {
  return state.nodes[id] ?? emptyNodeState()
}

function withNode(
  state: RunState,
  id: string,
  update: (node: NodeRunState) => NodeRunState,
): RunState {
  return {
    ...state,
    nodes: { ...state.nodes, [id]: update(ensureNode(state, id)) },
  }
}

/** Fold one event in. Pure: the input state is never mutated. */
export function applyEvent(state: RunState, event: Event): RunState {
  const cursor = state.cursor + 1
  switch (event.type) {
    case 'run.started':
      return {
        ...state,
        run: event.run,
        graph: event.graph,
        status: 'running',
        inputs: event.inputs ?? {},
        startedAt: event.timestamp,
        cursor,
        inWave: false,
      }
    case 'node.started':
      // A new activation replaces the previous one's outcome; logs accumulate.
      return {
        ...withNode(state, event.node, (node) => ({
          ...node,
          status: 'running',
          activation: event.activation,
          startedAt: event.timestamp,
          finishedAt: undefined,
          exitCode: undefined,
          error: undefined,
        })),
        cursor,
        inWave: false,
      }
    case 'node.log':
      return {
        ...withNode(state, event.node, (node) => ({
          ...node,
          logs: [...node.logs, { activation: event.activation, line: event.line }],
        })),
        cursor,
        inWave: false,
      }
    case 'edge.transferred': {
      const edge = event.edge
      const transfer: Transfer = {
        from: event.from,
        to: event.to,
        activation: event.activation,
        data: event.data,
        timestamp: event.timestamp,
        seq: state.cursor,
      }
      const transfers = { ...state.transfers, [edge]: [...(state.transfers[edge] ?? []), transfer] }
      // A burst of consecutive transfers is one wave: the first transfer after
      // any other event opens a new one.
      const wave = state.inWave
        ? state.wave.includes(edge)
          ? state.wave
          : [...state.wave, edge]
        : [edge]
      const waveIndex = state.inWave ? state.waveIndex : state.waveIndex + 1
      return { ...state, transfers, wave, waveIndex, inWave: true, cursor }
    }
    case 'node.finished':
      return {
        ...withNode(state, event.node, (node) => ({
          ...node,
          status: event.status === 'ok' ? 'ok' : 'failed',
          exitCode: event.exit_code,
          error: event.error,
          finishedAt: event.timestamp,
        })),
        cursor,
        inWave: false,
      }
    case 'node.skipped':
      return {
        ...withNode(state, event.node, (node) => ({
          ...node,
          status: 'skipped',
          reason: event.reason,
          finishedAt: event.timestamp,
        })),
        cursor,
        inWave: false,
      }
    case 'run.finished':
      return {
        ...state,
        status: event.status,
        outputs: event.outputs ?? [],
        error: event.error,
        finishedAt: event.timestamp,
        cursor,
        inWave: false,
      }
    default:
      return { ...state, cursor }
  }
}

/** Fold `events[from..to)` into `state`. `to` is exclusive. */
export function applyEvents(state: RunState, events: Event[], from = 0, to = events.length): RunState {
  let next = state
  const end = Math.max(from, Math.min(to, events.length))
  for (let i = from; i < end; i++) {
    next = applyEvent(next, events[i])
  }
  return next
}

/** Replay `events[0..cursor)` from an empty state for `graph`. */
export function replay(graph: Document, events: Event[], cursor = events.length): RunState {
  return applyEvents(initialRunState(graph), events, 0, Math.max(0, Math.min(cursor, events.length)))
}

/**
 * One play tick: advance through the whole contiguous run of events of the
 * same type. Transfers route in bursts per wave (ADR-0003), so this steps a
 * wave of transfers as one animated unit; lifecycle events batch likewise.
 */
export function nextTick(events: Event[], cursor: number): number {
  if (cursor >= events.length) return cursor
  const type = events[cursor].type
  let next = cursor + 1
  while (next < events.length && events[next].type === type) next++
  return next
}

/** One step: advance exactly one event. */
export function nextStep(events: Event[], cursor: number): number {
  return Math.min(cursor + 1, events.length)
}

/**
 * Place one SSE-delivered event into the in-memory log. The server's SSE `id`
 * is the zero-based offset in events.jsonl, so a reconnect can replace an event
 * in place and a gap-filling replay stays idempotent.
 */
export function upsertEvent(events: Event[], event: Event, offset: number): Event[] {
  if (offset >= 0 && offset < events.length) {
    const next = events.slice()
    next[offset] = event
    return next
  }
  return [...events, event]
}

export function isFinished(state: RunState): boolean {
  return state.status === 'ok' || state.status === 'failed'
}

export function nodeStatusCounts(state: RunState): Record<NodeStatus | 'total', number> {
  const counts: Record<NodeStatus | 'total', number> = {
    total: 0,
    pending: 0,
    running: 0,
    ok: 0,
    failed: 0,
    skipped: 0,
  }
  for (const node of Object.values(state.nodes)) {
    counts[node.status]++
    counts.total++
  }
  return counts
}
