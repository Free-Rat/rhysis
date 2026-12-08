import { describe, expect, it } from 'vitest'
import { describeSchema } from './schemaView'

const integer = { type: 'integer', minimum: -1000000, maximum: 1000000 }
const numberRecord = {
  $id: 'urn:rhysis:number-record:v1',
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

describe('describeSchema', () => {
  it('describes integer ranges', () => {
    const n = describeSchema(integer)
    expect(n.kind).toBe('integer')
    expect(n.summary).toBe('integer between -1,000,000 and 1,000,000')
    expect(describeSchema({ type: 'integer', minimum: 1 }).summary).toBe('integer at least 1')
  })

  it('describes text, patterns and lengths', () => {
    expect(describeSchema({ type: 'string' }).summary).toBe('text')
    const p = describeSchema({ type: 'string', pattern: '^[0-9a-f]{40}$' })
    expect(p.summary).toBe('text matching ^[0-9a-f]{40}$')
    expect(describeSchema({ type: 'string', minLength: 1 }).constraints).toEqual(['at least 1 character'])
    expect(describeSchema({ type: 'string', minLength: 1, maxLength: 64 }).constraints).toEqual(['1 to 64 characters'])
  })

  it('parses the number-record schema', () => {
    const n = describeSchema(numberRecord)
    expect(n.id).toBe('urn:rhysis:number-record:v1')
    expect(n.properties?.map((p) => p.name)).toEqual(['value', 'metadata', 'history'])
    expect(n.properties?.every((p) => p.required)).toBe(true)
    expect(n.additional).toBe('forbidden')
    const meta = n.properties![1].node
    expect(meta.refName).toBe('metadata')
    expect(meta.kind).toBe('object')
    const history = n.properties![2].node
    expect(history.summary).toBe('list of 1 to 128 items')
    expect(history.items?.refName).toBe('step')
    const op = history.items!.properties![0].node
    expect(op.kind).toBe('enum')
    expect(op.enum).toHaveLength(5)
    const tags = meta.properties![1].node
    expect(tags.summary).toBe('list, unique')
    expect(tags.items?.kind).toBe('string')
  })

  it('parses issue-result', () => {
    const n = describeSchema({
      type: 'object',
      required: ['issue', 'branch', 'base', 'commit'],
      additionalProperties: false,
      properties: {
        issue: { type: 'integer', minimum: 1 },
        branch: { type: 'string', minLength: 1 },
        base: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        commit: { type: 'string', pattern: '^[0-9a-f]{40}$' },
      },
    })
    expect(n.summary).toBe('object')
    expect(n.properties).toHaveLength(4)
    expect(n.properties![0].node.summary).toBe('integer at least 1')
    expect(n.properties![2].node.summary).toContain('^[0-9a-f]{40}$')
  })

  it('lists required fields before optional ones', () => {
    const n = describeSchema({ type: 'object', required: ['b'], properties: { a: {}, b: {} } })
    expect(n.properties!.map((p) => [p.name, p.required])).toEqual([['b', true], ['a', false]])
    expect(n.additional).toBe('allowed')
  })

  it('resolves $ref and stops on recursion', () => {
    const tree = {
      $ref: '#/$defs/tree',
      $defs: {
        tree: {
          type: 'object',
          properties: { children: { type: 'array', items: { $ref: '#/$defs/tree' } } },
        },
      },
    }
    const n = describeSchema(tree)
    expect(n.kind).toBe('object')
    const inner = n.properties![0].node.items!
    expect(inner.kind).toBe('unresolved')
    expect(inner.recursive).toBe(true)
    expect(inner.refName).toBe('tree')
    const missing = describeSchema({ $ref: '#/$defs/nope' })
    expect(missing.kind).toBe('unresolved')
    expect(missing.note).toContain('nope')
  })

  it('handles union, enum and const', () => {
    const u = describeSchema({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(u.kind).toBe('union')
    expect(u.options?.map((o) => o.kind)).toEqual(['string', 'null'])
    expect(describeSchema({ type: ['integer', 'string'] }).options).toHaveLength(2)
    const e = describeSchema({ enum: ['a', 1] })
    expect(e.kind).toBe('enum')
    expect(e.summary).toBe('one of "a", 1')
    const c = describeSchema({ const: 'x' })
    expect(c.kind).toBe('const')
    expect(c.summary).toBe('exactly "x"')
  })

  it('describes additionalProperties as a schema', () => {
    const n = describeSchema({ type: 'object', additionalProperties: { type: 'integer' } })
    expect(typeof n.additional).toBe('object')
  })

  it('never throws on malformed input', () => {
    for (const bad of [null, undefined, 42, 'x', [], { type: 7 }, { properties: 3 }, { type: 'wat' }, { required: 'a', type: 'object' }]) {
      const n = describeSchema(bad)
      expect(typeof n.summary).toBe('string')
    }
    expect(describeSchema(null).kind).toBe('any')
    expect(describeSchema({ type: 'wat' }).note).toContain('wat')
  })
})

describe('outline budget', () => {
  it('stands one row for the options left over when the budget runs out', () => {
    const node = describeSchema({ anyOf: Array.from({ length: 100_000 }, () => ({ type: 'string' })) })
    expect(node.options!.length).toBeLessThanOrEqual(2001)
    expect(node.options!.at(-1)?.summary).toBe('not shown')
  })

  it('keeps pattern property names for the value view', () => {
    expect(describeSchema({ type: 'object', patternProperties: { '^x-': {} }, additionalProperties: false }).patterns).toEqual(['^x-'])
  })
})

describe('outline in an embedded resource', () => {
  it('leaves a $ref inside a subschema with its own $id unresolved, like the validator', () => {
    const node = describeSchema({
      $defs: { item: { type: 'object', required: ['a', 'b'] } },
      properties: { sub: { $id: 'https://x/sub', $defs: { item: { type: 'string' } }, $ref: '#/$defs/item' } },
    })
    const sub = node.properties!.find((p) => p.name === 'sub')!.node
    expect(sub.kind).toBe('unresolved')
  })
})

describe('outline budget, every row', () => {
  it('counts boolean schemas and required-only fields', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`)
    const bools = describeSchema({ type: 'object', properties: Object.fromEntries(many(2500).map((k) => [k, true])) })
    expect(bools.properties!.length).toBeLessThanOrEqual(2001)
    expect(bools.truncated).toBe(true)
    const required = describeSchema({ type: 'object', required: many(2500) })
    expect(required.properties!.length).toBeLessThanOrEqual(2001)
    expect(required.truncated).toBe(true)
  })
})

describe('outline: embedded resource before recursion', () => {
  it('calls a $ref inside an embedded resource unresolved, not recursive, even with the same text', () => {
    const node = describeSchema({
      $ref: '#/$defs/outer',
      $defs: {
        outer: {
          type: 'object',
          properties: { inner: { $id: 'https://x/inner', $defs: { outer: { type: 'integer' } }, $ref: '#/$defs/outer' } },
        },
      },
    })
    const inner = node.properties!.find((p) => p.name === 'inner')!.node
    expect(inner.kind).toBe('unresolved')
    expect(inner.recursive).toBeFalsy()
  })
})

describe('outline: a type list on a root with $id', () => {
  it('still resolves references in the options, like the validator', () => {
    const node = describeSchema({
      $id: 'urn:x',
      type: ['object', 'null'],
      $defs: { n: { type: 'integer' } },
      properties: { a: { $ref: '#/$defs/n' } },
    })
    const object = node.options!.find((o) => o.kind === 'object')!
    expect(object.properties!.find((p) => p.name === 'a')!.node.kind).not.toBe('unresolved')
  })
})
