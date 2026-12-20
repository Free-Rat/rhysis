/**
 * A JSON Schema as a human-readable outline, one level at a time: a row says
 * what one (sub)schema accepts, and its children are worked out only when
 * the row is opened. Local `$ref`s (`#`, `#/…`) are followed; a reference
 * back into its own chain is shown as recursive rather than followed. This
 * describes a schema; it does not check values against it.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
const fmt = (n: number) => Number.isInteger(n) ? n.toLocaleString('en-US') : String(n)
const plural = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`

/** Enum values listed on a row; the rest are counted. */
const MAX_VALUES = 20
/** `$ref` hops followed for one row. */
const MAX_HOPS = 32

export type SchemaRow = {
  name?: string
  optional?: boolean
  /** One word or two: `object`, `list`, `text`, `integer or null`, `one of`… */
  type: string
  /** Constraints and notes in words. */
  details: string[]
  title?: string
  description?: string
  /** The values an `enum` allows, as short JSON. */
  values?: string[]
  /** The subschema after `$ref`s, whose children `schemaChildren` lists. */
  schema: unknown
  /** `$ref`s followed to reach it, from the root. */
  refs: string[]
  expandable: boolean
}

/** A value as short JSON for a row, never the whole of a big one. */
export function shortJson(value: unknown, max = 60): string {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : '[…]'
  if (isObj(value)) return Object.keys(value).length === 0 ? '{}' : '{…}'
  if (typeof value === 'string' && value.length > max) return JSON.stringify(value.slice(0, max)).slice(0, -1) + '…"'
  return JSON.stringify(value) ?? String(value)
}

/** Resolves `#` and `#/json/pointer` in `root`; anything else (remote, anchors) is undefined. */
export function resolveRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined
  let pointer: string
  try {
    pointer = decodeURIComponent(ref.slice(1))
  } catch {
    return undefined
  }
  if (pointer === '') return root
  if (!pointer.startsWith('/')) return undefined
  let node: unknown = root
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(node) && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < node.length) node = node[Number(key)]
    else if (isObj(node) && own(node, key)) node = node[key]
    else return undefined
  }
  return node
}

function lengthPhrase(min: number | undefined, max: number | undefined, unit: string, units: string) {
  if (min !== undefined && max !== undefined) {
    return min === max ? `exactly ${plural(min, unit, units)}` : `${fmt(min)} to ${plural(max, unit, units)}`
  }
  if (min !== undefined) return `at least ${plural(min, unit, units)}`
  if (max !== undefined) return `at most ${plural(max, unit, units)}`
  return undefined
}

function typeOf(s: Obj): string {
  if (own(s, 'const')) return 'const'
  if (Array.isArray(s.enum)) return 'one of'
  const word = (t: unknown) => (t === 'string' ? 'text' : t === 'array' ? 'list' : String(t))
  if (typeof s.type === 'string') return word(s.type)
  if (Array.isArray(s.type) && s.type.length > 0 && s.type.every((t) => typeof t === 'string')) return s.type.map(word).join(' or ')
  if (Array.isArray(s.oneOf)) return 'one of'
  if (Array.isArray(s.anyOf)) return 'any of'
  if (Array.isArray(s.allOf)) return 'all of'
  if (isObj(s.properties)) return 'object'
  if (own(s, 'items') || Array.isArray(s.prefixItems)) return 'list'
  return 'any'
}

/** Constraints by keyword, whatever the type says. */
function detailsOf(s: Obj): string[] {
  const out: string[] = []
  const n = (k: string) => {
    const v = s[k]
    return isNum(v) ? v : undefined
  }
  if (own(s, 'const')) out.push(`exactly ${shortJson(s.const)}`)
  const chars = lengthPhrase(n('minLength'), n('maxLength'), 'character', 'characters')
  if (chars) out.push(chars)
  if (typeof s.pattern === 'string') out.push(`matching ${s.pattern}`)
  if (typeof s.format === 'string') out.push(`format ${s.format}`)
  const bounds: string[] = []
  if (n('minimum') !== undefined) bounds.push(`at least ${fmt(n('minimum')!)}`)
  if (n('exclusiveMinimum') !== undefined) bounds.push(`greater than ${fmt(n('exclusiveMinimum')!)}`)
  if (n('maximum') !== undefined) bounds.push(`at most ${fmt(n('maximum')!)}`)
  if (n('exclusiveMaximum') !== undefined) bounds.push(`less than ${fmt(n('exclusiveMaximum')!)}`)
  if (bounds.length > 0) out.push(bounds.join(' and '))
  if (n('multipleOf') !== undefined) out.push(`multiple of ${fmt(n('multipleOf')!)}`)
  const items = lengthPhrase(n('minItems'), n('maxItems'), 'item', 'items')
  if (items) out.push(items)
  if (s.items === false) out.push(Array.isArray(s.prefixItems) ? 'no further items' : 'no items')
  if (s.uniqueItems === true) out.push('unique items')
  const fields = lengthPhrase(n('minProperties'), n('maxProperties'), 'field', 'fields')
  if (fields) out.push(fields)
  if (s.additionalProperties === false) out.push('no other fields')
  if (Array.isArray(s.oneOf)) out.push('exactly one option must match')
  if (own(s, 'default')) out.push(`default ${shortJson(s.default)}`)
  if (s.deprecated === true) out.push('deprecated')
  return out
}

function hasChildren(s: Obj): boolean {
  return (
    (isObj(s.properties) && Object.keys(s.properties).length > 0) ||
    (Array.isArray(s.required) && s.required.length > 0) ||
    (isObj(s.patternProperties) && Object.keys(s.patternProperties).length > 0) ||
    isObj(s.additionalProperties) ||
    isObj(s.items) ||
    (Array.isArray(s.prefixItems) && s.prefixItems.length > 0) ||
    ['oneOf', 'anyOf', 'allOf'].some((k) => Array.isArray(s[k]) && (s[k] as unknown[]).length > 0)
  )
}

/** One row for `schema`, found under `root`, reached through `refs`. */
export function describeSchema(
  schema: unknown,
  root: unknown = schema,
  refs: string[] = [],
  name?: string,
  optional?: boolean,
): SchemaRow {
  const row = (fields: Omit<SchemaRow, 'name' | 'optional' | 'refs'> & { refs?: string[] }): SchemaRow => ({
    ...(name !== undefined ? { name } : {}),
    ...(optional ? { optional } : {}),
    refs,
    ...fields,
  })
  let node = schema
  let outer: Obj | undefined
  const chain = [...refs]
  for (let hop = 0; isObj(node) && typeof node.$ref === 'string'; hop++) {
    const holder: Obj = node
    outer ??= holder
    const ref = holder.$ref as string
    if (hop >= MAX_HOPS) return row({ type: 'unresolved', details: ['reference limit reached'], schema: node, expandable: false })
    if (chain.includes(ref)) {
      return row({ type: 'recursive', details: [`refers back to ${ref}`], schema: node, expandable: false })
    }
    const target = resolveRef(root, ref)
    if (target === undefined) {
      return row({ type: 'unresolved', details: [`cannot resolve ${ref}`], schema: node, expandable: false })
    }
    chain.push(ref)
    node = target
  }
  // A title or description beside a `$ref` says more about this place than the target's own.
  const target: Obj = isObj(node) ? node : {}
  const title = text(outer?.title) ?? text(target.title)
  const description = text(outer?.description) ?? text(target.description)
  const extra = { ...(title ? { title } : {}), ...(description ? { description } : {}), refs: chain }
  if (node === true || node === undefined) return row({ type: 'any', details: [], schema: node, expandable: false, ...extra })
  if (node === false) return row({ type: 'nothing', details: ['no value is allowed'], schema: node, expandable: false, ...extra })
  if (!isObj(node)) return row({ type: 'any', details: ['not a schema object'], schema: node, expandable: false, ...extra })
  const values = Array.isArray(node.enum)
    ? [
        ...node.enum.slice(0, MAX_VALUES).map((v) => shortJson(v)),
        ...(node.enum.length > MAX_VALUES ? [`… ${fmt(node.enum.length - MAX_VALUES)} more`] : []),
      ]
    : undefined
  return row({
    type: typeOf(node),
    details: detailsOf(node),
    ...(values ? { values } : {}),
    schema: node,
    expandable: hasChildren(node),
    ...extra,
  })
}

/** The rows under an opened row: fields (required first), items, options, other fields. */
export function schemaChildren(parent: SchemaRow, root: unknown, limit: number) {
  const s = parent.schema
  const rows: SchemaRow[] = []
  let total = 0
  if (!isObj(s)) return { rows, total }
  const add = (child: unknown, name: string, optional?: boolean) => {
    if (total < limit) rows.push(describeSchema(child, root, parent.refs, name, optional))
    total++
  }
  const props = isObj(s.properties) ? s.properties : {}
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string') : [])
  const names = Object.keys(props)
  for (const name of names) if (required.has(name)) add(props[name], name)
  for (const name of required) if (!own(props, name)) add(true, name)
  for (const name of names) if (!required.has(name)) add(props[name], name, true)
  if (isObj(s.patternProperties)) {
    for (const [pattern, child] of Object.entries(s.patternProperties)) add(child, `fields matching ${pattern}`)
  }
  if (isObj(s.additionalProperties)) add(s.additionalProperties, 'other fields')
  if (Array.isArray(s.prefixItems)) s.prefixItems.forEach((child, i) => add(child, `item ${i + 1}`))
  if (isObj(s.items)) add(s.items, Array.isArray(s.prefixItems) ? 'further items' : 'each item')
  for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
    const list = s[key]
    if (!Array.isArray(list)) continue
    const label = key === 'allOf' ? 'part' : 'option'
    list.forEach((child, i) => add(child, `${label} ${i + 1}`))
  }
  return { rows, total }
}
