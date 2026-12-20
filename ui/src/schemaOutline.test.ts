import { describe, expect, it } from 'vitest'
import { describeSchema, resolveRef, schemaChildren, shortJson } from './schemaOutline'

function children(row: ReturnType<typeof describeSchema>, root: unknown) {
  return schemaChildren(row, root, 50).rows
}

const numberRecord = {
  $id: 'urn:rhysis:number-record:v1',
  type: 'object',
  required: ['value', 'metadata'],
  additionalProperties: false,
  properties: {
    note: { type: 'string', maxLength: 64, description: 'free text' },
    value: { type: 'integer', minimum: -10, maximum: 10 },
    metadata: { $ref: '#/$defs/metadata', description: 'where it came from' },
    history: { type: 'array', minItems: 1, uniqueItems: true, items: { $ref: '#/$defs/step' } },
  },
  $defs: {
    metadata: { type: 'object', description: 'unused', properties: { label: { type: 'string', minLength: 1 } } },
    step: { enum: ['seed', 'square', 1, null, { a: 1 }] },
  },
}

const names = (rows: { name?: string }[]) => rows.map((row) => row.name)

describe('describeSchema', () => {
  it('outlines an object schema: required fields first, optional ones marked, constraints in words', () => {
    const root = describeSchema(numberRecord)
    expect(root).toMatchObject({ type: 'object', details: ['no other fields'], expandable: true })
    const rows = children(root, numberRecord)
    expect(names(rows)).toEqual(['value', 'metadata', 'note', 'history'])
    expect(rows[0]).toMatchObject({ type: 'integer', details: ['at least -10 and at most 10'] })
    expect(rows[0].optional).toBeUndefined()
    expect(rows[2]).toMatchObject({ type: 'text', optional: true, details: ['at most 64 characters'], description: 'free text' })
    expect(rows[3]).toMatchObject({ type: 'list', details: ['at least 1 item', 'unique items'], expandable: true })
  })

  it('follows a $ref, keeping the description written beside it', () => {
    const metadata = children(describeSchema(numberRecord), numberRecord)[1]
    expect(metadata).toMatchObject({ type: 'object', description: 'where it came from', refs: ['#/$defs/metadata'] })
    expect(names(children(metadata, numberRecord))).toEqual(['label'])
  })

  it('lists enum values as short JSON', () => {
    const history = children(describeSchema(numberRecord), numberRecord)[3]
    const [each] = children(history, numberRecord)
    expect(each).toMatchObject({ name: 'each item', type: 'one of', values: ['"seed"', '"square"', '1', 'null', '{…}'] })
  })

  it('shows a reference back into its own chain as recursive, without following it', () => {
    const tree = { type: 'object', properties: { child: { $ref: '#' } } }
    const child = children(describeSchema(tree), tree)[0]
    expect(child).toMatchObject({ type: 'object', expandable: true })
    const grandchild = children(child, tree)[0]
    expect(grandchild).toMatchObject({ type: 'recursive', expandable: false, details: ['refers back to #'] })
    const loop = { $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/a' } }, $ref: '#/$defs/a' }
    expect(describeSchema(loop).type).toBe('recursive')
  })

  it('reports a reference it cannot resolve', () => {
    expect(describeSchema({ $ref: 'https://example.org/s.json' })).toMatchObject({ type: 'unresolved', expandable: false })
    expect(describeSchema({ $ref: '#/$defs/missing' }).details).toEqual(['cannot resolve #/$defs/missing'])
  })

  it('names unions, type lists, boolean schemas and odd input', () => {
    expect(describeSchema({ type: ['string', 'null'], minLength: 2 })).toMatchObject({ type: 'text or null', details: ['at least 2 characters'] })
    const union = { oneOf: [{ type: 'integer' }, { const: 'none' }] }
    const row = describeSchema(union)
    expect(row).toMatchObject({ type: 'one of', details: ['exactly one option must match'] })
    expect(children(row, union).map((r) => [r.name, r.type, r.details])).toEqual([
      ['option 1', 'integer', []],
      ['option 2', 'const', ['exactly "none"']],
    ])
    expect(describeSchema(true).type).toBe('any')
    expect(describeSchema(false)).toMatchObject({ type: 'nothing', details: ['no value is allowed'] })
    expect(describeSchema(42)).toMatchObject({ type: 'any', details: ['not a schema object'] })
  })

  it('lists required fields with no declared schema, other fields and fixed positions', () => {
    const schema = {
      type: 'object',
      required: ['id'],
      patternProperties: { '^x-': { type: 'string' } },
      additionalProperties: { type: 'number' },
      properties: { pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false } },
    }
    const rows = children(describeSchema(schema), schema)
    expect(names(rows)).toEqual(['id', 'pair', 'fields matching ^x-', 'other fields'])
    expect(rows[0].type).toBe('any')
    expect(names(children(rows[1], schema))).toEqual(['item 1', 'item 2'])
  })

  it('describes one level at a time, so a huge schema costs only what is opened', () => {
    const properties = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`f${i}`, { type: 'string' }]))
    const enumSchema = { enum: Array.from({ length: 500 }, (_, i) => i) }
    expect(describeSchema(enumSchema).values).toHaveLength(21)
    expect(describeSchema(enumSchema).values?.at(-1)).toBe('… 480 more')
    const big = { type: 'object', properties }
    const page = schemaChildren(describeSchema(big), big, 50)
    expect(page.total).toBe(10_000)
    expect(page.rows).toHaveLength(50)
    expect(page.rows[0].optional).toBe(true)
  })

  it('preserves fractional bounds and handles malformed type lists', () => {
    expect(describeSchema({ minimum: 0.00001 }).details).toEqual(['at least 0.00001'])
    expect(describeSchema({ type: [{ toString: null }] }).type).toBe('any')
  })
})

describe('helpers', () => {
  it('resolves JSON pointers with escapes', () => {
    const root = { $defs: { 'a/b': { x: 1 }, 'c~d': [0, { y: 2 }] } }
    expect(resolveRef(root, '#/$defs/a~1b')).toEqual({ x: 1 })
    expect(resolveRef(root, '#/$defs/c~0d/1')).toEqual({ y: 2 })
    expect(resolveRef(root, '#')).toBe(root)
    expect(resolveRef(root, '#anchor')).toBeUndefined()
  })

  it('keeps values short', () => {
    expect(shortJson('x'.repeat(100), 5)).toBe('"xxxxx…"')
    expect(shortJson([1, 2])).toBe('[…]')
    expect(shortJson({})).toBe('{}')
  })
})
