import { describe, expect, it } from 'vitest'
import { validateAgainst } from './schemaValidate'

const integer = { type: 'integer', minimum: -1000000, maximum: 1000000 }
const issueResult = {
  type: 'object',
  required: ['issue', 'branch', 'base', 'commit'],
  additionalProperties: false,
  properties: {
    issue: { type: 'integer', minimum: 1 },
    branch: { type: 'string', minLength: 1 },
    base: { type: 'string', pattern: '^[0-9a-f]{40}$' },
    commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
  },
}
const numberRecord = {
  type: 'object',
  required: ['value', 'metadata', 'history'],
  additionalProperties: false,
  properties: {
    value: integer,
    metadata: { $ref: '#/$defs/metadata' },
    history: { type: 'array', minItems: 1, maxItems: 128, items: { $ref: '#/$defs/step' } },
  },
  $defs: {
    metadata: {
      type: 'object',
      required: ['label', 'tags'],
      additionalProperties: false,
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 64 },
        tags: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 } },
      },
    },
    step: {
      type: 'object',
      required: ['operation', 'inputs'],
      additionalProperties: false,
      properties: {
        operation: { enum: ['seed', 'random', 'square', 'double', 'gather'] },
        inputs: { type: 'array', minItems: 1, items: integer },
      },
    },
  },
}
const sha = 'a'.repeat(40)
const messages = (r: { problems: { path: string; message: string }[] }) =>
  r.problems.map((p) => `${p.path} ${p.message}`)

describe('validateAgainst', () => {
  it('accepts valid values', () => {
    expect(validateAgainst(integer, 7).ok).toBe(true)
    expect(validateAgainst({ type: 'string' }, 'x').ok).toBe(true)
    expect(validateAgainst(issueResult, { issue: 3, branch: 'b', base: sha, commit: sha }).ok).toBe(true)
    expect(
      validateAgainst(numberRecord, {
        value: 4,
        metadata: { label: 'a', tags: ['x', 'y'] },
        history: [{ operation: 'seed', inputs: [1] }],
      }).ok,
    ).toBe(true)
  })

  it('reports types and ranges in plain words', () => {
    expect(messages(validateAgainst({ type: 'string' }, 5))).toEqual(['value expected text, got number'])
    expect(messages(validateAgainst(integer, 1.5))).toEqual(['value expected integer, got number'])
    expect(messages(validateAgainst(integer, 2000000))).toEqual(['value must be at most 1,000,000'])
    expect(messages(validateAgainst({ type: 'object' }, 'x'))).toEqual(['value expected object, got text'])
  })

  it('reports required, extra and nested problems with paths', () => {
    const r = validateAgainst(issueResult, { issue: 0, branch: '', base: 'zz', extra: 1 })
    const m = messages(r)
    expect(m).toContain('value.issue must be at least 1')
    expect(m).toContain('value.branch must be at least 1 characters')
    expect(m).toContain('value.base does not match the pattern ^[0-9a-f]{40}$')
    expect(m).toContain('value.commit is required')
    expect(m).toContain('value.extra is not allowed here')
    expect(r.ok).toBe(false)
  })

  it('follows $ref and paths into arrays', () => {
    const r = validateAgainst(numberRecord, {
      value: 4,
      metadata: { label: 'a', tags: ['x', ''] },
      history: [{ operation: 'nope', inputs: [] }],
    })
    const m = messages(r)
    expect(m).toContain('value.metadata.tags[1] must be at least 1 characters')
    expect(m).toContain('value.history[0].operation must be one of "seed", "random", "square", "double", "gather"')
    expect(m).toContain('value.history[0].inputs must have at least 1 item')
    expect(messages(validateAgainst(numberRecord, { value: 1, metadata: { label: 'a', tags: ['x', 'x'] }, history: [] }))).toEqual([
      'value.metadata.tags items must be unique',
      'value.history must have at least 1 item',
    ])
  })

  it('handles oneOf, anyOf, const and additionalProperties schemas', () => {
    const either = { anyOf: [{ type: 'string' }, { type: 'integer' }] }
    expect(validateAgainst(either, 3).ok).toBe(true)
    expect(messages(validateAgainst(either, true))).toEqual(['value matches none of the options'])
    expect(messages(validateAgainst({ const: 'a' }, 'b'))).toEqual(['value must be "a"'])
    expect(
      messages(validateAgainst({ type: 'object', additionalProperties: { type: 'integer' } }, { a: 1, b: 'x' })),
    ).toEqual(['value.b expected integer, got text'])
  })

  it('never throws, ignores unknown keywords, caps problems', () => {
    expect(validateAgainst(undefined, 1).ok).toBe(true)
    expect(validateAgainst('nonsense', 1).ok).toBe(true)
    expect(validateAgainst({ format: 'email', foo: 1 }, 'x').ok).toBe(true)
    expect(validateAgainst({ pattern: '(' }, 'x').ok).toBe(true)
    expect(validateAgainst({ $ref: '#' }, 1).ok).toBe(true)
    expect(validateAgainst({ $ref: '#/$defs/missing' }, 1).ok).toBe(true)
    const loop = { $defs: { a: { $ref: '#/$defs/a' } }, $ref: '#/$defs/a' }
    expect(validateAgainst(loop, 1).ok).toBe(true)
    const many = Array.from({ length: 100 }, () => 'x')
    expect(validateAgainst({ type: 'array', items: { type: 'integer' } }, many).problems).toHaveLength(20)
  })
})
