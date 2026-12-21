/**
 * Writes the demo bundles under public/examples/ from one source of truth.
 * Run from the repository root with `nix run path:.#ui-examples`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples')
mkdirSync(outDir, { recursive: true })

const integerSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:rhysis:integer:v1',
  type: 'integer',
  minimum: -1000000,
  maximum: 1000000,
}

const textSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:rhysis:text:v1',
  type: 'string',
}

const numberRecordSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'urn:rhysis:number-record:v1',
  type: 'object',
  required: ['value', 'metadata', 'history'],
  additionalProperties: false,
  properties: {
    value: { type: 'integer', minimum: -1000000, maximum: 1000000 },
    metadata: { $ref: '#/$defs/metadata' },
    history: {
      type: 'array',
      minItems: 1,
      maxItems: 128,
      items: { $ref: '#/$defs/step' },
    },
  },
  $defs: {
    metadata: {
      type: 'object',
      required: ['label', 'tags'],
      additionalProperties: false,
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 64 },
        tags: {
          type: 'array',
          uniqueItems: true,
          items: { type: 'string', minLength: 1 },
        },
      },
    },
    step: {
      type: 'object',
      required: ['operation', 'inputs'],
      additionalProperties: false,
      properties: {
        operation: { enum: ['seed', 'random', 'square', 'double', 'gather'] },
        inputs: { type: 'array', minItems: 1, items: { type: 'integer' } },
      },
    },
  },
}

const schemas = {
  'schemas/integer.schema.json': integerSchema,
  'schemas/text.schema.json': textSchema,
  'schemas/number-record.schema.json': numberRecordSchema,
}

const numberRecord = 'schemas/number-record.schema.json'
const integer = 'schemas/integer.schema.json'
const text = 'schemas/text.schema.json'

const iface = (spec) => ({ protocol: 1, execution: 'one-shot', ...spec })

const nodes = {
  generator: {
    package: 'generator',
    hash: '0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d',
    interface: iface({
      label: 'Generator',
      description:
        'Produces a number record from a given integer, a given record, or a random integer when neither is supplied.',
      category: 'source',
      inputs: {
        value: {
          schema: integer,
          required: false,
          description: 'An integer to seed the record with; exclusive with record.',
        },
        record: {
          schema: numberRecord,
          required: false,
          description: 'A complete record to pass through unchanged; exclusive with value.',
        },
      },
      outputs: {
        value: { schema: numberRecord, description: 'The generated or supplied record.' },
      },
    }),
  },
  square: {
    package: 'square',
    hash: '1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e',
    interface: iface({
      label: 'Square',
      description: "Squares a number record's value and records the step in its history.",
      category: 'arithmetic',
      inputs: { value: { schema: numberRecord, description: 'The record to square.' } },
      outputs: {
        value: { schema: numberRecord, description: "The record with its value squared." },
      },
    }),
  },
  double: {
    package: 'double',
    hash: '2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f',
    interface: iface({
      label: 'Double',
      description:
        "Multiplies a number record's value by two and records the step in its history.",
      category: 'arithmetic',
      inputs: { value: { schema: numberRecord, description: 'The record to double.' } },
      outputs: {
        value: { schema: numberRecord, description: "The record with its value doubled." },
      },
    }),
  },
  gather: {
    package: 'gather',
    hash: '3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60',
    interface: iface({
      label: 'Gather',
      description:
        'Joins two number records with the same metadata into one whose value is their sum and whose history combines both.',
      category: 'arithmetic',
      inputs: {
        square: {
          schema: numberRecord,
          description: 'The first addend, typically the squared branch.',
        },
        double: {
          schema: numberRecord,
          description: 'The second addend, typically the doubled branch.',
        },
      },
      outputs: {
        value: { schema: numberRecord, description: 'The record holding the sum of both inputs.' },
      },
    }),
  },
  condition: {
    package: 'condition',
    hash: '4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071',
    interface: iface({
      label: 'Condition',
      description: 'Routes a number record to the odd or even output by the parity of its value.',
      category: 'control',
      inputs: { value: { schema: numberRecord, description: 'The record to route.' } },
      outputs: {
        odd: {
          schema: numberRecord,
          description: 'The unchanged record, when its value is odd.',
        },
        even: {
          schema: numberRecord,
          description: 'The unchanged record, when its value is even (including zero).',
        },
      },
    }),
  },
  figlet: {
    package: 'figlet-node',
    hash: '5f60718293a4b5c6d7e8f90a1b2c3d4e5f607182',
    interface: iface({
      label: 'Figlet',
      description: "Renders a number record's value as large figlet ASCII-art lettering.",
      category: 'render',
      inputs: { value: { schema: numberRecord, description: 'The record whose value is rendered.' } },
      outputs: { text: { schema: text, description: 'The figlet lettering as plain text.' } },
    }),
  },
  cowsay: {
    package: 'cowsay-node',
    hash: '60718293a4b5c6d7e8f90a1b2c3d4e5f60718293',
    interface: iface({
      label: 'Cowsay',
      description: "Renders a number record's value as a cowsay speech bubble.",
      category: 'render',
      inputs: { value: { schema: numberRecord, description: 'The record whose value is rendered.' } },
      outputs: { text: { schema: text, description: 'The cowsay drawing as plain text.' } },
    }),
  },
}

const graph = {
  version: 1,
  nodes: {
    generator: { package: 'generator' },
    square: { package: 'square' },
    double: { package: 'double' },
    gather: { package: 'gather' },
    condition: { package: 'condition' },
    figlet: { package: 'figlet-node' },
    cowsay: { package: 'cowsay-node' },
  },
  edges: [
    { from: ['generator', 'value'], to: ['square', 'value'] },
    { from: ['generator', 'value'], to: ['double', 'value'] },
    { from: ['square', 'value'], to: ['gather', 'square'] },
    { from: ['double', 'value'], to: ['gather', 'double'] },
    { from: ['gather', 'value'], to: ['condition', 'value'] },
    { from: ['condition', 'odd'], to: ['figlet', 'value'] },
    { from: ['condition', 'even'], to: ['cowsay', 'value'] },
  ],
}

const graphHash = '8f4e2a91c6b3d05e7a1f9c2b8d4e6a0f3c5b7d9e1'
const run = 'demo-run-0001'
const t0 = 1780000000000

const meta = { label: 'demo', tags: ['number'] }
const rec17 = { value: 17, metadata: meta, history: [{ operation: 'seed', inputs: [17] }] }
const rec289 = {
  value: 289,
  metadata: meta,
  history: [...rec17.history, { operation: 'square', inputs: [17] }],
}
const rec34 = {
  value: 34,
  metadata: meta,
  history: [...rec17.history, { operation: 'double', inputs: [17] }],
}
const rec323 = {
  value: 323,
  metadata: meta,
  history: [
    ...rec289.history,
    ...rec34.history,
    { operation: 'gather', inputs: [289, 34] },
  ],
}

const figletArt = [
  '  ____  ____   ___ ',
  ' / ___||___ \\ / _ \\',
  '| |  _   __) | | | |',
  '| |_| | / __/| |_| |',
  ' \\____||_____| \\___/',
].join('\n')

const event = (at, fields) => ({ run, timestamp: t0 + at, ...fields })

const events = [
  event(0, { type: 'run.started', protocol: 1, graph: graphHash, inputs: { 'generator.value': 17 } }),
  event(10, { type: 'node.started', node: 'generator' }),
  event(50, { type: 'node.finished', node: 'generator', status: 'ok', exit_code: 0 }),
  event(60, {
    type: 'edge.transferred',
    edge: 'square.value',
    from: 'generator.value',
    to: 'square.value',
    data: rec17,
  }),
  event(60, {
    type: 'edge.transferred',
    edge: 'double.value',
    from: 'generator.value',
    to: 'double.value',
    data: rec17,
  }),
  event(70, { type: 'node.started', node: 'square' }),
  event(70, { type: 'node.started', node: 'double' }),
  event(90, { type: 'node.finished', node: 'double', status: 'ok', exit_code: 0 }),
  event(100, { type: 'node.finished', node: 'square', status: 'ok', exit_code: 0 }),
  event(110, {
    type: 'edge.transferred',
    edge: 'gather.square',
    from: 'square.value',
    to: 'gather.square',
    data: rec289,
  }),
  event(110, {
    type: 'edge.transferred',
    edge: 'gather.double',
    from: 'double.value',
    to: 'gather.double',
    data: rec34,
  }),
  event(120, { type: 'node.started', node: 'gather' }),
  event(140, { type: 'node.finished', node: 'gather', status: 'ok', exit_code: 0 }),
  event(150, {
    type: 'edge.transferred',
    edge: 'condition.value',
    from: 'gather.value',
    to: 'condition.value',
    data: rec323,
  }),
  event(160, { type: 'node.started', node: 'condition' }),
  event(180, { type: 'node.finished', node: 'condition', status: 'ok', exit_code: 0 }),
  event(190, {
    type: 'edge.transferred',
    edge: 'figlet.value',
    from: 'condition.odd',
    to: 'figlet.value',
    data: rec323,
  }),
  event(200, { type: 'node.started', node: 'figlet' }),
  event(210, { type: 'node.log', node: 'figlet', line: 'font: standard' }),
  event(260, { type: 'node.finished', node: 'figlet', status: 'ok', exit_code: 0 }),
  event(270, {
    type: 'node.skipped',
    node: 'cowsay',
    reason: 'no message arrived on any input; the branch was not selected',
  }),
  event(280, {
    type: 'run.finished',
    status: 'ok',
    outputs: [{ port: 'figlet.text', data: figletArt }],
  }),
]

const layout = {
  generator: { x: 0, y: 140 },
  square: { x: 280, y: 0 },
  double: { x: 280, y: 280 },
  gather: { x: 560, y: 140 },
  condition: { x: 840, y: 140 },
  figlet: { x: 1120, y: 0 },
  cowsay: { x: 1120, y: 280 },
}

const bundle = { version: 1, graph, hash: graphHash, nodes, schemas }

writeFileSync(join(outDir, 'parallel.bundle.json'), `${JSON.stringify(bundle, null, 2)}\n`)
writeFileSync(
  join(outDir, 'parallel-run.bundle.json'),
  `${JSON.stringify({ ...bundle, events, layout }, null, 2)}\n`,
)
writeFileSync(join(outDir, 'parallel.layout.json'), `${JSON.stringify(layout, null, 2)}\n`)

// ------------------------------------------------------------------ VM demo
// A graph whose nodes declare VM specs (ADR 0010): one per case the viewer
// marks. Store paths are well-formed placeholders, not real builds.

const store = (hash, name) => `/nix/store/${hash}-${name}`
const vmSpec = (spec) => ({
  version: 1,
  kind: 'worker',
  packages: [],
  vcpu: 1,
  memMiB: 512,
  diskMiB: 0,
  deadlineS: 600,
  network: 'none',
  roles: [],
  workspace: false,
  ...spec,
})

const vmNodes = {
  checkout: {
    package: 'git-checkout',
    hash: '718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4',
    interface: iface({
      label: 'Checkout',
      description: 'Clones the repository at the given branch into the run workspace.',
      category: 'source',
      inputs: { branch: { schema: text, description: 'The branch to check out.' } },
      outputs: { revision: { schema: text, description: 'The checked-out commit.' } },
    }),
  },
  agent: {
    package: 'agent',
    hash: '8293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5',
    interface: iface({
      label: 'Agent',
      description: 'Works on the checked-out revision from a prompt and proposes a patch.',
      category: 'agent',
      inputs: {
        revision: { schema: text, description: 'The commit to work on.' },
        prompt: { schema: text, description: 'What to do.' },
      },
      outputs: { patch: { schema: text, description: 'The proposed patch.' } },
    }),
  },
  check: {
    package: 'check',
    hash: '93a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6',
    interface: iface({
      label: 'Check',
      description: 'Applies the patch offline and runs the checks.',
      category: 'check',
      inputs: { patch: { schema: text, description: 'The patch to check.' } },
      outputs: { verdict: { schema: text, description: 'pass or fail, with the log.' } },
    }),
  },
  report: {
    package: 'report',
    hash: 'a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7',
    interface: iface({
      label: 'Report',
      description: 'Formats the verdict as text. Runs in the graph VM, not a VM of its own.',
      category: 'render',
      inputs: { verdict: { schema: text, description: 'The verdict to report.' } },
      outputs: { text: { schema: text, description: 'The report.' } },
    }),
  },
}

const vmGraph = {
  version: 1,
  vm: vmSpec({
    entrypoint: {
      path: store('0f1gx2hm3iw4jn5kp6lq7mr8ns9pa0qb', 'rhysis/bin/rhysis'),
      // ADR 0012: the graph VM's entrypoint runs the engine itself.
      args: ['run', 'graph.json', '--catalog', 'catalog.json'],
    },
    vcpu: 2,
    memMiB: 1024,
    diskMiB: 1024,
    deadlineS: 3600,
    roles: ['orchestrator'],
    workspace: true,
  }),
  nodes: {
    checkout: {
      package: 'git-checkout',
      vm: vmSpec({
        entrypoint: {
          path: store('1a2b3c4d5f6g7h8i9j0k1l2m3n4p5q6r', 'git-checkout/bin/git-checkout'),
          args: [],
        },
        packages: [store('2b3c4d5f6g7h8i9j0k1l2m3n4p5q6r7s', 'git-2.51.0')],
        diskMiB: 2048,
        network: 'forgejo',
        workspace: true,
      }),
    },
    agent: {
      package: 'agent',
      vm: vmSpec({
        entrypoint: {
          path: store('3c4d5f6g7h8i9j0k1l2m3n4p5q6r7s8v', 'agent/bin/agent'),
          args: ['--max-turns', '40'],
        },
        packages: [
          store('4d5f6g7h8i9j0k1l2m3n4p5q6r7s8v9w', 'git-2.51.0'),
          store('5f6g7h8i9j0k1l2m3n4p5q6r7s8v9w0x', 'nix-2.31.0'),
        ],
        vcpu: 2,
        memMiB: 2048,
        diskMiB: 4096,
        deadlineS: 1800,
        roles: ['majtek'],
        workspace: true,
      }),
    },
    check: {
      package: 'check',
      vm: vmSpec({
        entrypoint: {
          path: store('6g7h8i9j0k1l2m3n4p5q6r7s8v9w0x1y', 'check/bin/check'),
          args: [],
        },
        vcpu: 2,
        memMiB: 1536,
        workspace: true,
      }),
    },
    report: { package: 'report' },
  },
  edges: [
    { from: ['checkout', 'revision'], to: ['agent', 'revision'] },
    { from: ['agent', 'patch'], to: ['check', 'patch'] },
    { from: ['check', 'verdict'], to: ['report', 'verdict'] },
  ],
}

const vmBundle = {
  version: 1,
  graph: vmGraph,
  hash: '2d7c41f09b8e63a5d1c0f4e7b29a68c3d5e1f7a90',
  nodes: vmNodes,
  schemas: { [text]: textSchema },
}

writeFileSync(join(outDir, 'vm.bundle.json'), `${JSON.stringify(vmBundle, null, 2)}\n`)

console.log(`wrote examples to ${outDir}`)
