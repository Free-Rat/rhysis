import { describe, expect, it } from 'vitest'
import { type Field, rejectionsFor } from './form'
import { pointerLabel, pointerTokens } from './pointer'
import { applyEvent, initialRunState, payloadErrorsOf, replay } from './reducer'
import {
  type Document,
  type Event,
  type PayloadError,
  parsePayloadError,
  parsePayloadErrors,
} from './types'

const graph: Document = {
  version: 1,
  nodes: { source: { package: 'generator' }, sink: { package: 'square' } },
  edges: [{ from: ['source', 'value'], to: ['sink', 'value'] }],
}

const outputRejected: PayloadError = {
  node: 'source',
  port: 'value',
  direction: 'output',
  pointer: '/a~1b/0',
  schema: '/nix/store/x-schema.json',
  keyword: '/properties/a~1b/items/type',
  reason: '"x" is not of type "integer"',
}

const inputRejected: PayloadError = {
  ...outputRejected,
  node: 'sink',
  direction: 'input',
  pointer: '',
  keyword: '/type',
  reason: '"x" is not of type "object"',
}

const base = { run: 'r1', timestamp: 1 }
const events: Event[] = [
  { ...base, type: 'run.started', protocol: 1, graph: 'h', inputs: { 'sink.value': 'x' } },
  { ...base, type: 'node.started', node: 'source' },
  {
    ...base,
    type: 'node.finished',
    node: 'source',
    status: 'failed',
    exit_code: null,
    error: 'output value: schema validation failed at /a~1b/0: ...',
    payload_error: outputRejected,
  },
  {
    ...base,
    type: 'run.finished',
    status: 'failed',
    outputs: [],
    error: 'source: output value: ...',
    payload_errors: [outputRejected, inputRejected],
  },
]

describe('pointerTokens', () => {
  it('reads the root as no tokens', () => {
    expect(pointerTokens('')).toEqual([])
    expect(pointerLabel('')).toBe('the payload itself')
  })

  it('unescapes ~1 before ~0', () => {
    expect(pointerTokens('/a~1b/0')).toEqual(['a/b', '0'])
    expect(pointerTokens('/~01')).toEqual(['~1'])
    expect(pointerTokens('/')).toEqual([''])
  })

  it('refuses malformed pointers', () => {
    expect(pointerTokens('a')).toBeNull()
    expect(pointerTokens('/a~2')).toBeNull()
    expect(pointerTokens('/a~')).toBeNull()
  })
})

describe('parsePayloadError', () => {
  it('keeps a complete wire error', () => {
    expect(parsePayloadError({ ...outputRejected, extra: 1 })).toEqual(outputRejected)
  })

  it('refuses partial or wrong shapes; never reads strings', () => {
    expect(parsePayloadError(undefined)).toBeUndefined()
    expect(parsePayloadError('output value: schema validation failed at /a')).toBeUndefined()
    expect(parsePayloadError({ ...outputRejected, pointer: 3 })).toBeUndefined()
    expect(parsePayloadError({ ...outputRejected, direction: 'sideways' })).toBeUndefined()
    expect(parsePayloadErrors([outputRejected, null, {}])).toEqual([outputRejected])
    expect(parsePayloadErrors(undefined)).toEqual([])
  })
})

describe('payload errors in the event fold', () => {
  it('places node and run rejections, without duplicates', () => {
    const state = replay(graph, events)
    expect(state.nodes.source.payloadError).toEqual(outputRejected)
    expect(state.nodes.source.error).toBe('output value: schema validation failed at /a~1b/0: ...')
    expect(payloadErrorsOf(state)).toEqual([outputRejected, inputRejected])
    expect(payloadErrorsOf(state, { node: 'source', port: 'value', direction: 'output' })).toEqual([
      outputRejected,
    ])
    expect(payloadErrorsOf(state, { node: 'source', direction: 'input' })).toEqual([])
  })

  it('drops rejections when the cursor scrubs back before them', () => {
    expect(payloadErrorsOf(replay(graph, events, 3))).toEqual([outputRejected])
    expect(payloadErrorsOf(replay(graph, events, 2))).toEqual([])
  })

  it('reads old logs without the fields as before', () => {
    const old = events.map((event) => {
      const { payload_error: _a, payload_errors: _b, ...rest } = event as Event & {
        payload_error?: unknown
        payload_errors?: unknown
      }
      return rest as Event
    })
    const state = replay(graph, old)
    expect(state.status).toBe('failed')
    expect(state.error).toBe('source: output value: ...')
    expect(state.nodes.source.payloadError).toBeUndefined()
    expect(payloadErrorsOf(state)).toEqual([])
  })

  it('a later successful finish clears a node rejection', () => {
    let state = applyEvent(initialRunState(graph), events[2])
    state = applyEvent(state, { ...base, type: 'node.finished', node: 'source', status: 'ok', exit_code: 0 })
    expect(state.nodes.source.payloadError).toBeUndefined()
  })
})

describe('rejectionsFor', () => {
  const field: Field = {
    key: 'sink.value',
    node: 'sink',
    port: 'value',
    spec: { schema: '/nix/store/x-schema.json', required: true },
    schema: undefined,
    kind: 'json',
  }
  const rejection = { draft: { 'sink.value': '{"a/b": ["x"]}' }, inputs: { 'sink.value': { 'a/b': ['x'] } }, errors: [inputRejected] }

  it('shows the rejection while the field holds the submitted value', () => {
    expect(rejectionsFor(field, '{"a/b": ["x"]}', rejection)).toEqual({
      value: { 'a/b': ['x'] },
      errors: [inputRejected],
    })
  })

  it('hides it once the field is edited', () => {
    expect(rejectionsFor(field, '{"a/b": [1]}', rejection)).toBeUndefined()
    expect(rejectionsFor(field, '{', rejection)).toBeUndefined()
  })

  it('ignores rejections of other ports and outputs', () => {
    expect(
      rejectionsFor(field, '{"a/b": ["x"]}', { ...rejection, errors: [outputRejected] }),
    ).toBeUndefined()
  })
})
