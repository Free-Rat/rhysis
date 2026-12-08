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
    expect(m).toContain('value.branch must be at least 1 character')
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
    expect(m).toContain('value.metadata.tags[1] must be at least 1 character')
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
    expect(validateAgainst({ foo: 1 }, 'x')).toEqual({ ok: true, problems: [], unchecked: [] })
    expect(validateAgainst({ format: 'email' }, 'x').unchecked).toEqual(['format'])
    expect(validateAgainst({ pattern: '(' }, 'x').unchecked).toEqual(['pattern ('])
    expect(validateAgainst({ $ref: '#' }, 1).ok).toBe(true)
    expect(validateAgainst({ $ref: '#/$defs/missing' }, 1).unchecked).toEqual(['reference #/$defs/missing'])
    const loop = { $defs: { a: { $ref: '#/$defs/a' } }, $ref: '#/$defs/a' }
    expect(validateAgainst(loop, 1).ok).toBe(true)
    const many = Array.from({ length: 100 }, () => 'x')
    expect(validateAgainst({ type: 'array', items: { type: 'integer' } }, many).problems).toHaveLength(20)
  })

  it('requires exactly one oneOf branch', () => {
    const one = { oneOf: [{ type: 'integer' }, { type: 'number' }] }
    expect(messages(validateAgainst(one, 1))).toEqual(['value matches more than one of the options, but must match exactly one'])
    expect(validateAgainst(one, 1.5).ok).toBe(true)
    expect(messages(validateAgainst(one, 'x'))).toEqual(['value matches none of the options'])
  })

  it('compares objects regardless of key order', () => {
    const a = { x: 1, y: { p: [1, 2], q: 'z' } }
    const b = { y: { q: 'z', p: [1, 2] }, x: 1 }
    expect(validateAgainst({ const: a }, b).ok).toBe(true)
    expect(validateAgainst({ enum: [a] }, b).ok).toBe(true)
    expect(messages(validateAgainst({ uniqueItems: true }, [a, b]))).toEqual(['value items must be unique'])
    expect(validateAgainst({ uniqueItems: true }, [[1, 2], [2, 1]]).ok).toBe(true)
  })

  it('checks own properties and counts characters, not UTF-16 units', () => {
    expect(messages(validateAgainst({ required: ['constructor'] }, {}))).toEqual(['value.constructor is required'])
    expect(validateAgainst({ maxLength: 1 }, '😀').ok).toBe(true)
    expect(messages(validateAgainst({ minLength: 2 }, '😀'))).toEqual(['value must be at least 2 characters'])
  })

  it('checks multipleOf, not, if/then/else, contains and dependentRequired', () => {
    expect(messages(validateAgainst({ multipleOf: 0.5 }, 1.25))).toEqual(['value must be a multiple of 0.5'])
    expect(validateAgainst({ multipleOf: 0.1 }, 0.3).ok).toBe(true)
    expect(messages(validateAgainst({ not: { type: 'string' } }, 'x'))).toEqual(['value matches a schema it must not match'])
    const cond = { if: { type: 'integer' }, then: { minimum: 10 }, else: { type: 'string' } }
    expect(messages(validateAgainst(cond, 3))).toEqual(['value must be at least 10'])
    expect(messages(validateAgainst(cond, 1.5))).toEqual(['value expected text, got number'])
    expect(messages(validateAgainst({ contains: { const: 2 } }, [1, 3]))).toEqual(['value must contain a matching item'])
    expect(messages(validateAgainst({ dependentRequired: { a: ['b'] } }, { a: 1 }))).toEqual([
      'value.b is required when a is present',
    ])
  })

  it('applies items after prefixItems and lets patternProperties cover keys', () => {
    const tuple = { prefixItems: [{ type: 'string' }], items: { type: 'integer' } }
    expect(validateAgainst(tuple, ['a', 1, 2]).ok).toBe(true)
    expect(messages(validateAgainst(tuple, ['a', 'b']))).toEqual(['value[1] expected integer, got text'])
    const pp = { patternProperties: { '^x-': { type: 'string' } }, additionalProperties: false }
    expect(validateAgainst(pp, { 'x-a': 'ok' }).ok).toBe(true)
    expect(messages(validateAgainst(pp, { 'x-a': 1, b: 1 }))).toEqual([
      'value["x-a"] expected text, got number',
      'value.b is not allowed here',
    ])
  })

  it('resolves nested JSON Pointer and anchor references and checks recursive schemas', () => {
    const schema = {
      $defs: { box: { properties: { inner: { type: 'integer' } } }, named: { $anchor: 'name', type: 'string' } },
      properties: { a: { $ref: '#/$defs/box/properties/inner' }, b: { $ref: '#name' } },
    }
    expect(messages(validateAgainst(schema, { a: 'x', b: 1 }))).toEqual([
      'value.a expected integer, got text',
      'value.b expected text, got number',
    ])
    const tree = { type: 'object', properties: { n: { type: 'integer' }, kids: { type: 'array', items: { $ref: '#' } } } }
    expect(messages(validateAgainst(tree, { n: 1, kids: [{ n: 2, kids: [{ n: 'x' }] }] }))).toEqual([
      'value.kids[0].kids[0].n expected integer, got text',
    ])
  })

  it('reports an evaluation limit instead of claiming a match', () => {
    const wide = { anyOf: Array.from({ length: 300 }, () => ({ items: { anyOf: Array.from({ length: 300 }, () => ({ type: 'string' })) } })) }
    const r = validateAgainst(wide, [1])
    expect(r.unchecked).toContain('parts beyond the evaluation limit')
  })
})

describe('branches with unchecked rules', () => {
  it('never turns an unchecked branch into a definite problem', () => {
    const notFormat = validateAgainst({ not: { format: 'email' } }, 'not an email')
    expect(notFormat.problems).toEqual([])
    expect(notFormat.unchecked).toContain('format')
    const one = validateAgainst({ oneOf: [true, { unevaluatedProperties: false }] }, { extra: 1 })
    expect(one.problems).toEqual([])
    expect(one.unchecked).toContain('unevaluatedProperties')
    const anyUnknown = validateAgainst({ anyOf: [{ format: 'uri', type: 'string' }, { type: 'integer' }] }, 'x')
    expect(anyUnknown.problems).toEqual([])
    const cond = validateAgainst({ if: { format: 'date' }, then: { minLength: 99 }, else: false }, 'x')
    expect(cond.problems).toEqual([])
    expect(cond.unchecked).toContain('if/then/else with a condition not fully checked')
    const contains = validateAgainst({ contains: { format: 'email' } }, ['x'])
    expect(contains.problems).toEqual([])
  })

  it('still reports what is certain', () => {
    expect(validateAgainst({ anyOf: [{ format: 'uri', type: 'string' }, { type: 'integer' }] }, true).problems).toHaveLength(1)
    expect(validateAgainst({ oneOf: [true, { type: 'integer' }, { format: 'x' }] }, 1).problems).toHaveLength(1)
    expect(validateAgainst({ contains: { type: 'string' }, maxContains: 1 }, ['a', 'b']).problems).toHaveLength(1)
  })
})

describe('multipleOf in exact decimal arithmetic', () => {
  it('refuses large and tiny non-multiples and accepts decimal multiples', () => {
    expect(validateAgainst({ multipleOf: 3 }, 3_000_000_001).ok).toBe(false)
    expect(validateAgainst({ multipleOf: 2 }, 2_000_000_001).ok).toBe(false)
    expect(validateAgainst({ multipleOf: 1 }, 1e-10).ok).toBe(false)
    expect(validateAgainst({ multipleOf: 0.1 }, 0.3).ok).toBe(true)
    expect(validateAgainst({ multipleOf: 0.01 }, 19.99).ok).toBe(true)
    expect(validateAgainst({ multipleOf: 1e-10 }, 3e-10).ok).toBe(true)
    expect(validateAgainst({ multipleOf: 3 }, 3_000_000_000).ok).toBe(true)
  })
})

describe('references inside an embedded $id', () => {
  it('leaves them unchecked instead of resolving against the outer document', () => {
    const schema = {
      $defs: { inner: { type: 'string' } },
      properties: {
        n: { $id: 'https://example.com/n', $defs: { inner: { type: 'integer' } }, $ref: '#/$defs/inner' },
      },
    }
    const r = validateAgainst(schema, { n: 'text' })
    expect(r.problems).toEqual([])
    expect(r.unchecked).toContain('reference #/$defs/inner')
  })
})

describe('round 4: big values', () => {
  it('scans a very long list without spreading it, and says when it is too large', () => {
    const long = Array.from({ length: 150_000 }, (_, i) => i)
    const r = validateAgainst({ type: 'array', uniqueItems: true }, long)
    expect(r).toEqual({ ok: true, problems: [], unchecked: [] })
    const plain = validateAgainst({ uniqueItems: true }, Array.from({ length: 20_000 }, (_, i) => i % 10))
    expect(plain.problems).toHaveLength(1)
    expect(plain.unchecked).toEqual([])
  })

  it('does not report additionalProperties: true next to an uncompilable pattern', () => {
    const r = validateAgainst({ additionalProperties: true, patternProperties: { '(?<': {} } }, { a: 1 })
    expect(r.unchecked).toEqual(['pattern (?<'])
  })
})

describe('round 3: resources, unknown patterns, rounded integers', () => {
  it('does not follow a pointer into an embedded resource or an anchor inside one', () => {
    const pointer = validateAgainst(
      {
        $defs: { inner: { type: 'string' }, res: { $id: 'https://e.com/r', $defs: { inner: { type: 'integer' } }, properties: { n: { $ref: '#/$defs/inner' } } } },
        $ref: '#/$defs/res/properties/n',
      },
      'text',
    )
    expect(pointer.problems).toEqual([])
    expect(pointer.unchecked).toContain('reference #/$defs/res/properties/n')
    const anchor = validateAgainst({ $defs: { res: { $id: 'https://e.com/r', $defs: { a: { $anchor: 'a', type: 'integer' } } } }, $ref: '#a' }, 'x')
    expect(anchor.problems).toEqual([])
    expect(anchor.unchecked).toContain('reference #a')
  })

  it('leaves additionalProperties unchecked next to a pattern it cannot compile', () => {
    for (const additional of [false, { type: 'string' }]) {
      const r = validateAgainst({ patternProperties: { '(?<': true }, additionalProperties: additional }, { α: 1 })
      expect(r.problems).toEqual([])
      expect(r.unchecked).toContain('additionalProperties next to a pattern this browser cannot compile')
    }
  })

  it('does not decide equality or bounds with integers beyond 2^53', () => {
    const big = JSON.parse('[9007199254740992, 9007199254740993]') as number[]
    const unique = validateAgainst({ uniqueItems: true }, big)
    expect(unique.problems).toEqual([])
    expect(unique.unchecked).toContain('comparisons with integers beyond 2^53, which the browser rounds')
    const same = validateAgainst({ const: 9007199254740992 }, JSON.parse('9007199254740993') as number)
    expect(same.ok && same.unchecked.length > 0).toBe(true)
    // A rounded value still compares correctly with an exact bound.
    expect(validateAgainst({ maximum: 10 }, 9007199254740993).problems).toHaveLength(1)
    expect(validateAgainst({ type: 'number', maximum: 100 }, 1e20).problems).toHaveLength(1)
    expect(validateAgainst({ maximum: 9007199254740993 }, 1).unchecked).toContain(
      'comparisons with integers beyond 2^53, which the browser rounds',
    )
    expect(validateAgainst({ multipleOf: 3 }, 9007199254740993).unchecked).toContain(
      'comparisons with integers beyond 2^53, which the browser rounds',
    )
    expect(validateAgainst({ const: 3 }, 4).problems).toHaveLength(1)
  })
})

describe('round 5: anchors, loops, oversize values', () => {
  it('finds an anchor only where a schema can be, not inside annotation data', () => {
    const schema = {
      $defs: { real: { $anchor: 'target', type: 'integer' } },
      $ref: '#target',
      'x-example': { $anchor: 'target', type: 'string' },
    }
    expect(validateAgainst(schema, 1).ok).toBe(true)
    expect(validateAgainst(schema, 'x').problems).toHaveLength(1)
    const onlyInData = validateAgainst({ $ref: '#t', 'x-example': { $anchor: 't', type: 'string' } }, 1)
    expect(onlyInData.unchecked).toEqual(['reference #t'])
  })

  it('leaves a reference that loops back at the same place unchecked, also under not', () => {
    const schema = { not: { $ref: '#/$defs/loop' }, $defs: { loop: { $ref: '#/$defs/loop' } } }
    const r = validateAgainst(schema, 1)
    expect(r.problems).toEqual([])
    expect(r.unchecked.length).toBeGreaterThan(0)
  })

  it('says when a value is too large to scan for an equality check', () => {
    const huge = Array.from({ length: 1_000_001 }, () => 0)
    const r = validateAgainst({ enum: [0] }, huge)
    expect(r.problems).toEqual([])
    expect(r.unchecked).toEqual(['equality checks (enum, const, uniqueItems) on a value too large to scan'])
  })
})

describe('round 6: anchors only under 2020-12 subschema keywords', () => {
  it('does not find an anchor under additionalItems or a malformed items list', () => {
    expect(validateAgainst({ $ref: '#n', additionalItems: { $anchor: 'n', type: 'integer' } }, 'x').unchecked).toEqual([
      'reference #n',
    ])
    expect(validateAgainst({ $ref: '#n', items: [{ $anchor: 'n', type: 'integer' }] }, 'x').unchecked).toEqual([
      'reference #n',
    ])
  })
})
