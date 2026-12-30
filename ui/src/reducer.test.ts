import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  applyEvent,
  applyEvents,
  endRun,
  initialRunState,
  isFinished,
  nextStep,
  nextTick,
  nodeStatusCounts,
  replay,
  upsertEvent,
} from './reducer'
import {
  type Event,
  type RunStarted,
  isEvent,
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
    expect(state.transfers['gather.square']).toEqual([])
    expect(state.status).toBe('idle')
    expect(state.cursor).toBe(0)
    expect(state.wave).toEqual([])
    expect(state.waveIndex).toBe(0)
  })
})

describe('endRun', () => {
  const record = { status: 'failed' as const, error: 'engine killed' }

  const outputs = [{ port: 'figlet.text', data: 'art' }]
  // The log is cut while gather runs.
  const cut = events.findIndex((event) => event.type === 'node.started' && event.node === 'gather')
  const partial = replay(bundle.graph, events, cut + 1)

  it('keeps the crash error and marks the nodes without a result unknown', () => {
    const state = endRun(partial, record)
    expect(state).toMatchObject({ status: 'failed', error: 'engine killed' })
    expect(state.nodes.gather.status).toBe('unknown')
    expect(state.nodes.generator.status).toBe('ok')
    expect(state.nodes.figlet.status).toBe('unknown')
    expect(nodeStatusCounts(state)).toMatchObject({ pending: 0, running: 0, ok: 3, failed: 0, unknown: 4 })
  })

  it('takes a successful status and the outputs from the record', () => {
    const state = endRun(partial, { status: 'ok', outputs })
    expect(state.status).toBe('ok')
    expect(state.error).toBeUndefined()
    expect(state.outputs).toEqual(outputs)
    expect(state.nodes.gather.status).toBe('unknown')
  })

  it('keeps the outputs it has when the record has none', () => {
    expect(endRun({ ...partial, outputs }, record).outputs).toEqual(outputs)
  })

  it('invents no error for unknown nodes and keeps their logs and start', () => {
    const logged = applyEvent(partial, { ...base, type: 'node.log', node: 'gather', line: 'one' })
    const state = endRun(logged, record)
    expect(state.nodes.gather).toEqual({ ...logged.nodes.gather, status: 'unknown' })
    expect(state.nodes.gather.logs).toContain('one')
    expect(state.nodes.gather.startedAt).toBeDefined()
    for (const node of Object.values(state.nodes)) expect(node.error).toBeUndefined()
  })

  it('preserves known results, including a genuine failure', () => {
    let known = applyEvent(partial, {
      ...base,
      type: 'node.finished',
      node: 'gather',
      status: 'failed',
      exit_code: 2,
      error: 'boom',
    })
    known = applyEvent(known, { ...base, type: 'node.skipped', node: 'cowsay', reason: 'not selected' })
    const state = endRun(known, record)
    for (const id of ['generator', 'square', 'double', 'gather', 'cowsay']) {
      expect(state.nodes[id]).toEqual(known.nodes[id])
    }
    expect(state.nodes.gather).toMatchObject({ status: 'failed', error: 'boom', exitCode: 2 })
    expect(state.nodes.cowsay.status).toBe('skipped')
    expect(state.nodes.figlet.status).toBe('unknown')
  })

  it('leaves a run that logged its own end alone', () => {
    const state = replay(bundle.graph, events)
    expect(endRun(state, record)).toBe(state)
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

  it('run.started of a nested run folds the same live and in replay', () => {
    const nested: RunStarted = { ...started, parent_run: 'r0', parent_node: 'step' }
    const topLevel = applyEvent(initialRunState(bundle.graph), started)
    expect(isEvent(nested)).toBe(true)
    expect(applyEvent(initialRunState(bundle.graph), nested)).toEqual(topLevel)
    const recorded = parseBundle({ ...bundle, events: [nested] })
    expect(recorded.events).toEqual([nested])
    expect(replay(recorded.graph, recorded.events as Event[])).toEqual(topLevel)
  })

  it('node.started moves a node to running', () => {
    const state = applyEvent(initialRunState(bundle.graph), {
      ...base,
      type: 'node.started',
      node: 'generator',
    })
    expect(state.nodes.generator.status).toBe('running')
    expect(state.nodes.generator.startedAt).toBe(1000)
    expect(state.nodes.square.status).toBe('pending')
  })

  it('node.log appends lines in order to the named node', () => {
    let state = applyEvent(initialRunState(bundle.graph), started)
    state = applyEvent(state, { ...base, type: 'node.log', node: 'figlet', line: 'one' })
    state = applyEvent(state, { ...base, type: 'node.log', node: 'figlet', line: 'two' })
    state = applyEvent(state, { ...base, type: 'node.log', node: 'gather', line: 'three' })
    expect(state.nodes.figlet.logs).toEqual(['one', 'two'])
    expect(state.nodes.gather.logs).toEqual(['three'])
  })

  it('edge.transferred records the payload under the destination endpoint', () => {
    const state = applyEvent(initialRunState(bundle.graph), {
      ...base,
      type: 'edge.transferred',
      edge: 'gather.square',
      from: 'square.value',
      to: 'gather.square',
      data: { value: 289 },
    })
    expect(state.transfers['gather.square']).toHaveLength(1)
    expect(state.transfers['gather.square'][0]).toEqual({
      from: 'square.value',
      to: 'gather.square',
      data: { value: 289 },
      timestamp: 1000,
    })
    expect(state.transfers['gather.double']).toEqual([])
  })

  it('node.finished ok records exit code; failed records error', () => {
    const ok = applyEvent(initialRunState(bundle.graph), {
      ...base,
      type: 'node.finished',
      node: 'square',
      status: 'ok',
      exit_code: 0,
    })
    expect(ok.nodes.square.status).toBe('ok')
    expect(ok.nodes.square.exitCode).toBe(0)

    const failed = applyEvent(initialRunState(bundle.graph), {
      ...base,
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
  const transfer = (edge: string): Event => ({
    ...base,
    type: 'edge.transferred',
    edge,
    from: 'generator.value',
    to: edge,
    data: 1,
  })

  it('treats a contiguous burst of transfers as one wave', () => {
    let state = initialRunState(bundle.graph)
    state = applyEvent(state, transfer('square.value'))
    state = applyEvent(state, transfer('double.value'))
    expect(state.wave).toEqual(['square.value', 'double.value'])
    expect(state.waveIndex).toBe(1)
  })

  it('opens a new wave after any non-transfer event', () => {
    let state = initialRunState(bundle.graph)
    state = applyEvent(state, transfer('square.value'))
    state = applyEvent(state, { ...base, type: 'node.started', node: 'square' })
    state = applyEvent(state, transfer('double.value'))
    expect(state.wave).toEqual(['double.value'])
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
    expect(state.transfers['gather.square']).toHaveLength(1)
    expect(state.transfers['condition.value'][0].data).toMatchObject({ value: 323 })
    expect(state.nodes.figlet.logs).toEqual(['font: standard'])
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
    expect(counts).toEqual({ total: 7, pending: 0, running: 0, ok: 6, failed: 0, skipped: 1, unknown: 0 })
  })
})
