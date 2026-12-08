// Pure model: turns a JSON Schema (draft 2020-12 subset) into a plain tree
// that the UI can render without knowing anything about JSON Schema.

import { resolveRef } from './schemaRef'

export type SchemaKind =
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'null'
  | 'object'
  | 'array'
  | 'union'
  | 'enum'
  | 'const'
  | 'any'
  | 'unresolved'

export interface SchemaProperty {
  name: string
  required: boolean
  node: SchemaNode
}

export interface SchemaNode {
  kind: SchemaKind
  summary: string
  constraints: string[]
  title?: string
  description?: string
  id?: string
  refName?: string
  note?: string
  recursive?: boolean
  properties?: SchemaProperty[]
  additional?: 'allowed' | 'forbidden' | SchemaNode
  /** patternProperties: field names matching one of these are covered. */
  patterns?: string[]
  /** Some declared fields were left out of the outline (its size limit). */
  truncated?: boolean
  items?: SchemaNode
  options?: SchemaNode[]
  enum?: unknown[]
  const?: unknown
}

const MAX_DEPTH = 24
/** Outline nodes per schema; shared definitions reached from many places stay bounded. */
const MAX_NODES = 2000
let nodesLeft = MAX_NODES

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const fmt = (n: number) => n.toLocaleString('en-US')
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)

export function formatValue(v: unknown): string {
  try {
    return typeof v === 'string' ? JSON.stringify(v) : (JSON.stringify(v) ?? String(v))
  } catch {
    return String(v)
  }
}

function plural(n: number, one: string, many: string) {
  return `${fmt(n)} ${n === 1 ? one : many}`
}

function range(min?: number, max?: number, exMin?: number, exMax?: number): string | undefined {
  const lo = exMin !== undefined ? `greater than ${fmt(exMin)}` : undefined
  const hi = exMax !== undefined ? `less than ${fmt(exMax)}` : undefined
  if (min !== undefined && max !== undefined && !lo && !hi) return `between ${fmt(min)} and ${fmt(max)}`
  const parts: string[] = []
  if (min !== undefined) parts.push(`at least ${fmt(min)}`)
  if (lo) parts.push(lo)
  if (max !== undefined) parts.push(`at most ${fmt(max)}`)
  if (hi) parts.push(hi)
  return parts.length ? parts.join(' and ') : undefined
}

function lenPhrase(min?: number, max?: number, unit = 'characters'): string | undefined {
  if (min !== undefined && max !== undefined) {
    return min === max ? `exactly ${fmt(min)} ${unit}` : `${fmt(min)} to ${fmt(max)} ${unit}`
  }
  if (min !== undefined) return `at least ${plural(min, unit.replace(/s$/, ''), unit)}`
  if (max !== undefined) return `at most ${plural(max, unit.replace(/s$/, ''), unit)}`
  return undefined
}

const base = (kind: SchemaKind, summary: string, extra: Partial<SchemaNode> = {}): SchemaNode => ({
  kind,
  summary,
  constraints: [],
  ...extra,
})

const notShown = () => base('unresolved', 'not shown', { note: 'the schema is too large to outline in full' })

/** Outline a list of subschemas until the node budget runs out; then one row stands for the rest. */
function mapBudget<T, R>(list: T[], each: (item: T) => R, rest: (left: number) => R): R[] {
  const out: R[] = []
  for (let i = 0; i < list.length; i++) {
    if (nodesLeft <= 0) {
      out.push(rest(list.length - i))
      break
    }
    out.push(each(list[i]))
  }
  return out
}

const optionsOf = (list: unknown[], next: (s: unknown) => SchemaNode) => mapBudget(list, next, notShown)

export function describeSchema(schema: unknown): SchemaNode {
  nodesLeft = MAX_NODES
  try {
    return walk(schema, schema, 0, [], false)
  } catch (error) {
    return base('any', 'any value', { note: `could not parse schema: ${String(error)}` })
  }
}

/**
 * `embedded`: inside a subschema with its own `$id` (another schema
 * resource), whose references this outline does not resolve, like the
 * validator.
 */
function walk(schema: unknown, root: unknown, depth: number, refStack: string[], embedded: boolean): SchemaNode {
  // Every row counts, boolean schemas included.
  if (--nodesLeft < 0) return notShown()
  if (schema === true || schema === undefined) return base('any', 'any value')
  if (schema === false) return base('unresolved', 'nothing is allowed', { note: 'schema is false' })
  if (!isObj(schema)) return base('any', 'any value', { note: 'schema is not an object' })
  if (depth > MAX_DEPTH) {
    return base('unresolved', 'nested too deeply', { note: 'depth limit reached', recursive: true })
  }
  const inResource = embedded || (schema !== root && typeof schema.$id === 'string')
  const title = str(schema.title)
  const description = str(schema.description)
  const id = str(schema.$id)
  const meta: Partial<SchemaNode> = {}
  if (title) meta.title = title
  if (description) meta.description = description
  if (id) meta.id = id

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    const refName = ref === '#' ? 'root' : ref.split('/').pop()
    // Inside an embedded resource the same text names another schema: unresolved, not recursive.
    if (!inResource && refStack.includes(ref)) {
      return base('unresolved', `recursive reference to ${refName}`, {
        ...meta,
        refName,
        recursive: true,
        note: `${ref} refers back to itself`,
      })
    }
    const target = inResource ? undefined : resolveRef(root, ref)
    if (target === undefined) {
      return base('unresolved', `unresolved reference ${ref}`, {
        ...meta,
        refName,
        note: `cannot resolve ${ref}`,
      })
    }
    const inner = walk(target, root, depth + 1, [...refStack, ref], inResource)
    return { ...inner, ...meta, refName, description: description ?? inner.description, title: title ?? inner.title }
  }

  const next = (s: unknown) => walk(s, root, depth + 1, refStack, inResource)

  if ('const' in schema) {
    return base('const', `exactly ${formatValue(schema.const)}`, { ...meta, const: schema.const })
  }
  if (Array.isArray(schema.enum)) {
    const values = schema.enum
    return base('enum', `one of ${values.map(formatValue).join(', ')}`, { ...meta, enum: values })
  }

  const combos = (['oneOf', 'anyOf'] as const).find((k) => Array.isArray(schema[k]))
  if (combos) {
    const options = optionsOf(schema[combos] as unknown[], next)
    return base('union', `one of ${options.length} options`, {
      ...meta,
      options,
      note: combos === 'oneOf' ? 'exactly one option must match' : undefined,
    })
  }
  if (Array.isArray(schema.type)) {
    // Each option is this schema with one type; without the `$id`, so a copy
    // of the root is not taken for an embedded resource (`next` carries it).
    const options = optionsOf(schema.type.map((t) => ({ ...schema, $id: undefined, type: t })), next)
    return base('union', `one of ${options.length} types`, { ...meta, options })
  }

  let type = schema.type
  if (typeof type !== 'string') {
    if (isObj(schema.properties)) type = 'object'
    else if (schema.items !== undefined) type = 'array'
  }

  switch (type) {
    case 'string':
      return describeString(schema, meta)
    case 'integer':
    case 'number':
      return describeNumber(schema, meta, type)
    case 'boolean':
      return base('boolean', 'true or false', meta)
    case 'null':
      return base('null', 'null', meta)
    case 'object':
      return describeObject(schema, meta, next)
    case 'array':
      return describeArray(schema, meta, next)
    default:
      if (Array.isArray(schema.allOf)) {
        const parts = optionsOf(schema.allOf, next)
        if (parts.length === 1) return { ...parts[0], ...meta }
        return base('any', 'all of several schemas', { ...meta, options: parts })
      }
      return base('any', 'any value', {
        ...meta,
        note: typeof type === 'string' ? `unknown type "${type}"` : undefined,
      })
  }
}

function describeString(s: Obj, meta: Partial<SchemaNode>): SchemaNode {
  const constraints: string[] = []
  const len = lenPhrase(isNum(s.minLength) ? s.minLength : undefined, isNum(s.maxLength) ? s.maxLength : undefined)
  if (len) constraints.push(len)
  let summary = 'text'
  if (typeof s.pattern === 'string') summary = `text matching ${s.pattern}`
  if (typeof s.format === 'string') constraints.push(`format ${s.format}`)
  return base('string', summary, { ...meta, constraints })
}

function describeNumber(s: Obj, meta: Partial<SchemaNode>, type: 'integer' | 'number'): SchemaNode {
  const n = (k: string) => (isNum(s[k]) ? (s[k] as number) : undefined)
  const r = range(n('minimum'), n('maximum'), n('exclusiveMinimum'), n('exclusiveMaximum'))
  const constraints: string[] = []
  if (n('multipleOf') !== undefined) constraints.push(`multiple of ${fmt(n('multipleOf')!)}`)
  return base(type, `${type}${r ? ' ' + r : ''}`, { ...meta, constraints })
}

function describeArray(s: Obj, meta: Partial<SchemaNode>, next: (x: unknown) => SchemaNode): SchemaNode {
  const min = isNum(s.minItems) ? s.minItems : undefined
  const max = isNum(s.maxItems) ? s.maxItems : undefined
  const unique = s.uniqueItems === true
  let size = ''
  if (min !== undefined && max !== undefined) {
    size = min === max ? ` of exactly ${plural(min, 'item', 'items')}` : ` of ${fmt(min)} to ${plural(max, 'item', 'items')}`
  } else if (min !== undefined) size = ` of at least ${plural(min, 'item', 'items')}`
  else if (max !== undefined) size = ` of at most ${plural(max, 'item', 'items')}`
  const summary = `list${size}${unique ? ', unique' : ''}`
  const itemsSchema = Array.isArray(s.prefixItems) ? undefined : s.items
  const node = base('array', summary, { ...meta })
  if (itemsSchema !== undefined && itemsSchema !== false) node.items = next(itemsSchema)
  else if (Array.isArray(s.prefixItems)) {
    node.options = optionsOf(s.prefixItems, next)
    node.note = 'fixed positions'
  }
  return node
}

function describeObject(s: Obj, meta: Partial<SchemaNode>, next: (x: unknown) => SchemaNode): SchemaNode {
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string') : [])
  const props = isObj(s.properties) ? s.properties : {}
  const properties: SchemaProperty[] = mapBudget(
    Object.keys(props),
    (name) => ({ name, required: required.has(name), node: next(props[name]) }),
    (left) => ({ name: `… ${left} more`, required: false, node: notShown() }),
  )
  // Required names with no declared schema still matter; they count against the budget too.
  const undeclared = [...required].filter((name) => !Object.prototype.hasOwnProperty.call(props, name))
  properties.push(
    ...mapBudget(
      undeclared,
      (name) => {
        nodesLeft--
        return { name, required: true, node: base('any', 'any value') }
      },
      (left) => ({ name: `… ${left} more`, required: false, node: notShown() }),
    ),
  )
  const truncated = properties.some((p) => p.name.startsWith('… ') && p.node.summary === 'not shown')
  properties.sort((a, b) => Number(b.required) - Number(a.required)) // stable: keeps declared order
  const node = base('object', 'object', { ...meta, properties, ...(truncated ? { truncated } : {}) })
  if (isObj(s.patternProperties)) node.patterns = Object.keys(s.patternProperties)
  const ap = s.additionalProperties
  if (ap === false) node.additional = 'forbidden'
  else if (isObj(ap)) node.additional = next(ap)
  else node.additional = 'allowed'
  return node
}
