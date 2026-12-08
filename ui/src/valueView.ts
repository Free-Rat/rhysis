/**
 * Pure model behind the value viewer: turns a payload into a small tree that
 * the UI renders as parsed fields, tables, chips or a raw block.
 */
import { previewJson } from './vm'
import { type Language, detectLanguage } from './highlight'
import type { JsonValue } from './types'

export type ValueKind =
  | 'null'
  | 'boolean'
  | 'number'
  | 'text'
  | 'object'
  | 'list'
  | 'table'
  | 'json-in-text'
  | 'raw'

export interface ValueNode {
  kind: ValueKind
  /** What the Raw view shows: pretty JSON, or the original string for text. */
  raw: string
  /** boolean / number. */
  value?: boolean | number
  /** text and raw: the string itself. */
  text?: string
  /** raw: a highlighting hint ('text' means do not highlight). */
  language?: Language
  /** raw: why it is shown raw ('not valid JSON', 'text', 'too deep'). */
  note?: string
  /** object: ordered fields. */
  fields?: { key: string; node: ValueNode }[]
  /** object: key count; list/table: element count. */
  size?: number
  /** list: children. */
  items?: ValueNode[]
  /** list: every item is short and primitive, so it renders inline as chips. */
  inline?: boolean
  /** table: column names and rows (null = key missing in that row). */
  columns?: string[]
  rows?: (ValueNode | null)[][]
  /** object / list / table: how many entries were left out by a cap. */
  more?: number
  /** json-in-text: the parsed string. */
  child?: ValueNode
}

export const LIMITS = {
  maxDepth: 8,
  maxItems: 100,
  maxKeys: 200,
  maxRows: 50,
  maxColumns: 12,
  longText: 200,
  chipText: 40,
}

/**
 * Pretty JSON of a value. JSON.stringify throws on very deep nesting; then the
 * bounded preview is shown instead. Never coerces an object with String(),
 * which throws for one whose `toString` is not a function.
 */
const pretty = (value: JsonValue): string => {
  // A very deep value goes straight to the preview: letting JSON.stringify
  // overflow the stack first is slow, and it would happen at every level.
  // Between the two depths, compact JSON: still the whole value, so Copy copies it.
  const deep = deeperThan(value, PRETTY_DEPTH)
  if (deep && deeperThan(value, STRINGIFY_DEPTH)) return safePreview(value)
  try {
    return (deep ? JSON.stringify(value) : JSON.stringify(value, null, 2)) ?? 'null'
  } catch {
    return safePreview(value)
  }
}

/** Deeper than this, compact JSON without indentation, which alone grows with depth squared. */
const PRETTY_DEPTH = 100
/** JSON.stringify nests this deep without trouble in every browser; deeper, the bounded preview. */
const STRINGIFY_DEPTH = 1000

/** Is any container nested more than `limit` levels deep? Iterative, stops at the first. */
function deeperThan(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 0]]
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!
    if (typeof node !== 'object' || node === null) continue
    if (depth >= limit) return true
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1])
    }
  }
  return false
}

function safePreview(value: unknown): string {
  try {
    return previewJson(value)
  } catch {
    return '(this value cannot be shown)'
  }
}

const isPlainObject = (value: unknown): value is { [key: string]: JsonValue } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPrimitive = (value: unknown): boolean =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value)

function describeString(text: string, depth: number, textOnly = false): ValueNode {
  const trimmed = text.trim()
  if (!textOnly && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        return {
          kind: 'json-in-text',
          raw: text,
          text,
          child: describeAt(parsed as JsonValue, depth + 1),
        }
      }
    } catch {
      // fall through to the raw block below
    }
    return { kind: 'raw', raw: text, text, language: 'json', note: 'not valid JSON' }
  }
  if (text.includes('\n') || text.length > LIMITS.longText) {
    const firstLine = text.split('\n', 1)[0]
    return {
      kind: 'raw',
      raw: text,
      text,
      language: firstLine.startsWith('#!') ? detectLanguage('', firstLine) : 'text',
      note: 'text',
    }
  }
  return { kind: 'text', raw: text, text }
}

function asTable(items: JsonValue[], depth: number): ValueNode | null {
  if (items.length < 2) return null
  const objects: { [key: string]: JsonValue }[] = []
  for (const item of items) {
    if (!isPlainObject(item)) return null
    objects.push(item)
  }
  const columns: string[] = []
  const seen = new Set<string>()
  for (const obj of objects) {
    for (const key of Object.keys(obj)) {
      if (!seen.has(key)) {
        seen.add(key)
        columns.push(key)
      }
    }
  }
  if (columns.length === 0 || columns.length > LIMITS.maxColumns) return null
  const shown = objects.slice(0, LIMITS.maxRows)
  const rows: (ValueNode | null)[][] = []
  for (const obj of objects) {
    const shared = Object.keys(obj).length
    if (shared * 2 < columns.length) return null
  }
  for (const obj of shown) {
    const row: (ValueNode | null)[] = []
    for (const column of columns) {
      if (!(column in obj)) {
        row.push(null)
        continue
      }
      const cell = obj[column]
      if (!isPrimitive(cell)) return null
      const node = describeAt(cell, depth + 1)
      if (!['null', 'boolean', 'number', 'text'].includes(node.kind)) return null
      row.push(node)
    }
    rows.push(row)
  }
  return {
    kind: 'table',
    raw: pretty(items),
    columns,
    rows,
    size: items.length,
    ...(items.length > shown.length ? { more: items.length - shown.length } : {}),
  }
}

function describeAt(value: JsonValue, depth: number): ValueNode {
  try {
    if (value === null || value === undefined) return { kind: 'null', raw: 'null' }
    if (typeof value === 'boolean') return { kind: 'boolean', raw: String(value), value }
    if (typeof value === 'number') return { kind: 'number', raw: String(value), value }
    if (typeof value === 'string') return describeString(value, depth)
    if (depth > LIMITS.maxDepth) {
      const text = pretty(value)
      return { kind: 'raw', raw: text, text, language: 'json', note: 'too deep' }
    }
    if (Array.isArray(value)) {
      const table = asTable(value, depth)
      if (table) return table
      const shown = value.slice(0, LIMITS.maxItems)
      const items = shown.map((item) => describeAt(item, depth + 1))
      const inline = items.every(
        (item) =>
          ['null', 'boolean', 'number'].includes(item.kind) ||
          (item.kind === 'text' && (item.text ?? '').length <= LIMITS.chipText),
      )
      return {
        kind: 'list',
        raw: pretty(value),
        items,
        inline,
        size: value.length,
        ...(value.length > shown.length ? { more: value.length - shown.length } : {}),
      }
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value)
      const fields = keys
        .slice(0, LIMITS.maxKeys)
        .map((key) => ({ key, node: describeAt(value[key], depth + 1) }))
      return {
        kind: 'object',
        raw: pretty(value),
        fields,
        size: keys.length,
        ...(keys.length > fields.length ? { more: keys.length - fields.length } : {}),
      }
    }
    return { kind: 'text', raw: String(value), text: String(value) }
  } catch {
    const text = safePreview(value)
    return { kind: 'raw', raw: text, text, language: 'text', note: 'text' }
  }
}

/**
 * `textOnly` is for ports whose schema says the value is text: a string that
 * happens to look like JSON stays text there.
 */
export function describeValue(value: JsonValue, options: { textOnly?: boolean } = {}): ValueNode {
  if (options.textOnly && typeof value === 'string') return describeString(value, 0, true)
  return describeAt(value, 0)
}
