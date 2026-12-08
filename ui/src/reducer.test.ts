import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  applyEvent,
  applyEvents,
  initialRunState,
  isFinished,
  nextStep,
  nextTick,
  nodeStatusCounts,
  replay,
  upsertEvent,
} from './reducer'
import { buildFlowElements, inputTransfers, outputTransfers } from './flow'
import {
  type Event,
  type RunStarted,
  parseBundle,
  unconnectedInputs,
} from './types'

const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples')
const bundle = parseBundle(
  JSON.parse(readFileSync(join(examplesDir, 'parallel-run.bundle.json'), 'utf8')),
)
const plainBundle = parseBundle(
  JSON.parse(readFileSync(join(examplesDir, 'parallel.bundle.json'), 'utf8')),
)
const events = bundle.events as Event[]

const base = { run: 'r1', timestamp: 1000 }
// Node events and transfers carry the activation they belong to.
const act = { ...base, activation: 1 }

const started: RunStarted = {
  ...base,
  type: 'run.started',
  protocol: 1,
  graph: 'hash-1',
  inputs: { 'generator.value': 17 },
}

describe('initialRunState', () => {
  it('marks every node pending and every edge empty', () => {
    const state = initialRunState(bundle.graph)
    expect(Object.keys(state.nodes).sort()).toEqual(
      ['condition', 'cowsay', 'double', 'figlet', 'gather', 'generator', 'square'],
    )
    expect(state.nodes.generator.status).toBe('pending')
    expect(state.transfers['square.value->gather.square']).toEqual([])
    expect(state.status).toBe('idle')
    expect(state.cursor).toBe(0)
    expect(state.wave).toEqual([])
    expect(state.waveIndex).toBe(0)
  })
})

describe('applyEvent', () => {
  it('run.started records run, graph, inputs and running status', () => {
    const state = applyEvent(initialRunState(bundle.graph), started)
    expect(state.run).toBe('r1')
    expect(state.graph).toBe('hash-1')
    expect(state.inputs).toEqual({ 'generator.value': 17 })
    expect(state.status).toBe('running')
    expect(state.cursor).toBe(1)
    expect(state.startedAt).toBe(1000)
    expect(isFinished(state)).toBe(false)
  })

  it('node.started moves a node to running', () => {
    const state = applyEvent(initialRunState(bundle.graph), {
      ...act,
      type: 'node.started',
      node: 'generator',
    })
    expect(state.nodes.generator.status).toBe('running')
    expect(state.nodes.generator.startedAt).toBe(1000)
    expect(state.nodes.square.status).toBe('pending')
  })

  it('node.log appends lines in order to the named node', () => {
    let state = applyEvent(initialRunState(bundle.graph), started)
    state = applyEvent(state, { ...act, type: 'node.log', node: 'figlet', line: 'one' })
    state = applyEvent(state, { ...act, type: 'node.log', node: 'figlet', line: 'two' })
    state = applyEvent(state, { ...act, type: 'node.log', node: 'gather', line: 'three' })
    expect(state.nodes.figlet.logs.map((log) => log.line)).toEqual(['one', 'two'])
    expect(state.nodes.gather.logs).toEqual([{ activation: 1, line: 'three' }])
  })

  it('edge.transferred records the payload under the from->to edge id', () => {
    const state = applyEvent(initialRunState(bundle.graph), {
      ...act,
      type: 'edge.transferred',
      edge: 'square.value->gather.square',
      from: 'square.value',
      to: 'gather.square',
      data: { value: 289 },
    })
    expect(state.transfers['square.value->gather.square']).toEqual([
      { from: 'square.value', to: 'gather.square', activation: 1, data: { value: 289 }, timestamp: 1000, seq: 0 },
    ])
    expect(state.transfers['double.value->gather.double']).toEqual([])
  })

  it('node.finished ok records exit code; failed records error', () => {
    const ok = applyEvent(initialRunState(bundle.graph), {
      ...act,
      type: 'node.finished',
      node: 'square',
      status: 'ok',
      exit_code: 0,
    })
    expect(ok.nodes.square.status).toBe('ok')
    expect(ok.nodes.square.exitCode).toBe(0)

    const failed = applyEvent(initialRunState(bundle.graph), {
      ...act,
      type: 'node.finished',
      node: 'square',
      status: 'failed',
      exit_code: 2,
      error: 'boom',
    })
    expect(failed.nodes.square.status).toBe('failed')
    expect(failed.nodes.square.exitCode).toBe(2)
    expect(failed.nodes.square.error).toBe('boom')
  })

  it('node.skipped marks the node skipped with its reason', () => {
    const state = applyEvent(initialRunState(bundle.graph), {
      ...base,
      type: 'node.skipped',
      node: 'cowsay',
      reason: 'branch not selected',
    })
    expect(state.nodes.cowsay.status).toBe('skipped')
    expect(state.nodes.cowsay.reason).toBe('branch not selected')
  })

  it('run.finished records outputs and final status', () => {
    let state = applyEvent(initialRunState(bundle.graph), started)
    state = applyEvent(state, {
      ...base,
      type: 'run.finished',
      status: 'ok',
      outputs: [{ port: 'figlet.text', data: 'art' }],
    })
    expect(state.status).toBe('ok')
    expect(state.outputs).toEqual([{ port: 'figlet.text', data: 'art' }])
    expect(isFinished(state)).toBe(true)

    const failed = applyEvent(initialRunState(bundle.graph), {
      ...base,
      type: 'run.finished',
      status: 'failed',
      outputs: [],
      error: 'node square failed',
    })
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('node square failed')
  })

  it('does not mutate the previous state', () => {
    const state = initialRunState(bundle.graph)
    const snapshot = JSON.stringify(state)
    applyEvent(state, started)
    expect(JSON.stringify(state)).toBe(snapshot)
  })
})

describe('waves', () => {
  const transfer = (to: string): Event => ({
    ...act,
    type: 'edge.transferred',
    edge: `generator.value->${to}`,
    from: 'generator.value',
    to,
    data: 1,
  })

  it('treats a contiguous burst of transfers as one wave', () => {
    let state = initialRunState(bundle.graph)
    state = applyEvent(state, transfer('square.value'))
    state = applyEvent(state, transfer('double.value'))
    expect(state.wave).toEqual(['generator.value->square.value', 'generator.value->double.value'])
    expect(state.waveIndex).toBe(1)
  })

  it('opens a new wave after any non-transfer event', () => {
    let state = initialRunState(bundle.graph)
    state = applyEvent(state, transfer('square.value'))
    state = applyEvent(state, { ...act, type: 'node.started', node: 'square' })
    state = applyEvent(state, transfer('double.value'))
    expect(state.wave).toEqual(['generator.value->double.value'])
    expect(state.waveIndex).toBe(2)
    expect(state.inWave).toBe(true)
  })

  it('reports the wave the demo log routes in', () => {
    const waveIndexes: number[] = []
    let state = initialRunState(bundle.graph)
    for (const event of events) {
      state = applyEvent(state, event)
      if (event.type === 'edge.transferred') waveIndexes.push(state.waveIndex)
    }
    // generator -> {square,double}, {square,double} -> gather, gather -> condition, condition -> figlet
    expect(waveIndexes).toEqual([1, 1, 2, 2, 3, 4])
  })
})

describe('replay and cursor', () => {
  it('folds the demo log end to end', () => {
    const state = replay(bundle.graph, events)
    expect(state.status).toBe('ok')
    expect(state.inputs).toEqual({ 'generator.value': 17 })
    expect(state.nodes.generator.status).toBe('ok')
    expect(state.nodes.square.status).toBe('ok')
    expect(state.nodes.double.status).toBe('ok')
    expect(state.nodes.gather.status).toBe('ok')
    expect(state.nodes.condition.status).toBe('ok')
    expect(state.nodes.figlet.status).toBe('ok')
    expect(state.nodes.cowsay.status).toBe('skipped')
    const last = events[events.length - 1]
    expect(state.outputs).toEqual(last.type === 'run.finished' ? last.outputs : [])
    expect(state.outputs[0].port).toBe('figlet.text')
    expect(state.transfers['square.value->gather.square']).toHaveLength(1)
    expect(state.transfers['gather.value->condition.value'][0].data).toMatchObject({ value: 323 })
    expect(state.nodes.figlet.logs).toEqual([{ activation: 1, line: 'font: standard' }])
    expect(state.cursor).toBe(events.length)
  })

  it('scrubs: a cursor of n means exactly the first n events are visible', () => {
    for (let cursor = 0; cursor <= events.length; cursor++) {
      const state = replay(bundle.graph, events, cursor)
      expect(state.cursor).toBe(cursor)
      const incremental = applyEvents(initialRunState(bundle.graph), events, 0, cursor)
      expect(incremental.cursor).toBe(state.cursor)
      expect(incremental.nodes).toEqual(state.nodes)
      expect(incremental.transfers).toEqual(state.transfers)
    }
  })

  it('scrubbing back and forward lands on the same state', () => {
    const forward = replay(bundle.graph, events, events.length)
    const back = replay(bundle.graph, events, 5)
    const again = replay(bundle.graph, events, events.length)
    expect(back.nodes.square.status).toBe('pending')
    expect(again).toEqual(forward)
  })

  it('keeps nodes that never appear in the log pending', () => {
    const state = replay(bundle.graph, events, 3)
    expect(state.nodes.figlet.status).toBe('pending')
    expect(state.nodes.generator.status).toBe('ok')
    expect(nodeStatusCounts(state).pending).toBe(6)
  })
})

describe('stepping', () => {
  it('nextStep advances one event', () => {
    expect(nextStep(events, 0)).toBe(1)
    expect(nextStep(events, events.length)).toBe(events.length)
  })

  it('nextTick advances a whole contiguous type run (a transfer wave)', () => {
    // events[3] and events[4] are the first transfer wave of the demo log.
    expect(events[3].type).toBe('edge.transferred')
    expect(events[4].type).toBe('edge.transferred')
    expect(nextTick(events, 3)).toBe(5)
    // a lone event ticks by one
    expect(nextTick(events, 0)).toBe(1)
    expect(nextTick(events, events.length)).toBe(events.length)
  })

  it('playing through with nextTick never skips events', () => {
    let cursor = 0
    const seen: number[] = []
    while (cursor < events.length) {
      const next = nextTick(events, cursor)
      for (let i = cursor; i < next; i++) seen.push(i)
      cursor = next
    }
    expect(seen).toEqual(events.map((_, index) => index))
  })
})

describe('contract defaults and topology', () => {
  it('ports default to required=true', () => {
    expect(bundle.nodes.generator.interface.inputs.value.required).toBe(false)
    expect(bundle.nodes.generator.interface.inputs.record.required).toBe(false)
    expect(bundle.nodes.square.interface.inputs.value.required).toBe(true)
    expect(bundle.nodes.gather.interface.inputs.square.required).toBe(true)
  })

  it('unconnected inputs are the run parameters', () => {
    const open = unconnectedInputs(plainBundle)
    expect(open.map((entry) => `${entry.node}.${entry.port}`)).toEqual([
      'generator.value',
      'generator.record',
    ])
    expect(open[0].spec.required).toBe(false)
  })

  it('parseBundle rejects non-bundles readably', () => {
    expect(() => parseBundle({ hello: 'world' })).toThrow(/not a bundle/)
  })
})

describe('SSE log bookkeeping', () => {
  it('appends events at the end and replaces by line offset', () => {
    let log = upsertEvent([], started, 0)
    expect(log).toHaveLength(1)
    log = upsertEvent(log, events[1], 1)
    expect(log).toHaveLength(2)
    // a reconnect re-delivers the same offset: idempotent in place
    log = upsertEvent(log, events[1], 1)
    expect(log).toHaveLength(2)
    // unknown offsets append rather than lose the event
    log = upsertEvent(log, events[2], 99)
    expect(log).toHaveLength(3)
  })
})

describe('counts', () => {
  it('counts statuses across the demo run', () => {
    const counts = nodeStatusCounts(replay(bundle.graph, events))
    expect(counts).toEqual({ total: 7, pending: 0, running: 0, ok: 6, failed: 0, skipped: 1 })
  })
})

describe('loops: activations and several writers per port', () => {
  const port = { schema: '/int.json' }
  const loopBundle = parseBundle({
    version: 1,
    hash: 'loop',
    schemas: { '/int.json': { type: 'integer' } },
    graph: {
      version: 1,
      nodes: { start: { package: 'p' }, A: { package: 'a' }, B: { package: 'b' } },
      edges: [
        { from: ['start', 'out'], to: ['A', 'v'] },
        { from: ['A', 'cont'], to: ['B', 'x'] },
        { from: ['B', 'out'], to: ['A', 'v'] },
      ],
    },
    nodes: {
      start: { package: 'p', hash: 'h', interface: { protocol: 1, execution: 'one-shot', inputs: {}, outputs: { out: port } } },
      A: {
        package: 'a',
        hash: 'h',
        interface: {
          protocol: 1,
          execution: 'one-shot',
          inputs: { v: port, t: { ...port, sticky: true } },
          outputs: { cont: port, done: port },
        },
      },
      B: { package: 'b', hash: 'h', interface: { protocol: 1, execution: 'one-shot', inputs: { x: port }, outputs: { out: port } } },
    },
  })
  const at = (activation: number) => ({ ...base, activation })
  const send = (from: string, to: string, activation: number, data: number): Event => ({
    ...at(activation),
    type: 'edge.transferred',
    edge: `${from}->${to}`,
    from,
    to,
    data,
  })
  const loopEvents: Event[] = [
    { ...base, type: 'run.started', protocol: 2, graph: 'loop', inputs: {} },
    { ...at(1), type: 'node.started', node: 'start' },
    { ...at(1), type: 'node.finished', node: 'start', status: 'ok', exit_code: 0 },
    send('start.out', 'A.v', 1, 1),
    { ...at(1), type: 'node.started', node: 'A' },
    { ...at(1), type: 'node.log', node: 'A', line: 'round 1' },
    { ...at(1), type: 'node.finished', node: 'A', status: 'ok', exit_code: 0 },
    send('A.cont', 'B.x', 1, 1),
    { ...at(1), type: 'node.started', node: 'B' },
    { ...at(1), type: 'node.finished', node: 'B', status: 'ok', exit_code: 0 },
    send('B.out', 'A.v', 1, 2),
    { ...at(2), type: 'node.started', node: 'A' },
    { ...at(2), type: 'node.log', node: 'A', line: 'round 2' },
  ]

  it('keeps the latest activation of a node that runs again', () => {
    const state = replay(loopBundle.graph, loopEvents)
    expect(state.nodes.A.status).toBe('running')
    expect(state.nodes.A.activation).toBe(2)
    expect(state.nodes.A.exitCode).toBeUndefined()
    expect(state.nodes.A.logs).toEqual([
      { activation: 1, line: 'round 1' },
      { activation: 2, line: 'round 2' },
    ])
    expect(state.nodes.B.activation).toBe(1)
  })

  it('keys transfers by from->to, so two writers of one port stay apart', () => {
    const state = replay(loopBundle.graph, loopEvents)
    expect(Object.keys(state.transfers).sort()).toEqual(['A.cont->B.x', 'B.out->A.v', 'start.out->A.v'])
    expect(state.transfers['start.out->A.v'].map((t) => t.data)).toEqual([1])
    expect(state.transfers['B.out->A.v'].map((t) => t.data)).toEqual([2])
    expect(inputTransfers(loopBundle, state, 'A', 'v').map((t) => t.data)).toEqual([1, 2])
    expect(outputTransfers(loopBundle, state, 'A', 'cont')).toHaveLength(1)
  })

  it('gives the canvas an activation count, from->to edge ids and sticky ports', () => {
    const state = replay(loopBundle.graph, loopEvents)
    const { nodes, edges } = buildFlowElements(loopBundle, state, {}, null)
    expect(nodes.find((n) => n.id === 'A')?.data.activation).toBe(2)
    expect(nodes.find((n) => n.id === 'B')?.data.activation).toBe(1)
    expect(edges.map((e) => e.id).sort()).toEqual(['A.cont->B.x', 'B.out->A.v', 'start.out->A.v'])
    const inputs = nodes.find((n) => n.id === 'A')?.data.inputs ?? []
    expect(inputs.map((p) => [p.name, p.sticky, p.transferCount]).sort()).toEqual([
      ['t', true, 0],
      ['v', false, 2],
    ])
  })
})

describe('round-3 viewer details', () => {
  const port = { schema: '/int.json' }
  const raw = {
    version: 1,
    hash: 'm',
    schemas: { '/int.json': { type: 'integer' } },
    graph: {
      version: 1,
      limits: { max_activations: 12 },
      nodes: { P: { package: 'p' }, Q: { package: 'p' }, M: { package: 'm' } },
      edges: [
        { from: ['P', 'out'], to: ['M', 'x'] },
        { from: ['Q', 'out'], to: ['M', 'x'] },
      ],
    },
    nodes: {
      P: { package: 'p', hash: 'h', interface: { protocol: 1, execution: 'one-shot', inputs: {}, outputs: { out: port } } },
      Q: { package: 'p', hash: 'h', interface: { protocol: 1, execution: 'one-shot', inputs: {}, outputs: { out: port } } },
      M: {
        package: 'm',
        hash: 'h',
        interface: { protocol: 1, execution: 'one-shot', inputs: { x: port, r: { ...port, sticky: true } }, outputs: {} },
      },
    },
  }
  const merge = parseBundle(raw)
  const send = (from: string, data: number): Event => ({
    ...act,
    type: 'edge.transferred',
    edge: `${from}->M.x`,
    from,
    to: 'M.x',
    data,
  })

  it('keeps the graph limits when parsing a bundle', () => {
    expect(merge.graph.limits).toEqual({ max_activations: 12 })
  })

  it('does not count sticky inputs towards a join', () => {
    const { nodes } = buildFlowElements(merge, replay(merge.graph, []), {}, null)
    expect(nodes.find((n) => n.id === 'M')?.data.join).toBe(false)
  })

  it('merges transfers from several writers in log order, even on equal timestamps', () => {
    // Q's edge comes later in the graph, but its transfer comes first in the log.
    const state = replay(merge.graph, [send('Q.out', 2), send('P.out', 1)])
    expect(inputTransfers(merge, state, 'M', 'x').map((t) => t.data)).toEqual([2, 1])
  })
})
