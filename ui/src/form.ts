/**
 * Run-input form logic: map a port's JSON Schema to an editor, parse raw form
 * text into JSON values, and validate required ports before a run starts.
 */

import type { Bundle, JsonSchema, JsonValue, PayloadError, Port } from './types'

export type FieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'json' | 'enum'

export type Field = {
  key: string
  node: string
  port: string
  spec: Port
  schema: JsonSchema | undefined
  kind: FieldKind
}

export function fieldKind(schema: JsonSchema | undefined): FieldKind {
  if (!schema) return 'json'
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return 'enum'
  const declared = Array.isArray(schema.type) ? schema.type[0] : schema.type
  switch (declared) {
    case 'string':
      return 'string'
    case 'number':
      return 'number'
    case 'integer':
      return 'integer'
    case 'boolean':
      return 'boolean'
    case 'object':
    case 'array':
      return 'json'
    default:
      return schema.properties || schema.items ? 'json' : 'json'
  }
}

export function buildFields(
  bundle: Bundle,
  open: { node: string; port: string; spec: Port }[],
): Field[] {
  return open.map(({ node, port, spec }) => {
    const schema = bundle.schemas[spec.schema]
    return {
      key: `${node}.${port}`,
      node,
      port,
      spec,
      schema,
      kind: fieldKind(schema),
    }
  })
}

/** Raw starter text for a field: the schema default if it has one. */
export function defaultRaw(field: Field): string {
  const fallback = field.schema?.default
  if (fallback === undefined) return ''
  return typeof fallback === 'string' ? fallback : JSON.stringify(fallback)
}

export type ParseResult = { ok: true; value: JsonValue } | { ok: false; error: string }

export function parseField(field: Field, raw: string): ParseResult {
  const text = raw.trim()
  switch (field.kind) {
    case 'boolean':
      if (text === 'true') return { ok: true, value: true }
      if (text === 'false') return { ok: true, value: false }
      return { ok: false, error: text === '' ? 'required' : 'not true or false' }
    case 'integer': {
      if (!/^-?\d+$/.test(text)) {
        return { ok: false, error: text === '' ? 'required' : 'not an integer' }
      }
      return { ok: true, value: Number.parseInt(text, 10) }
    }
    case 'number': {
      const value = Number(text)
      if (text === '' || !Number.isFinite(value)) {
        return { ok: false, error: text === '' ? 'required' : 'not a number' }
      }
      return { ok: true, value }
    }
    case 'enum': {
      const options = field.schema?.enum ?? []
      if (!options.some((option) => String(option) === text)) {
        return { ok: false, error: text === '' ? 'required' : 'not one of the allowed values' }
      }
      const match = options.find((option) => String(option) === text)
      return { ok: true, value: match === undefined ? text : match }
    }
    case 'string':
      return { ok: true, value: raw }
    case 'json': {
      if (text === '') return { ok: false, error: 'required' }
      try {
        return { ok: true, value: JSON.parse(text) as JsonValue }
      } catch (error) {
        return {
          ok: false,
          error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    default:
      return { ok: false, error: 'unsupported field kind' }
  }
}

/**
 * The engine's rejections of a field's submitted value, while the field still
 * holds that value. Once the text is edited to anything else they are stale
 * and are not shown.
 */
export function rejectionsFor(
  field: Field,
  raw: string,
  rejection: { draft: Record<string, string>; inputs: Record<string, JsonValue>; errors: PayloadError[] },
): { value: JsonValue; errors: PayloadError[] } | undefined {
  const errors = rejection.errors.filter(
    (error) => error.direction === 'input' && `${error.node}.${error.port}` === field.key,
  )
  if (errors.length === 0) return undefined
  if (!Object.prototype.hasOwnProperty.call(rejection.inputs, field.key)) return undefined
  const submitted = rejection.inputs[field.key]
  if (raw !== (rejection.draft[field.key] ?? defaultRaw(field))) return undefined
  return { value: submitted, errors }
}

export type CollectResult =
  | { ok: true; inputs: Record<string, JsonValue> }
  | { ok: false; errors: Record<string, string> }

/**
 * Collect run inputs from raw field text. Optional ports left empty are
 * omitted; a required port must parse before the run may start.
 */
export function collectInputs(fields: Field[], raws: Record<string, string>): CollectResult {
  const inputs: Record<string, JsonValue> = {}
  const errors: Record<string, string> = {}
  for (const field of fields) {
    const raw = raws[field.key] ?? ''
    if (!field.spec.required && raw.trim() === '') continue
    const parsed = parseField(field, raw)
    if (parsed.ok) {
      inputs[field.key] = parsed.value
    } else if (field.spec.required || raw.trim() !== '') {
      errors[field.key] = parsed.error
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, inputs }
}
