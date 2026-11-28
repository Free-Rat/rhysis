/**
 * A small, dependency-free JSON Schema (draft 2020-12) validator for showing
 * whether a payload matches its port schema. It reports plain-words problems
 * and never throws.
 *
 * Checked: type (incl. integer, type lists), enum, const, required,
 * properties, patternProperties, additionalProperties, propertyNames,
 * min/maxProperties, dependentRequired, dependentSchemas, prefixItems, items,
 * contains, min/maxContains, min/maxItems, uniqueItems, minimum, maximum,
 * exclusiveMinimum, exclusiveMaximum, multipleOf, min/maxLength, pattern,
 * oneOf, anyOf, allOf, not, if/then/else, boolean schemas and local $ref.
 *
 * Anything that could change the verdict but is not checked (format,
 * unevaluated*, $dynamicRef, a reference that does not resolve, a pattern
 * this browser cannot compile, the evaluation limits) is listed in
 * `unchecked`, so the viewer never claims a full match it did not verify.
 */
import { resolveRef } from './schemaRef'
import type { JsonValue } from './types'

export interface Problem {
  path: string
  message: string
}

export interface Validation {
  /** No problems were found. Read together with `unchecked`. */
  ok: boolean
  problems: Problem[]
  /** Rules present in the schema that were not checked, in plain words. */
  unchecked: string[]
}

export const MAX_PROBLEMS = 20
const MAX_DEPTH = 64
/** Total schema evaluations per value; bounds pathological schemas. */
const MAX_STEPS = 50_000

const UNSUPPORTED = ['format', 'unevaluatedProperties', 'unevaluatedItems', '$dynamicRef', '$recursiveRef'] as const

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)
const fmt = (n: number) => n.toLocaleString('en-US')
const plural = (n: number, word: string) => `${fmt(n)} ${n === 1 ? word : `${word}s`}`

/** A stable encoding: object keys sorted, so equal JSON values encode equally. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObj(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'undefined'
}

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

const keyPath = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`

function compile(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern, 'u')
  } catch {
    return undefined
  }
}

interface Ctx {
  root: unknown
  steps: number
  unchecked: Set<string>
  /** `$ref` at an instance path currently being evaluated; a repeat adds nothing. */
  active: Set<string>
}

/** Evaluate in isolation (for oneOf, anyOf, not, if, contains): true when no problems. */
function passes(ctx: Ctx, schema: unknown, value: unknown, path: string, depth: number): boolean {
  const trial: Problem[] = []
  check(ctx, schema, value, path, depth, trial, 1)
  return trial.length === 0
}

function check(
  ctx: Ctx,
  schema: unknown,
  value: unknown,
  path: string,
  depth: number,
  out: Problem[],
  limit = MAX_PROBLEMS,
): void {
  if (out.length >= limit) return
  if (depth > MAX_DEPTH) {
    ctx.unchecked.add('parts nested deeper than the limit')
    return
  }
  if (++ctx.steps > MAX_STEPS) {
    ctx.unchecked.add('parts beyond the evaluation limit')
    return
  }
  const add = (message: string, at = path) => {
    if (out.length < limit) out.push({ path: at, message })
  }
  if (schema === false) {
    add('is not allowed here')
    return
  }
  if (!isObj(schema)) return
  const sub = (s: unknown, v: unknown, p: string) => check(ctx, s, v, p, depth + 1, out, limit)

  for (const key of UNSUPPORTED) if (own(schema, key)) ctx.unchecked.add(key)

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    const target = resolveRef(ctx.root, ref)
    if (target === undefined) ctx.unchecked.add(`reference ${ref}`)
    else {
      const marker = `${ref}\u0000${path}`
      if (!ctx.active.has(marker)) {
        ctx.active.add(marker)
        sub(target, value, path)
        ctx.active.delete(marker)
      }
    }
  }

  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) sub(s, value, path)
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    if (!schema.anyOf.some((s) => passes(ctx, s, value, path, depth + 1))) add('matches none of the options')
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matched = 0
    for (const s of schema.oneOf) {
      if (passes(ctx, s, value, path, depth + 1) && ++matched > 1) break
    }
    if (matched === 0) add('matches none of the options')
    else if (matched > 1) add('matches more than one of the options, but must match exactly one')
  }
  if (own(schema, 'not') && passes(ctx, schema.not, value, path, depth + 1)) add('matches a schema it must not match')
  if (own(schema, 'if')) {
    const branch = passes(ctx, schema.if, value, path, depth + 1) ? 'then' : 'else'
    if (own(schema, branch)) sub(schema[branch], value, path)
  }

  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === 'string') : []
  let typeOk = true
  if (types.length > 0 && !types.some((t) => matchesType(t, value))) {
    typeOk = false
    add(`expected ${types.map(typeLabel).join(' or ')}, got ${typeName(value)}`)
  }

  if (Array.isArray(schema.enum)) {
    const encoded = canonical(value)
    if (!schema.enum.some((option) => canonical(option) === encoded)) {
      add(`must be one of ${schema.enum.map((o) => JSON.stringify(o)).join(', ')}`)
    }
  }
  if (own(schema, 'const') && canonical(schema.const) !== canonical(value)) {
    add(`must be ${JSON.stringify(schema.const)}`)
  }

  if (typeof value === 'number') {
    if (isNum(schema.minimum) && value < schema.minimum) add(`must be at least ${fmt(schema.minimum)}`)
    if (isNum(schema.maximum) && value > schema.maximum) add(`must be at most ${fmt(schema.maximum)}`)
    if (isNum(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) add(`must be greater than ${fmt(schema.exclusiveMinimum)}`)
    if (isNum(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum) add(`must be less than ${fmt(schema.exclusiveMaximum)}`)
    if (isNum(schema.multipleOf) && schema.multipleOf > 0) {
      const q = value / schema.multipleOf
      if (Math.abs(q - Math.round(q)) > 1e-9 * Math.max(1, Math.abs(q))) add(`must be a multiple of ${fmt(schema.multipleOf)}`)
    }
  }

  if (typeof value === 'string') {
    // Length counts characters (code points), not UTF-16 units.
    const length = [...value].length
    if (isNum(schema.minLength) && length < schema.minLength) add(`must be at least ${plural(schema.minLength, 'character')}`)
    if (isNum(schema.maxLength) && length > schema.maxLength) add(`must be at most ${plural(schema.maxLength, 'character')}`)
    if (typeof schema.pattern === 'string') {
      const re = compile(schema.pattern)
      if (!re) ctx.unchecked.add(`pattern ${schema.pattern}`)
      else if (!re.test(value)) add(`does not match the pattern ${schema.pattern}`)
    }
  }

  if (Array.isArray(value)) {
    if (isNum(schema.minItems) && value.length < schema.minItems) add(`must have at least ${plural(schema.minItems, 'item')}`)
    if (isNum(schema.maxItems) && value.length > schema.maxItems) add(`must have at most ${plural(schema.maxItems, 'item')}`)
    if (schema.uniqueItems === true) {
      const seen = new Set<string>()
      for (const item of value) {
        const key = canonical(item)
        if (seen.has(key)) {
          add('items must be unique')
          break
        }
        seen.add(key)
      }
    }
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : []
    for (let i = 0; i < Math.min(prefix.length, value.length) && out.length < limit; i++) {
      sub(prefix[i], value[i], `${path}[${i}]`)
    }
    if (isObj(schema.items) || typeof schema.items === 'boolean') {
      for (let i = prefix.length; i < value.length && out.length < limit; i++) {
        sub(schema.items, value[i], `${path}[${i}]`)
      }
    }
    if (own(schema, 'contains')) {
      let count = 0
      for (let i = 0; i < value.length; i++) if (passes(ctx, schema.contains, value[i], `${path}[${i}]`, depth + 1)) count++
      const min = isNum(schema.minContains) ? schema.minContains : 1
      if (count < min) add(min === 1 ? 'must contain a matching item' : `must contain at least ${plural(min, 'matching item')}`)
      if (isNum(schema.maxContains) && count > schema.maxContains) add(`must contain at most ${plural(schema.maxContains, 'matching item')}`)
    }
  }

  if (isObj(value) && typeOk) {
    const keys = Object.keys(value)
    if (isNum(schema.minProperties) && keys.length < schema.minProperties) add(`must have at least ${plural(schema.minProperties, 'field')}`)
    if (isNum(schema.maxProperties) && keys.length > schema.maxProperties) add(`must have at most ${plural(schema.maxProperties, 'field')}`)
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === 'string' && !own(value, name)) add('is required', keyPath(path, name))
      }
    }
    if (isObj(schema.dependentRequired)) {
      for (const [name, needs] of Object.entries(schema.dependentRequired)) {
        if (!own(value, name) || !Array.isArray(needs)) continue
        for (const need of needs) {
          if (typeof need === 'string' && !own(value, need)) add(`is required when ${name} is present`, keyPath(path, need))
        }
      }
    }
    if (isObj(schema.dependentSchemas)) {
      for (const [name, s] of Object.entries(schema.dependentSchemas)) if (own(value, name)) sub(s, value, path)
    }
    const props = isObj(schema.properties) ? schema.properties : {}
    const patterns: [RegExp, unknown][] = []
    if (isObj(schema.patternProperties)) {
      for (const [p, s] of Object.entries(schema.patternProperties)) {
        const re = compile(p)
        if (re) patterns.push([re, s])
        else ctx.unchecked.add(`pattern ${p}`)
      }
    }
    for (const name of keys) {
      if (out.length >= limit) break
      const at = keyPath(path, name)
      if (own(schema, 'propertyNames') && !passes(ctx, schema.propertyNames, name, at, depth + 1)) {
        add('is not an allowed field name', at)
      }
      let covered = false
      if (own(props, name)) {
        covered = true
        sub(props[name], value[name], at)
      }
      for (const [re, s] of patterns) {
        if (re.test(name)) {
          covered = true
          sub(s, value[name], at)
        }
      }
      if (covered) continue
      if (schema.additionalProperties === false) add('is not allowed here', at)
      else if (isObj(schema.additionalProperties)) sub(schema.additionalProperties, value[name], at)
    }
  }
}

export function validateAgainst(schema: unknown, value: JsonValue): Validation {
  const problems: Problem[] = []
  const ctx: Ctx = { root: schema, steps: 0, unchecked: new Set(), active: new Set() }
  try {
    check(ctx, schema, value, 'value', 0, problems)
  } catch (error) {
    ctx.unchecked.add(`the rest of the schema (${String(error)})`)
  }
  return { ok: problems.length === 0, problems, unchecked: [...ctx.unchecked].sort() }
}
