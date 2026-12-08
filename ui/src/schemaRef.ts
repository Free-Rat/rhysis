/**
 * Local `$ref` resolution shared by the schema outline and the validator:
 * `#`, any JSON Pointer inside the document (`#/$defs/a/properties/b`, with
 * `~0`, `~1` and percent-encoding decoded) and plain-name anchors (`#name`,
 * matched against `$anchor`). Remote references resolve to undefined.
 *
 * A subschema with its own `$id` is a separate schema resource, whose
 * references and anchors resolve against it. This resolver works on the
 * root resource only: a pointer into an embedded resource, and an anchor
 * found only inside one, resolve to undefined (reported as unchecked).
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)

const MAX_ANCHOR_SEARCH = 10_000

/** JSON Schema 2020-12 keywords whose value is one schema. */
const SCHEMA_ONE = [
  'items', 'contains', 'additionalProperties', 'propertyNames', 'unevaluatedItems',
  'unevaluatedProperties', 'not', 'if', 'then', 'else', 'contentSchema',
]
/** ... a list of schemas. */
const SCHEMA_LIST = ['prefixItems', 'allOf', 'anyOf', 'oneOf']
/** ... names mapped to schemas. */
const SCHEMA_MAP = ['$defs', 'properties', 'patternProperties', 'dependentSchemas']

/** Every plain-name anchor of the root resource, found once per root. */
const anchorIndex = new WeakMap<object, Map<string, unknown>>()

/**
 * Collects the anchors of the root resource, looking only where a schema can
 * be, so an anchor inside annotation data is not one. Bounded: past
 * MAX_ANCHOR_SEARCH schemas the rest is not searched. The first anchor found
 * for a name wins.
 */
function anchorsOf(root: Obj): Map<string, unknown> {
  const cached = anchorIndex.get(root)
  if (cached) return cached
  const anchors = new Map<string, unknown>()
  const stack: unknown[] = [root]
  let budget = MAX_ANCHOR_SEARCH
  const push = (child: unknown) => {
    if (isObj(child) && budget-- > 0) stack.push(child)
  }
  while (stack.length > 0) {
    const node = stack.pop() as Obj
    // Another resource's anchors are not this one's.
    if (node !== root && typeof node.$id === 'string') continue
    if (typeof node.$anchor === 'string' && !anchors.has(node.$anchor)) anchors.set(node.$anchor, node)
    for (const key of SCHEMA_ONE) if (own(node, key)) push(node[key])
    for (const key of SCHEMA_LIST) {
      const list = own(node, key) ? node[key] : undefined
      if (Array.isArray(list)) for (const item of list) push(item)
    }
    for (const key of SCHEMA_MAP) {
      const map = own(node, key) ? node[key] : undefined
      if (isObj(map)) for (const name in map) if (own(map, name)) push(map[name])
    }
  }
  anchorIndex.set(root, anchors)
  return anchors
}

export function resolveRef(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#')) return undefined
  let fragment: string
  try {
    fragment = decodeURIComponent(ref.slice(1))
  } catch {
    return undefined
  }
  if (fragment === '') return root
  if (!fragment.startsWith('/')) return isObj(root) ? anchorsOf(root).get(fragment) : undefined
  let node: unknown = root
  for (const raw of fragment.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(node)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= node.length) return undefined
      node = node[Number(key)]
    } else if (isObj(node) && own(node, key)) {
      node = node[key]
    } else {
      return undefined
    }
    if (isObj(node) && typeof node.$id === 'string') return undefined
  }
  return node
}
