import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { schemaForEndpoint } from './portSchema'
import { parseBundle } from './types'

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples', 'parallel-run.bundle.json')
const bundle = parseBundle(JSON.parse(readFileSync(file, 'utf8')))

describe('schemaForEndpoint', () => {
  it('resolves input and output ports through the bundle', () => {
    const [nodeId, node] = Object.entries(bundle.nodes)[0]
    const input = Object.entries(node.interface.inputs)[0]
    if (input) {
      expect(schemaForEndpoint(bundle, `${nodeId}.${input[0]}`, 'input')).toBe(bundle.schemas[input[1].schema])
    }
    const output = Object.entries(node.interface.outputs)[0]
    expect(schemaForEndpoint(bundle, `${nodeId}.${output[0]}`, 'output')).toBe(bundle.schemas[output[1].schema])
  })
  it('returns undefined for unknown endpoints', () => {
    expect(schemaForEndpoint(bundle, 'nope.x', 'input')).toBeUndefined()
    expect(schemaForEndpoint(bundle, 'nodot', 'output')).toBeUndefined()
    expect(schemaForEndpoint(bundle, 'constructor.value', 'input')).toBeUndefined()
    const [nodeId] = Object.keys(bundle.nodes)
    expect(schemaForEndpoint(bundle, `${nodeId}.toString`, 'output')).toBeUndefined()
  })
})
