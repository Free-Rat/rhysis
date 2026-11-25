/**
 * A small, dependency-free JSON Schema validator for the subset the rhysis
 * schemas use. It reports plain-words problems and never throws.
 *
 * Supported: type (incl. integer, type lists), enum, const, required,
 * properties, additionalProperties (false or a schema), items (one schema),
 * minItems, maxItems, uniqueItems, minimum, maximum, exclusiveMinimum,
 * exclusiveMaximum, minLength, maxLength, pattern, oneOf, anyOf, allOf and
 * local $ref (#, #/$defs/x, #/definitions/x). Everything else is ignored.
 */
import type { JsonValue } from './types'

export interface Problem {
  path: string
  message: string
}

export interface Validation {
  ok: boolean
  problems: Problem[]
}

export const MAX_PROBLEMS = 20
const MAX_DEPTH = 64

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const fmt = (n: number) => n.toLocaleString('en-US')

function typeName(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return 'text'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number'
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    case 'object':
      return isObj(value)
    case 'array':
      return Array.isArray(value)
    default:
      return true
  }
}

const typeLabel = (type: string) => (type === 'string' ? 'text' : type)

function resolveRef(root: unknown, ref: string): unknown {
  if (ref === '#') return root
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref)
  if (!m || !isObj(root)) return undefined
  const defs = root[m[1]]
  if (!isObj(defs)) return undefined
  const key = m[2].replace(/~1/g, '/').replace(/~0/g, '~')
  return Object.prototype.hasOwnProperty.call(defs, key) ? defs[key] : undefined
}

const keyPath = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`

function check(schema: unknown, root: unknown, value: unknown, path: string, depth: number, out: Problem[]): void {
  if (out.length >= MAX_PROBLEMS || depth > MAX_DEPTH) return
  if (schema === false) {
    out.push({ path, message: 'is not allowed here' })
    return
  }
  if (!isObj(schema)) return
  const add = (message: string) => {
    if (out.length < MAX_PROBLEMS) out.push({ path, message })
  }

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(root, schema.$ref)
    if (target !== undefined) check(target, root, value, path, depth + 1, out)
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) check(sub, root, value, path, depth + 1, out)
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const options = schema[key]
    if (Array.isArray(options) && options.length > 0) {
      const ok = options.some((option) => {
        const trial: Problem[] = []
        check(option, root, value, path, depth + 1, trial)
        return trial.length === 0
      })
      if (!ok) add('matches none of the options')
    }
  }

  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === 'string') : []
  let typeOk = true
  if (types.length > 0 && !types.some((t) => matchesType(t, value))) {
    typeOk = false
    add(`expected ${types.map(typeLabel).join(' or ')}, got ${typeName(value)}`)
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    add(`must be one of ${schema.enum.map((o) => JSON.stringify(o)).join(', ')}`)
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    add(`must be ${JSON.stringify(schema.const)}`)
  }

  if (typeof value === 'number') {
    if (isNum(schema.minimum) && value < schema.minimum) add(`must be at least ${fmt(schema.minimum)}`)
    if (isNum(schema.maximum) && value > schema.maximum) add(`must be at most ${fmt(schema.maximum)}`)
    if (isNum(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) add(`must be greater than ${fmt(schema.exclusiveMinimum)}`)
    if (isNum(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum) add(`must be less than ${fmt(schema.exclusiveMaximum)}`)
  }

  if (typeof value === 'string') {
    if (isNum(schema.minLength) && value.length < schema.minLength) add(`must be at least ${fmt(schema.minLength)} characters`)
    if (isNum(schema.maxLength) && value.length > schema.maxLength) add(`must be at most ${fmt(schema.maxLength)} characters`)
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern, 'u').test(value)) add(`does not match the pattern ${schema.pattern}`)
      } catch {
        // an unusable pattern is ignored
      }
    }
  }

  if (Array.isArray(value)) {
    if (isNum(schema.minItems) && value.length < schema.minItems) add(`must have at least ${fmt(schema.minItems)} ${schema.minItems === 1 ? 'item' : 'items'}`)
    if (isNum(schema.maxItems) && value.length > schema.maxItems) add(`must have at most ${fmt(schema.maxItems)} ${schema.maxItems === 1 ? 'item' : 'items'}`)
    if (schema.uniqueItems === true) {
      const seen = new Set<string>()
      for (const item of value) {
        const key = JSON.stringify(item)
        if (seen.has(key)) {
          add('items must be unique')
          break
        }
        seen.add(key)
      }
    }
    if (isObj(schema.items) || typeof schema.items === 'boolean') {
      for (let i = 0; i < value.length && out.length < MAX_PROBLEMS; i++) {
        check(schema.items, root, value[i], `${path}[${i}]`, depth + 1, out)
      }
    }
  }

  if (isObj(value) && typeOk) {
    const props = isObj(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === 'string' && !(name in value)) {
          if (out.length < MAX_PROBLEMS) out.push({ path: keyPath(path, name), message: 'is required' })
        }
      }
    }
    for (const [name, child] of Object.entries(value)) {
      if (out.length >= MAX_PROBLEMS) break
      if (Object.prototype.hasOwnProperty.call(props, name)) {
        check(props[name], root, child, keyPath(path, name), depth + 1, out)
      } else if (schema.additionalProperties === false) {
        out.push({ path: keyPath(path, name), message: 'is not allowed here' })
      } else if (isObj(schema.additionalProperties)) {
        check(schema.additionalProperties, root, child, keyPath(path, name), depth + 1, out)
      }
    }
  }
}

export function validateAgainst(schema: unknown, value: JsonValue): Validation {
  const problems: Problem[] = []
  try {
    check(schema, schema, value, 'value', 0, problems)
  } catch {
    // never throws: whatever was found so far stands
  }
  return { ok: problems.length === 0, problems }
}
