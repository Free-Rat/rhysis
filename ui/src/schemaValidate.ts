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
 * A branch (oneOf, anyOf, not, if, contains, propertyNames) has three
 * outcomes: it fails (a problem was found), passes (no problem and every rule
 * in it checked), or is unknown (no problem, but some rule not checked). An
 * unknown branch never turns into a definite problem: if it could change the
 * verdict, the result is left to `unchecked`.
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

const ROUNDED = 'comparisons with integers beyond 2^53, which the browser rounds'

/** An integer JSON.parse may have rounded: the engine keeps its exact digits. */
const roundedInteger = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && !Number.isSafeInteger(n)

const TOO_LARGE = 'equality checks (enum, const, uniqueItems) on a value too large to scan'
/** Values scanned for rounded integers before an equality check gives up. */
const MAX_SCAN = 1_000_000

/**
 * Does the value hold such an integer anywhere: 'yes', 'no', or 'too-large'
 * past MAX_SCAN values. Iterative, without spreading big arrays.
 */
function holdsRounded(value: unknown): 'yes' | 'no' | 'too-large' {
  const stack: unknown[] = [value]
  let seen = 0
  while (stack.length > 0) {
    const node = stack.pop()
    if (++seen > MAX_SCAN) return 'too-large'
    if (roundedInteger(node)) return 'yes'
    if (Array.isArray(node)) for (const child of node) stack.push(child)
    else if (isObj(node)) for (const key in node) if (own(node, key)) stack.push(node[key])
  }
  return 'no'
}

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
  /** `$ref` at an instance path currently being evaluated; a repeat is unchecked. */
  active: Set<string>
  /** How many subschemas with their own `$id` enclose the current one. */
  embedded: number
}

type Outcome = 'pass' | 'fail' | 'unknown'

/** Evaluate a branch in isolation (oneOf, anyOf, not, if, contains, propertyNames). */
function trial(ctx: Ctx, schema: unknown, value: unknown, path: string, depth: number): Outcome {
  const outer = ctx.unchecked
  const inner = new Set<string>()
  const problems: Problem[] = []
  ctx.unchecked = inner
  try {
    check(ctx, schema, value, path, depth, problems, 1)
  } finally {
    ctx.unchecked = outer
  }
  for (const rule of inner) outer.add(rule)
  if (problems.length > 0) return 'fail'
  return inner.size > 0 ? 'unknown' : 'pass'
}

/** Is `value` a multiple of `step`, in exact decimal arithmetic on the numbers as written? */
export function isMultipleOf(value: number, step: number): boolean {
  const a = decimal(value)
  const b = decimal(step)
  if (!a || !b || b.digits === 0n) return true
  const exponent = Math.min(a.exponent, b.exponent)
  const scaledA = a.digits * 10n ** BigInt(a.exponent - exponent)
  const scaledB = b.digits * 10n ** BigInt(b.exponent - exponent)
  return scaledA % scaledB === 0n
}

/** A finite number as digits × 10^exponent, from its shortest round-trip spelling. */
function decimal(n: number): { digits: bigint; exponent: number } | undefined {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n))
  if (!m) return undefined
  const fraction = m[3] ?? ''
  const digits = BigInt(`${m[1]}${m[2]}${fraction}`)
  return { digits: digits < 0n ? -digits : digits, exponent: Number(m[4] ?? 0) - fraction.length }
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
  // A subschema with its own `$id` is a separate resource: its `$ref`s
  // resolve against it, which this validator does not do.
  const embedded = schema !== ctx.root && typeof schema.$id === 'string'
  if (embedded) ctx.embedded++
  try {
    checkObject(ctx, schema, value, path, depth, out, limit)
  } finally {
    if (embedded) ctx.embedded--
  }
}

function checkObject(
  ctx: Ctx,
  schema: Obj,
  value: unknown,
  path: string,
  depth: number,
  out: Problem[],
  limit: number,
): void {
  const add = (message: string, at = path) => {
    if (out.length < limit) out.push({ path: at, message })
  }
  const sub = (s: unknown, v: unknown, p: string) => check(ctx, s, v, p, depth + 1, out, limit)
  const branch = (s: unknown, v: unknown = value, p: string = path) => trial(ctx, s, v, p, depth + 1)

  for (const key of UNSUPPORTED) if (own(schema, key)) ctx.unchecked.add(key)

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    const target = ctx.embedded > 0 ? undefined : resolveRef(ctx.root, ref)
    if (target === undefined) ctx.unchecked.add(`reference ${ref}`)
    else {
      const marker = `${ref}\u0000${path}`
      // A reference back to itself at the same place never decides anything.
      if (ctx.active.has(marker)) ctx.unchecked.add(`reference ${ref} that loops back to itself`)
      else {
        ctx.active.add(marker)
        sub(target, value, path)
        ctx.active.delete(marker)
      }
    }
  }

  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) sub(s, value, path)
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let unknown = false
    let matched = false
    for (const s of schema.anyOf) {
      const outcome = branch(s)
      if (outcome === 'pass') {
        matched = true
        break
      }
      if (outcome === 'unknown') unknown = true
    }
    if (!matched && !unknown) add('matches none of the options')
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matched = 0
    let unknown = 0
    for (const s of schema.oneOf) {
      const outcome = branch(s)
      if (outcome === 'pass' && ++matched > 1) break
      if (outcome === 'unknown') unknown++
    }
    if (matched > 1) add('matches more than one of the options, but must match exactly one')
    else if (matched === 0 && unknown === 0) add('matches none of the options')
  }
  if (own(schema, 'not') && branch(schema.not) === 'pass') add('matches a schema it must not match')
  if (own(schema, 'if')) {
    const outcome = branch(schema.if)
    // An unknown condition leaves both then and else unchecked.
    if (outcome === 'unknown') ctx.unchecked.add('if/then/else with a condition not fully checked')
    else {
      const chosen = outcome === 'pass' ? 'then' : 'else'
      if (own(schema, chosen)) sub(schema[chosen], value, path)
    }
  }

  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === 'string') : []
  let typeOk = true
  if (types.length > 0 && !types.some((t) => matchesType(t, value))) {
    typeOk = false
    add(`expected ${types.map(typeLabel).join(' or ')}, got ${typeName(value)}`)
  }

  // Equality with an integer beyond 2^53 cannot be decided after JSON.parse.
  // Returns the reason it cannot be decided, or null when it can.
  const undecidable = (...values: unknown[]): string | null => {
    let tooLarge = false
    for (const v of values) {
      const found = holdsRounded(v)
      if (found === 'yes') return ROUNDED
      if (found === 'too-large') tooLarge = true
    }
    return tooLarge ? TOO_LARGE : null
  }
  if (Array.isArray(schema.enum)) {
    const reason = undecidable(value, schema.enum)
    if (reason) ctx.unchecked.add(reason)
    else {
      const encoded = canonical(value)
      if (!schema.enum.some((option) => canonical(option) === encoded)) {
        add(`must be one of ${schema.enum.map((o) => JSON.stringify(o)).join(', ')}`)
      }
    }
  }
  if (own(schema, 'const')) {
    const reason = undecidable(value, schema.const)
    if (reason) ctx.unchecked.add(reason)
    else if (canonical(schema.const) !== canonical(value)) add(`must be ${JSON.stringify(schema.const)}`)
  }

  if (typeof value === 'number') {
    // Rounding keeps order, so a rounded value still compares correctly with
    // an exact bound; only a rounded bound, or multipleOf on a rounded value,
    // cannot be decided.
    const bound = (key: string): number | undefined => {
      const b = schema[key]
      if (!isNum(b)) return undefined
      if (roundedInteger(b)) {
        ctx.unchecked.add(ROUNDED)
        return undefined
      }
      return b
    }
    const min = bound('minimum')
    const max = bound('maximum')
    const exMin = bound('exclusiveMinimum')
    const exMax = bound('exclusiveMaximum')
    if (min !== undefined && value < min) add(`must be at least ${fmt(min)}`)
    if (max !== undefined && value > max) add(`must be at most ${fmt(max)}`)
    if (exMin !== undefined && value <= exMin) add(`must be greater than ${fmt(exMin)}`)
    if (exMax !== undefined && value >= exMax) add(`must be less than ${fmt(exMax)}`)
    const step = bound('multipleOf')
    if (step !== undefined && step > 0 && isNum(value)) {
      if (roundedInteger(value)) ctx.unchecked.add(ROUNDED)
      else if (!isMultipleOf(value, step)) add(`must be a multiple of ${step}`)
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
    const uniqueReason = schema.uniqueItems === true ? undecidable(value) : null
    if (uniqueReason) ctx.unchecked.add(uniqueReason)
    else if (schema.uniqueItems === true) {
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
      let unknown = 0
      for (let i = 0; i < value.length; i++) {
        const outcome = branch(schema.contains, value[i], `${path}[${i}]`)
        if (outcome === 'pass') count++
        else if (outcome === 'unknown') unknown++
      }
      const min = isNum(schema.minContains) ? schema.minContains : 1
      // Unknown items could go either way: a problem only when they cannot change it.
      if (count + unknown < min) add(min === 1 ? 'must contain a matching item' : `must contain at least ${plural(min, 'matching item')}`)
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
    // A pattern this browser cannot compile might cover any field.
    let unknownPattern = false
    if (isObj(schema.patternProperties)) {
      for (const [p, s] of Object.entries(schema.patternProperties)) {
        const re = compile(p)
        if (re) patterns.push([re, s])
        else {
          unknownPattern = true
          ctx.unchecked.add(`pattern ${p}`)
        }
      }
    }
    for (const name of keys) {
      if (out.length >= limit) break
      const at = keyPath(path, name)
      if (own(schema, 'propertyNames') && branch(schema.propertyNames, name, at) === 'fail') {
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
      if (unknownPattern && (schema.additionalProperties === false || isObj(schema.additionalProperties))) {
        ctx.unchecked.add('additionalProperties next to a pattern this browser cannot compile')
        continue
      }
      if (schema.additionalProperties === false) add('is not allowed here', at)
      else if (isObj(schema.additionalProperties)) sub(schema.additionalProperties, value[name], at)
    }
  }
}

export function validateAgainst(schema: unknown, value: JsonValue): Validation {
  const problems: Problem[] = []
  const ctx: Ctx = { root: schema, steps: 0, unchecked: new Set(), active: new Set(), embedded: 0 }
  try {
    check(ctx, schema, value, 'value', 0, problems)
  } catch (error) {
    ctx.unchecked.add(`the rest of the schema (${String(error)})`)
  }
  return { ok: problems.length === 0, problems, unchecked: [...ctx.unchecked].sort() }
}
