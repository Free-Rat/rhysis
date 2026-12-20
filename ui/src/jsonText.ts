/**
 * JSON text for payloads and schemas, made only when asked for (Raw, Copy),
 * and the small helpers the value tree shows one level at a time with.
 */

/** Up to this depth the text is indented; deeper, indentation alone would grow with depth squared. */
export const PRETTY_DEPTH = 100

/** The display of long text stops here, saying so; Copy always gives all of it. */
export const SHOWN_CHARS = 100_000

/** Is any container nested more than `limit` levels deep? Iterative; stops at the first. */
export function deeperThan(value: unknown, limit: number): boolean {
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

/** Members JSON.stringify leaves out of an object (and writes as null in an array). */
const skipped = (value: unknown) =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

function scalar(value: unknown): string {
  if (typeof value === 'bigint') throw new TypeError('a BigInt is not JSON')
  return JSON.stringify(value) ?? 'null'
}

type Frame = {
  container: unknown[] | Record<string, unknown>
  keys: string[] | null
  next: number
  depth: number
}

/**
 * JSON.stringify(value, null, indent) without recursion, for values nested
 * deeper than the native call can go. Same output for JSON data.
 */
export function stringifyIterative(value: unknown, indent = 0): string {
  const out: string[] = []
  const stack: Frame[] = []
  const open = new Set<object>()
  const newline = (depth: number) => (indent > 0 ? '\n' + ' '.repeat(indent * depth) : '')
  const write = (item: unknown, depth: number) => {
    if (typeof item !== 'object' || item === null) return void out.push(scalar(item))
    if (open.has(item)) throw new TypeError('a cyclic value is not JSON')
    open.add(item)
    if (Array.isArray(item)) {
      stack.push({ container: item, keys: null, next: 0, depth })
      out.push('[')
    } else {
      const record = item as Record<string, unknown>
      stack.push({ container: record, keys: Object.keys(record).filter((k) => !skipped(record[k])), next: 0, depth })
      out.push('{')
    }
  }
  write(skipped(value) ? null : value, 0)
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    const size = frame.keys ? frame.keys.length : (frame.container as unknown[]).length
    if (frame.next >= size) {
      stack.pop()
      open.delete(frame.container)
      out.push((size > 0 ? newline(frame.depth) : '') + (frame.keys ? '}' : ']'))
      continue
    }
    out.push((frame.next > 0 ? ',' : '') + newline(frame.depth + 1))
    if (frame.keys) {
      const key = frame.keys[frame.next++]
      out.push(JSON.stringify(key) + (indent > 0 ? ': ' : ':'))
      write((frame.container as Record<string, unknown>)[key], frame.depth + 1)
    } else {
      const item = (frame.container as unknown[])[frame.next++]
      write(skipped(item) ? null : item, frame.depth + 1)
    }
  }
  return out.join('')
}

/**
 * The complete JSON of a value: indented by two up to PRETTY_DEPTH, compact
 * past it. The native serializer first; the iterative one where the native
 * one would run out of stack. Throws only for what is not JSON at all.
 */
export function serializeJson(value: unknown): string {
  if (deeperThan(value, PRETTY_DEPTH)) return stringifyIterative(value)
  try {
    return JSON.stringify(value, null, 2) ?? 'null'
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return stringifyIterative(value, 2)
  }
}

export const isContainer = (value: unknown): value is unknown[] | Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** `{ 3 fields }`, `[ 1 item ]`. */
export function sizeLabel(value: unknown[] | Record<string, unknown>, size: number): string {
  if (Array.isArray(value)) return `[ ${size} ${size === 1 ? 'item' : 'items'} ]`
  return `{ ${size} ${size === 1 ? 'field' : 'fields'} }`
}

/** A scalar as one line of JSON, a long string cut at `max` characters (`cut` says how many are left out). */
export function scalarLine(value: unknown, max = 500): { text: string; cut: number } {
  if (typeof value === 'string' && value.length > max) {
    return { text: JSON.stringify(value.slice(0, max)).slice(0, -1) + '…', cut: value.length - max }
  }
  return { text: scalar(value), cut: 0 }
}
