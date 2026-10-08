import type { JsonValue } from '../types'

export function JsonBlock({
  value,
  className = '',
}: {
  value: JsonValue | unknown
  className?: string
}) {
  // Strings are payloads too (a text output, an error line): show them raw
  // rather than JSON-escaped.
  const text =
    typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? 'null')
  return <pre className={`json-block ${className}`.trim()}>{text}</pre>
}

export function formatTimestamp(timestamp: number): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime()) || timestamp === 0) return '—'
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3,
  )}`
}
