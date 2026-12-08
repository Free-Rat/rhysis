import { describe, expect, it } from 'vitest'
import type { JsonValue } from './types'
import { LIMITS, describeValue } from './valueView'

describe('describeValue', () => {
  it('describes primitives', () => {
    expect(describeValue(null).kind).toBe('null')
    expect(describeValue(true)).toMatchObject({ kind: 'boolean', value: true, raw: 'true' })
    expect(describeValue(4.5)).toMatchObject({ kind: 'number', value: 4.5, raw: '4.5' })
    expect(describeValue('hello')).toMatchObject({ kind: 'text', text: 'hello', raw: 'hello' })
    expect(describeValue('')).toMatchObject({ kind: 'text', text: '' })
  })

  it('describes objects in key order, nested, and empty', () => {
    const node = describeValue({ b: 1, a: { c: [1, 2] } })
    expect(node.kind).toBe('object')
    expect(node.size).toBe(2)
    expect(node.fields?.map((f) => f.key)).toEqual(['b', 'a'])
    expect(node.fields?.[1].node.kind).toBe('object')
    expect(node.fields?.[1].node.fields?.[0].node).toMatchObject({ kind: 'list', inline: true, size: 2 })
    expect(describeValue({})).toMatchObject({ kind: 'object', size: 0, fields: [] })
    expect(describeValue([])).toMatchObject({ kind: 'list', size: 0, inline: true })
  })

  it('makes a table of uniform objects with primitive values', () => {
    const node = describeValue([
      { id: 1, name: 'a' },
      { id: 2, name: 'b', extra: true },
    ])
    expect(node.kind).toBe('table')
    expect(node.columns).toEqual(['id', 'name', 'extra'])
    expect(node.rows?.[0][2]).toBeNull()
    expect(node.rows?.[1][1]?.text).toBe('b')
  })

  it('does not make a table of mixed or nested rows', () => {
    expect(describeValue([{ a: 1 }, 5]).kind).toBe('list')
    expect(describeValue([{ a: { x: 1 } }, { a: { x: 2 } }]).kind).toBe('list')
    expect(describeValue([{ a: 1 }, { b: 2, c: 3, d: 4 }]).kind).toBe('list')
    expect(describeValue([{ a: 1 }]).kind).toBe('list')
  })

  it('renders primitive lists inline, long or mixed ones not', () => {
    expect(describeValue([1, 'x', null, true]).inline).toBe(true)
    expect(describeValue(['x'.repeat(60)]).inline).toBe(false)
    expect(describeValue([[1], 2]).inline).toBe(false)
  })

  it('parses a string containing JSON', () => {
    const node = describeValue('  {"a": [1, 2]} ')
    expect(node.kind).toBe('json-in-text')
    expect(node.child?.kind).toBe('object')
    expect(node.raw).toBe('  {"a": [1, 2]} ')
    expect(describeValue('[1,2]').child?.kind).toBe('list')
  })

  it('falls back to raw for broken JSON-looking strings', () => {
    const node = describeValue('{"a": 1,')
    expect(node).toMatchObject({ kind: 'raw', note: 'not valid JSON', language: 'json', text: '{"a": 1,' })
    expect(describeValue('[note] hello').kind).toBe('raw')
  })

  it('keeps multi-line and long text as raw blocks, prose unhighlighted', () => {
    const art = ' _\n| |\n|_|\n'
    expect(describeValue(art)).toMatchObject({ kind: 'raw', text: art, raw: art, language: 'text', note: 'text' })
    expect(describeValue('x'.repeat(LIMITS.longText + 1)).kind).toBe('raw')
    expect(describeValue('x'.repeat(LIMITS.longText)).kind).toBe('text')
    expect(describeValue('#!/usr/bin/env python3\nprint(1)').language).toBe('python')
  })

  it('treats JSON-looking strings as text when asked', () => {
    expect(describeValue('{"a":1}', { textOnly: true }).kind).toBe('text')
    expect(describeValue('{broken', { textOnly: true }).kind).toBe('text')
  })

  it('caps rows, items, keys and depth', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ i }))
    const table = describeValue(rows)
    expect(table.rows).toHaveLength(LIMITS.maxRows)
    expect(table.more).toBe(30)
    const list = describeValue(Array.from({ length: 150 }, (_, i) => i))
    expect(list.items).toHaveLength(LIMITS.maxItems)
    expect(list.more).toBe(50)
    const big = describeValue(Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${i}`, i])))
    expect(big.fields).toHaveLength(LIMITS.maxKeys)
    expect(big.more).toBe(50)
    let deep: JsonValue = 1
    for (let i = 0; i < 30; i++) deep = { x: deep }
    let node = describeValue(deep)
    let levels = 0
    while (node.kind === 'object') {
      node = node.fields![0].node
      levels++
    }
    expect(node).toMatchObject({ kind: 'raw', note: 'too deep' })
    expect(levels).toBeLessThanOrEqual(LIMITS.maxDepth + 1)
  })

  it('handles unicode', () => {
    const node = describeValue({ 'ключ': '日本語 ✓ 😀' })
    expect(node.fields?.[0].key).toBe('ключ')
    expect(node.fields?.[0].node.text).toBe('日本語 ✓ 😀')
  })

  it('raw always round-trips', () => {
    const values: JsonValue[] = [
      null,
      false,
      0,
      -3.5,
      'plain',
      'line\nbreak',
      '{"a":1}',
      '{broken',
      [],
      {},
      [1, 2, 3],
      [{ a: 1 }, { a: 2 }],
      { a: { b: [1, { c: 'd' }] }, e: 'é' },
    ]
    for (const value of values) {
      const raw = describeValue(value).raw
      expect(typeof value === 'string' ? raw : JSON.parse(raw)).toEqual(value)
    }
  })
})

describe('values JSON.stringify cannot print', () => {
  it('falls back to a bounded preview without calling toString', () => {
    const deep = JSON.parse(`{"toString":null,"a":${'['.repeat(20000)}0${']'.repeat(20000)}}`) as JsonValue
    expect(() => JSON.stringify(deep)).toThrow()
    const node = describeValue(deep)
    expect(node.kind).toBe('object')
    expect(node.raw).toContain('"toString": null')
    expect(node.raw).toContain('[…]')
  })
})

describe('raw text of a deep value', () => {
  it('stays complete JSON past the indentation depth, so Copy copies the value', () => {
    let deep: JsonValue = 0
    for (let i = 0; i < 150; i++) deep = [deep]
    const node = describeValue(deep)
    expect(JSON.parse(node.raw)).toEqual(deep)
  })
})
