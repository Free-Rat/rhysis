import type { Bundle } from './types'

/**
 * The resolved JSON Schema of a `node.port` endpoint, or undefined when the
 * node, the port or the schema is unknown. Node ids may contain dots, so every
 * dot is tried as the split point.
 */
export function schemaForEndpoint(
  bundle: Bundle,
  endpoint: string,
  side: 'input' | 'output',
): unknown {
  const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)
  for (let i = endpoint.indexOf('.'); i !== -1; i = endpoint.indexOf('.', i + 1)) {
    const id = endpoint.slice(0, i)
    if (!own(bundle.nodes, id)) continue
    const node = bundle.nodes[id]
    const ports = side === 'input' ? node.interface.inputs : node.interface.outputs
    const name = endpoint.slice(i + 1)
    if (!own(ports, name)) continue
    const port = ports[name]
    return own(bundle.schemas, port.schema) ? bundle.schemas[port.schema] : undefined
  }
  return undefined
}
