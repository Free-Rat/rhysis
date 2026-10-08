import { describe, expect, it } from 'vitest'
import { buildFields, collectInputs, defaultRaw, fieldKind, parseField } from './form'
import type { Field } from './form'
import type { JsonSchema, Port } from './types'

const spec = (over: Partial<Port> = {}): Port => ({
  schema: 's',
  required: true,
  ...over,
})

const field = (over: Partial<Field> = {}): Field => ({
  key: 'n.p',
  node: 'n',
  port: 'p',
  spec: spec(),
  schema: undefined,
  kind: 'json',
  ...over,
})

describe('fieldKind', () => {
  it('maps primitive and structural schema types to editors', () => {
    expect(fieldKind({ type: 'string' })).toBe('string')
    expect(fieldKind({ type: 'number' })).toBe('number')
    expect(fieldKind({ type: 'integer' })).toBe('integer')
    expect(fieldKind({ type: 'boolean' })).toBe('boolean')
    expect(fieldKind({ type: 'object', properties: {} })).toBe('json')
    expect(fieldKind({ type: 'array' })).toBe('json')
    expect(fieldKind({ enum: ['a', 'b'] })).toBe('enum')
    expect(fieldKind({ type: ['integer', 'null'] })).toBe('integer')
    expect(fieldKind(undefined)).toBe('json')
  })

  it('prefers an enum editor over the declared type', () => {
    expect(fieldKind({ type: 'string', enum: ['x'] })).toBe('enum')
  })
})

describe('parseField', () => {
  it('parses integers strictly', () => {
    expect(parseField(field({ kind: 'integer' }), '42')).toEqual({ ok: true, value: 42 })
    expect(parseField(field({ kind: 'integer' }), '-7')).toEqual({ ok: true, value: -7 })
    expect(parseField(field({ kind: 'integer' }), '4.2').ok).toBe(false)
    expect(parseField(field({ kind: 'integer' }), '').ok).toBe(false)
    expect(parseField(field({ kind: 'integer' }), 'oops')).toEqual({ ok: false, error: 'not an integer' })
  })

  it('parses numbers and booleans', () => {
    expect(parseField(field({ kind: 'number' }), '4.25')).toEqual({ ok: true, value: 4.25 })
    expect(parseField(field({ kind: 'number' }), 'x').ok).toBe(false)
    expect(parseField(field({ kind: 'boolean' }), 'true')).toEqual({ ok: true, value: true })
    expect(parseField(field({ kind: 'boolean' }), 'false')).toEqual({ ok: true, value: false })
    expect(parseField(field({ kind: 'boolean' }), '').ok).toBe(false)
  })

  it('keeps string input verbatim, including empty', () => {
    expect(parseField(field({ kind: 'string' }), 'hello')).toEqual({ ok: true, value: 'hello' })
    expect(parseField(field({ kind: 'string' }), '  ')).toEqual({ ok: true, value: '  ' })
  })

  it('validates enums against the schema', () => {
    const schema: JsonSchema = { enum: ['seed', 'random'] }
    expect(parseField(field({ kind: 'enum', schema }), 'seed')).toEqual({ ok: true, value: 'seed' })
    const rejected = parseField(field({ kind: 'enum', schema }), 'nope')
    expect(rejected.ok).toBe(false)
  })

  it('parses JSON and reports syntax errors for object/array editors', () => {
    expect(parseField(field({ kind: 'json' }), '{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseField(field({ kind: 'json' }), '[1,2]')).toEqual({ ok: true, value: [1, 2] })
    const bad = parseField(field({ kind: 'json' }), '{oops')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toMatch(/invalid JSON/)
    expect(parseField(field({ kind: 'json' }), '')).toEqual({ ok: false, error: 'required' })
  })
})

describe('collectInputs', () => {
  const fields: Field[] = [
    field({ key: 'generator.value', kind: 'integer', spec: spec({ required: true }) }),
    field({ key: 'generator.record', kind: 'json', spec: spec({ required: false }) }),
    field({ key: 'generator.name', kind: 'string', spec: spec({ required: false }) }),
  ]

  it('requires required ports and reports per-field errors', () => {
    const result = collectInputs(fields, { 'generator.value': '', 'generator.record': '' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors['generator.value']).toBe('required')
  })

  it('omits optional ports left empty', () => {
    const result = collectInputs(fields, {
      'generator.value': '17',
      'generator.record': '',
      'generator.name': '',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.inputs).toEqual({ 'generator.value': 17 })
    }
  })

  it('includes optional ports once filled, with JSON parsed', () => {
    const result = collectInputs(fields, {
      'generator.value': '3',
      'generator.record': '{"value":3,"metadata":{"label":"x","tags":[]},"history":[]}',
      'generator.name': 'demo',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.inputs['generator.value']).toBe(3)
      expect(result.inputs['generator.name']).toBe('demo')
      expect(result.inputs['generator.record']).toMatchObject({ value: 3 })
    }
  })

  it('rejects a bad optional value even though it is optional', () => {
    const result = collectInputs(fields, { 'generator.value': '1', 'generator.record': '{bad' })
    expect(result.ok).toBe(false)
  })
})

describe('defaultRaw', () => {
  it('uses the schema default when present', () => {
    expect(defaultRaw(field({ kind: 'integer', schema: { default: 5 } }))).toBe('5')
    expect(defaultRaw(field({ kind: 'string', schema: { default: 'hi' } }))).toBe('hi')
    expect(defaultRaw(field({ kind: 'json', schema: {} }))).toBe('')
  })
})

describe('buildFields', () => {
  it('resolves each open port against the bundle schemas', () => {
    const bundle = {
      version: 1 as const,
      graph: { version: 1, nodes: {}, edges: [] },
      hash: 'h',
      nodes: {},
      schemas: { 'schemas/integer.schema.json': { type: 'integer' } },
    }
    const fields = buildFields(bundle, [
      { node: 'generator', port: 'value', spec: spec({ schema: 'schemas/integer.schema.json', required: false }) },
    ])
    expect(fields).toHaveLength(1)
    expect(fields[0].kind).toBe('integer')
    expect(fields[0].key).toBe('generator.value')
    expect(fields[0].schema).toEqual({ type: 'integer' })
  })
})
