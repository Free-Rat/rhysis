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

/** Keywords whose value is a schema, or an array of schemas. */
const SCHEMA_KEYS = [
  'items', 'prefixItems', 'additionalItems', 'contains', 'additionalProperties', 'propertyNames',
  'unevaluatedItems', 'unevaluatedProperties', 'not', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf',
  'contentSchema',
]
/** Keywords whose value maps names to schemas. */
const SCHEMA_MAPS = ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']

/** Searches only where a schema can be, so an anchor inside annotation data is not one. */
function findAnchor(root: unknown, name: string): unknown {
  const stack: unknown[] = [root]
  for (let seen = 0; stack.length > 0 && seen < MAX_ANCHOR_SEARCH; seen++) {
    const node = stack.pop()
    if (!isObj(node)) continue
    // Another resource's anchors are not this one's.
    if (node !== root && typeof node.$id === 'string') continue
    if (node.$anchor === name) return node
    for (const key of SCHEMA_KEYS) {
      if (!own(node, key)) continue
      const child = node[key]
      if (Array.isArray(child)) for (const item of child) stack.push(item)
      else if (isObj(child)) stack.push(child)
    }
    for (const key of SCHEMA_MAPS) {
      const map = own(node, key) ? node[key] : undefined
      if (isObj(map)) for (const k in map) if (own(map, k) && isObj(map[k])) stack.push(map[k])
    }
  }
  return undefined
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
  if (!fragment.startsWith('/')) return findAnchor(root, fragment)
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
