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
  for (let i = endpoint.indexOf('.'); i !== -1; i = endpoint.indexOf('.', i + 1)) {
    const node = bundle.nodes[endpoint.slice(0, i)]
    if (!node) continue
    const ports = side === 'input' ? node.interface.inputs : node.interface.outputs
    const port = ports[endpoint.slice(i + 1)]
    if (port) return bundle.schemas[port.schema]
  }
  return undefined
}
