import { describe, expect, it } from 'vitest'
import { PRETTY_DEPTH, deeperThan, scalarLine, serializeJson, sizeLabel, stringifyIterative } from './jsonText'

/** `[[[…1…]]]` nested `depth` levels, built without recursion. */
function nestedLists(depth: number): unknown {
  let value: unknown = 1
  for (let i = 0; i < depth; i++) value = [value]
  return value
}

function nestedObjects(depth: number): unknown {
  let value: unknown = { leaf: 'x"\u202e' }
  for (let i = 0; i < depth; i++) value = { a: value, n: i }
  return value
}

describe('stringifyIterative', () => {
  const samples: unknown[] = [
    null,
    true,
    0,
    -1.5e300,
    'a "quoted"\n\u0001 \u202e line',
    [],
    {},
    [[], {}, [{}]],
    { a: 1, b: [1, 'two', null, { c: false }], '': { 'weird key"': [] }, __proto__x: 0 },
    JSON.parse('{"__proto__": {"x": 1}, "u": "\\ud800"}'),
  ]

  it('writes exactly what JSON.stringify writes, compact and indented', () => {
    for (const value of samples) {
      expect(stringifyIterative(value)).toBe(JSON.stringify(value))
      expect(stringifyIterative(value, 2)).toBe(JSON.stringify(value, null, 2))
    }
  })

  it('treats members JSON leaves out as JSON.stringify does', () => {
    const value = { a: undefined, b: () => 1, c: [undefined, () => 1], d: 1 }
    expect(stringifyIterative(value, 2)).toBe(JSON.stringify(value, null, 2))
  })

  it('refuses a cycle instead of looping', () => {
    const value: Record<string, unknown> = {}
    value.self = value
    expect(() => stringifyIterative(value)).toThrow(TypeError)
  })
})

describe('serializeJson', () => {
  it('indents ordinary values like JSON.stringify(value, null, 2)', () => {
    const value = { value: 289, metadata: { label: 'demo', tags: ['number'] } }
    expect(serializeJson(value)).toBe(JSON.stringify(value, null, 2))
    expect(serializeJson('text')).toBe('"text"')
  })

  it('writes 12,000 nested lists completely, beyond the native recursion', () => {
    const depth = 12_000
    const text = serializeJson(nestedLists(depth))
    expect(text).toBe(`${'['.repeat(depth)}1${']'.repeat(depth)}`)
  })

  it('writes 12,000 nested objects as valid JSON that parses back to the same text', () => {
    const value = nestedObjects(12_000)
    const text = serializeJson(value)
    expect(text.startsWith('{"a":{"a":')).toBe(true)
    expect(text).toContain('{"leaf":"x\\"\u202e"}')
    expect(text.endsWith(',"n":11999}')).toBe(true)
    expect(stringifyIterative(JSON.parse(text))).toBe(text)
  })

  it('stays indented up to PRETTY_DEPTH and turns compact past it', () => {
    expect(serializeJson(nestedLists(PRETTY_DEPTH))).toBe(JSON.stringify(nestedLists(PRETTY_DEPTH), null, 2))
    expect(serializeJson(nestedLists(PRETTY_DEPTH + 1))).toBe(JSON.stringify(nestedLists(PRETTY_DEPTH + 1)))
  })

  it('does not cut a large value', () => {
    const value = Array.from({ length: 200_000 }, (_, i) => ({ i }))
    const text = serializeJson(value)
    expect(text).toBe(JSON.stringify(value, null, 2))
  })
})

describe('tree helpers', () => {
  it('measures depth without recursion', () => {
    expect(deeperThan(nestedLists(50_000), 40_000)).toBe(true)
    expect(deeperThan(nestedLists(10), 10)).toBe(false)
    expect(deeperThan('flat', 0)).toBe(false)
  })

  it('labels sizes', () => {
    expect(sizeLabel([1], 1)).toBe('[ 1 item ]')
    expect(sizeLabel({}, 2)).toBe('{ 2 fields }')
  })

  it('cuts a long string for a row and says how much is left out', () => {
    expect(scalarLine('a'.repeat(600), 500)).toEqual({ text: `"${'a'.repeat(500)}…`, cut: 100 })
    expect(scalarLine('short')).toEqual({ text: '"short"', cut: 0 })
    expect(scalarLine(null)).toEqual({ text: 'null', cut: 0 })
  })
})
