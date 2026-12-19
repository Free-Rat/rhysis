import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildFlowElements, nodeAriaLabel, nodeListRows } from './flow'
import { layoutGraph, nodeSize } from './layout'
import { replay } from './reducer'
import {
  type Bundle,
  type VmDeclaration,
  type VmSpec,
  isInvalidVm,
  parseBundle,
  parseJsonBytes,
} from './types'
import { parseVmSpec } from './vm-validation'
import {
  formatDisk,
  formatMiB,
  formatSeconds,
  isPrivileged,
  previewJson,
  privilegeReasons,
  vmFacts,
  vmFooterHeight,
  vmGrants,
  vmSize,
} from './vm'

const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples')
const readExample = (name: string) => JSON.parse(readFileSync(join(examplesDir, name), 'utf8'))
const vmBundle = parseBundle(readExample('vm.bundle.json'))
const plainBundle = parseBundle(readExample('parallel.bundle.json'))

const flowNodes = (bundle: Bundle) =>
  new Map(
    buildFlowElements(bundle, replay(bundle.graph, []), {}, null).nodes.map((node) => [
      node.id,
      node.data,
    ]),
  )

/** The valid spec, or a failed test. */
function valid(vm: VmDeclaration | undefined): VmSpec {
  if (vm === undefined || isInvalidVm(vm)) {
    throw new Error(`expected a valid spec, got ${JSON.stringify(vm)}`)
  }
  return vm
}

const rawSpec = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  kind: 'worker',
  entrypoint: { path: '/nix/store/00000000000000000000000000000000-x/bin/x', args: [] },
  packages: [],
  vcpu: 1,
  memMiB: 512,
  diskMiB: 0,
  deadlineS: 600,
  network: 'none',
  roles: [],
  workspace: false,
  ...overrides,
})
const spec = (overrides: Record<string, unknown> = {}) => valid(parseVmSpec(rawSpec(overrides)))

describe('a node with no vm', () => {
  it('parses without a vm field anywhere', () => {
    expect(plainBundle.graph.vm).toBeUndefined()
    for (const node of Object.values(plainBundle.graph.nodes)) expect('vm' in node).toBe(false)
    for (const node of Object.values(plainBundle.nodes)) expect('vm' in node).toBe(false)
    expect(vmBundle.nodes.report.vm).toBeUndefined()
    expect(parseVmSpec(null)).toBeUndefined()
  })

  it('keeps the card heights it had before VM specs existed', () => {
    const heights = Object.fromEntries(
      [...flowNodes(plainBundle)].map(([id, data]) => [id, data.height]),
    )
    expect(heights).toEqual({
      generator: 132,
      square: 110,
      double: 110,
      gather: 132,
      condition: 132,
      figlet: 110,
      cowsay: 110,
    })
    expect(flowNodes(vmBundle).get('report')?.height).toBe(110)
  })

  it('is neither a VM nor privileged', () => {
    for (const data of flowNodes(plainBundle).values()) {
      expect(data.vm).toBeUndefined()
      expect(data.privileged).toBe(false)
    }
    expect(vmFooterHeight(undefined)).toBe(0)
    const rows = nodeListRows(plainBundle, replay(plainBundle.graph, []))
    expect(rows.some((row) => row.vm || row.privileged)).toBe(false)
  })
})

describe('a plain worker', () => {
  const check = valid(vmBundle.nodes.check.vm)

  it('takes its spec from the graph document', () => {
    expect(check).toEqual(vmBundle.graph.nodes.check.vm)
    expect(vmSize(check)).toBe('2 vCPU · 1536 MiB')
  })

  it('is a VM with one row, not privileged', () => {
    const data = flowNodes(vmBundle).get('check')
    expect(data?.vm).toEqual(check)
    expect(data?.privileged).toBe(false)
    expect(privilegeReasons(check)).toEqual([])
    // 110 for one port row, plus the VM row: 1 border + 2 + 2 padding + 22.
    expect(data?.height).toBe(137)
  })

  it('shows diskMiB 0 as the read-only store, and every field in ADR order', () => {
    expect(formatDisk(0)).toBe('read-only store')
    const facts = vmFacts(check)
    expect(facts.map((fact) => fact.field)).toEqual([
      'version',
      'kind',
      'entrypoint.path',
      'entrypoint.args',
      'packages',
      'vcpu',
      'memMiB',
      'diskMiB',
      'deadlineS',
      'network',
      'roles',
      'workspace',
    ])
    const byField = Object.fromEntries(facts.map((fact) => [fact.field, fact]))
    expect(byField.diskMiB).toMatchObject({ label: 'Disk', value: 'read-only store' })
    expect(byField.memMiB).toMatchObject({ label: 'Memory', value: '1536 MiB' })
    expect(byField.deadlineS).toMatchObject({ label: 'Deadline', value: '10 min' })
    expect(byField['entrypoint.path'].value).toMatch(
      /^\/nix\/store\/[0-9a-z]{32}-check\/bin\/check$/,
    )
    expect(byField.packages.list).toEqual([])
    expect(byField.workspace.value).toBe('yes')
  })

  it('accepts a service as well as a worker', () => {
    expect(spec({ kind: 'service' }).kind).toBe('service')
  })
})

describe('a privileged node (role)', () => {
  const agent = valid(vmBundle.nodes.agent.vm)

  it('is privileged by its role with no network', () => {
    expect(agent.network).toBe('none')
    expect(isPrivileged(agent)).toBe(true)
    expect(privilegeReasons(agent)).toEqual(['role majtek'])
    expect(vmGrants(agent)).toEqual({ role: 'majtek', moreRoles: 0, network: 'none' })
    expect(vmSize(agent)).toBe('2 vCPU · 2 GiB')
  })

  it('marks the card and the node list row, with two VM rows', () => {
    const data = flowNodes(vmBundle).get('agent')
    expect(data?.privileged).toBe(true)
    // 132 for two port rows, plus two VM rows: 1 + 2 + 2 + 2 × 22.
    expect(data?.height).toBe(181)
    const row = nodeListRows(vmBundle, replay(vmBundle.graph, [])).find(
      (candidate) => candidate.nodeId === 'agent',
    )
    expect(row).toMatchObject({ vm: true, privileged: true })
  })

  it('lists packages as given and args JSON-quoted', () => {
    const byField = Object.fromEntries(vmFacts(agent).map((fact) => [fact.field, fact]))
    expect(byField.packages.list).toEqual([
      '/nix/store/4d5f6g7h8i9j0k1l2m3n4p5q6r7s8v9w-git-2.51.0',
      '/nix/store/5f6g7h8i9j0k1l2m3n4p5q6r7s8v9w0x-nix-2.31.0',
    ])
    expect(byField['entrypoint.args'].list).toEqual(['"--max-turns"', '"40"'])
    expect(byField.diskMiB.value).toBe('4 GiB writable store layer')
    expect(byField.roles.list).toEqual(['majtek'])
  })

  it('keeps empty args and whitespace visible', () => {
    const args = vmFacts(
      spec({ entrypoint: { path: '/nix/store/00000000000000000000000000000000-x/bin/x', args: ['', 'a  b', '\t'] } }),
    ).find((fact) => fact.field === 'entrypoint.args')?.list
    expect(args).toEqual(['""', '"a  b"', '"\\t"'])
  })

  it('names several roles and abbreviates them on the card', () => {
    const many = spec({ roles: ['majtek', 'deploy', 'audit'], network: 'forgejo' })
    expect(privilegeReasons(many)).toEqual(['roles majtek, deploy, audit', 'network forgejo'])
    expect(vmGrants(many)).toEqual({ role: 'majtek', moreRoles: 2, network: 'forgejo' })
    expect(vmGrants(spec({ network: 'forgejo' }))).toMatchObject({ role: null, moreRoles: 0 })
    // A role literally named none is still a role, distinct from no roles.
    expect(vmGrants(spec({ roles: ['none'] }))).toMatchObject({ role: 'none', moreRoles: 0 })
  })
})

describe('a privileged node (network only)', () => {
  const checkout = valid(vmBundle.nodes.checkout.vm)

  it('is privileged by its network profile with no role', () => {
    expect(checkout.roles).toEqual([])
    expect(privilegeReasons(checkout)).toEqual(['network forgejo'])
    expect(vmGrants(checkout)).toEqual({ role: null, moreRoles: 0, network: 'forgejo' })
    expect(flowNodes(vmBundle).get('checkout')?.privileged).toBe(true)
    expect(flowNodes(vmBundle).get('checkout')?.height).toBe(159)
  })

  it('treats any profile but none, even an empty name, as network access', () => {
    expect(isPrivileged(spec({ network: 'egress' }))).toBe(true)
    // An empty network is not a valid name, so the spec is invalid, and still privileged.
    const empty = parseVmSpec(rawSpec({ network: '' }))
    expect(isInvalidVm(empty)).toBe(true)
    expect(isPrivileged(empty)).toBe(true)
    expect(isPrivileged(spec())).toBe(false)
    expect(isPrivileged(undefined)).toBe(false)
  })
})

describe('a graph-level vm', () => {
  const graphVm = valid(vmBundle.graph.vm)

  it('is read from the document and marked like a node spec', () => {
    expect(graphVm.roles).toEqual(['orchestrator'])
    expect(isPrivileged(graphVm)).toBe(true)
    expect(vmSize(graphVm)).toBe('2 vCPU · 1 GiB')
    expect(vmFacts(graphVm).find((fact) => fact.field === 'deadlineS')?.value).toBe('1 h')
  })

  it('does not become a node of its own', () => {
    expect(Object.keys(vmBundle.graph.nodes).sort()).toEqual([
      'agent',
      'check',
      'checkout',
      'report',
    ])
    expect(flowNodes(vmBundle).size).toBe(4)
  })
})

describe('the spec source', () => {
  it('ignores a vm on the bundle node: only the graph document counts', () => {
    const raw = readExample('vm.bundle.json')
    raw.nodes.check.vm = { ...raw.graph.nodes.check.vm, vcpu: 8, roles: ['root'] }
    raw.nodes.report.vm = rawSpec({ network: 'open' })
    const bundle = parseBundle(raw)
    expect(bundle.nodes.check.vm).toEqual(vmBundle.nodes.check.vm)
    expect(bundle.nodes.report.vm).toBeUndefined()
    const nodes = flowNodes(bundle)
    expect(nodes.get('check')?.privileged).toBe(false)
    expect(nodes.get('report')?.privileged).toBe(false)
    expect(nodes.get('report')?.vm).toBeUndefined()
  })
})

describe('invalid specs', () => {
  const problemsOf = (raw: unknown) => {
    const vm = parseVmSpec(raw)
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    return vm.problems
  }

  it('lists missing fields instead of inventing values', () => {
    const { vcpu: _vcpu, workspace: _workspace, ...rest } = rawSpec()
    expect(problemsOf(rest)).toEqual(['vcpu is missing', 'workspace is missing'])
    expect(problemsOf({ ...rawSpec(), entrypoint: { path: '/nix/store/00000000000000000000000000000000-x/bin/x' } })).toEqual([
      'entrypoint.args is missing',
    ])
  })

  it('lists wrong types and unknown fields', () => {
    expect(
      problemsOf(
        rawSpec({
          kind: 'daemon',
          vcpu: '2',
          memMiB: 1.5,
          roles: 'majtek',
          workspace: 1,
          extra: 1,
        }),
      ),
    ).toEqual([
      'unknown field "extra"',
      'kind must be "worker" or "service"',
      'vcpu must be an integer',
      'memMiB must be an integer',
      'roles must be a list of strings',
      'workspace must be true or false',
    ])
    expect(problemsOf('worker')).toEqual(['vm is not an object'])
  })

  it('refuses an unknown version', () => {
    expect(problemsOf(rawSpec({ version: 2 }))).toEqual([
      'version 2 is not supported (expected 1)',
    ])
  })

  it('is shown as invalid and counted as privileged, on nodes and the graph', () => {
    const raw = readExample('vm.bundle.json')
    raw.graph.vm = { ...raw.graph.vm, version: 2 }
    delete raw.graph.nodes.check.vm.vcpu
    const bundle = parseBundle(raw)
    expect(isInvalidVm(bundle.graph.vm)).toBe(true)
    expect(isPrivileged(bundle.graph.vm)).toBe(true)
    const check = flowNodes(bundle).get('check')
    expect(isInvalidVm(check?.vm)).toBe(true)
    expect(check?.privileged).toBe(true)
    expect(check?.height).toBe(159)
    expect(privilegeReasons(check?.vm)).toEqual([
      'the VM spec is invalid',
    ])
  })
})

describe('formatting', () => {
  it('formats sizes and durations without hiding odd values', () => {
    expect(formatMiB(512)).toBe('512 MiB')
    expect(formatMiB(1536)).toBe('1536 MiB')
    expect(formatMiB(2048)).toBe('2 GiB')
    expect(formatSeconds(90)).toBe('90 s')
    expect(formatSeconds(120)).toBe('2 min')
    expect(formatSeconds(7200)).toBe('2 h')
  })
})

describe('partial layout sidecar', () => {
  it('keeps auto-laid-out cards clear of a pinned VM card', async () => {
    const positions = await layoutGraph(vmBundle, { checkout: { x: 0, y: 0 } })
    expect(positions.checkout).toEqual({ x: 0, y: 0 })
    const rects = Object.entries(positions).map(([id, at]) => {
      const size = nodeSize(vmBundle.nodes[id].interface, vmBundle.nodes[id].vm)
      return { id, x: at.x, y: at.y, w: size.width, h: size.height }
    })
    for (const a of rects) {
      for (const b of rects) {
        if (a.id >= b.id) continue
        const overlap =
          a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
        expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false)
      }
    }
  })
})

describe('engine rules (ported from vm.rs)', () => {
  const problemsOf = (overrides: Record<string, unknown>) => {
    const vm = parseVmSpec(rawSpec(overrides))
    if (!isInvalidVm(vm)) throw new Error(`expected ${JSON.stringify(overrides)} to be refused`)
    return vm.problems
  }
  const store = '/nix/store/00000000000000000000000000000000'

  it('refuses out-of-bounds integers, and accepts diskMiB 0', () => {
    expect(problemsOf({ vcpu: 0 })).toEqual(['vcpu is 0; expected 1 to 64'])
    expect(problemsOf({ memMiB: 262_145 })).toEqual(['memMiB is 262145; expected 1 to 262144'])
    expect(problemsOf({ deadlineS: -1 })).toEqual(['deadlineS is -1; expected 1 to 604800'])
    expect(problemsOf({ diskMiB: 2 ** 32 })).toEqual([
      'diskMiB is 4294967296; expected 0 to 1048576',
    ])
    expect(isInvalidVm(parseVmSpec(rawSpec({ diskMiB: 0 })))).toBe(false)
  })

  it('refuses an entrypoint outside the store or with bad segments', () => {
    const path = (p: string) => problemsOf({ entrypoint: { path: p, args: [] } })
    expect(path('/bin/sh')).toEqual([
      'entrypoint.path "/bin/sh" is not a store path or a path inside one',
    ])
    expect(path(`${store}-x/../etc/passwd`)).toHaveLength(1)
    expect(path(`${store}-x/./bin/x`)).toHaveLength(1)
    expect(path(`${store}-x//bin`)).toHaveLength(1)
    expect(path(`${store}-x/bin/`)).toHaveLength(1)
    expect(path('/nix/store/short-x')).toHaveLength(1)
    expect(isInvalidVm(parseVmSpec(rawSpec({ entrypoint: { path: `${store}-x`, args: [] } })))).toBe(
      false,
    )
  })

  it('refuses bad args: too many, too long, NUL', () => {
    const args = (list: string[]) => problemsOf({ entrypoint: { path: `${store}-x/bin/x`, args: list } })
    expect(args(['a\0b'])).toEqual(['an entrypoint.args entry contains a NUL byte'])
    expect(args(Array(65).fill('a'))).toEqual(['entrypoint.args has more than 64 entries'])
    // 4096 bytes is fine; 2049 two-byte characters are 4098 bytes.
    expect(isInvalidVm(parseVmSpec(rawSpec({ entrypoint: { path: `${store}-x`, args: ['a'.repeat(4096)] } })))).toBe(false)
    expect(args(['é'.repeat(2049)])).toEqual(['an entrypoint.args entry is longer than 4096 bytes'])
  })

  it('refuses packages that are not store paths, and too many', () => {
    expect(problemsOf({ packages: [`${store}-git/bin/git`] })).toEqual([
      `packages entry "${store}-git/bin/git" is not a store path`,
    ])
    expect(problemsOf({ packages: Array(257).fill(`${store}-git`) })).toEqual([
      'packages has more than 256 entries',
    ])
  })

  it('refuses bad names for network and roles, and too many roles', () => {
    expect(problemsOf({ roles: ['Majtek'] })).toEqual(['roles entry "Majtek" is not a valid name'])
    expect(problemsOf({ roles: ['-lead'] })).toHaveLength(1)
    expect(problemsOf({ network: 'a'.repeat(32) })).toEqual([
      `network "${'a'.repeat(32)}" is not a valid name`,
    ])
    expect(problemsOf({ roles: Array.from({ length: 17 }, (_, i) => `r${i}`) })).toEqual([
      'roles has more than 16 entries',
    ])
    expect(isInvalidVm(parseVmSpec(rawSpec({ network: 'a'.repeat(31) })))).toBe(false)
  })
})

describe('canvas accessible names', () => {
  it('name the VM and privileged state, and leave VM-free nodes as before', () => {
    const nodes = buildFlowElements(vmBundle, replay(vmBundle.graph, []), {}, null).nodes
    const label = (id: string) => nodes.find((node) => node.id === id)?.ariaLabel
    expect(label('agent')).toBe('Agent, VM, privileged')
    expect(label('check')).toBe('Check, VM')
    expect(label('report')).toBeUndefined()
    expect(nodeAriaLabel('Broken', parseVmSpec({}))).toBe('Broken, invalid VM spec, privileged')
  })
})

describe('partial layout sidecar, cards already clear', () => {
  it('keeps the long-standing placement when it does not overlap', async () => {
    const auto = await layoutGraph(plainBundle)
    const pinned = await layoutGraph(plainBundle, { square: { x: 0, y: 0 } })
    expect(pinned.square).toEqual({ x: 0, y: 0 })
    // The auto block starts 64 + 80 px under the pinned card's top, as before.
    const free = Object.keys(auto).filter((id) => id !== 'square')
    const top = Math.min(...free.map((id) => pinned[id].y))
    expect(top).toBe(144)
  })
})

describe('values JSON.parse lets through but serde refuses', () => {
  const problemsOf = (overrides: Record<string, unknown>) => {
    const vm = parseVmSpec(rawSpec(overrides))
    if (!isInvalidVm(vm)) throw new Error(`expected ${JSON.stringify(overrides)} to be refused`)
    return vm.problems
  }

  it('refuses -0 for an integer field', () => {
    expect(problemsOf(JSON.parse('{"diskMiB": -0}'))).toEqual(['diskMiB must be an integer'])
  })

  it('refuses an arg with an unpaired surrogate, and keeps paired ones', () => {
    const path = '/nix/store/00000000000000000000000000000000-x/bin/x'
    expect(problemsOf({ entrypoint: { path, args: JSON.parse('["\\ud800"]') } })).toEqual([
      'an entrypoint.args entry is not valid Unicode (a lone surrogate)',
    ])
    expect(problemsOf({ entrypoint: { path, args: ['a\udc00'] } })).toHaveLength(1)
    expect(isInvalidVm(parseVmSpec(rawSpec({ entrypoint: { path, args: ['🦀'] } })))).toBe(false)
  })
})

describe('an invalid vm as parsed', () => {
  it('pretty-prints like JSON.stringify for an ordinary value', () => {
    const raw = { version: 2, roles: ['a', 'b'], entrypoint: {}, packages: [], name: 'x"y' }
    expect(previewJson(raw)).toBe(JSON.stringify(raw, null, 2))
    expect(previewJson('a string')).toBe('"a string"')
    expect(previewJson(null)).toBe('null')
  })

  it('stops at a nesting depth instead of throwing', () => {
    const deep = JSON.parse(`${'['.repeat(20000)}0${']'.repeat(20000)}`)
    expect(() => JSON.stringify(deep)).toThrow()
    const text = previewJson(deep, 3)
    expect(text).toBe('[\n  [\n    [\n      […]\n    ]\n  ]\n]')
  })

  it('cuts a huge value and says so', () => {
    const text = previewJson({ roles: Array.from({ length: 100_000 }, () => 'role') }, 16, 100)
    expect(text.length).toBeLessThan(200)
    expect(text).toMatch(/… \(cut at 100 characters\)$/)
  })

  it('cuts a huge value quoted in a problem', () => {
    const vm = parseVmSpec(rawSpec({ roles: ['X'.repeat(100_000)] }))
    expect(isInvalidVm(vm)).toBe(true)
    if (!isInvalidVm(vm)) return
    const problem = vm.problems.find((p) => p.startsWith('roles entry'))
    expect(problem).toBe(`roles entry "${'X'.repeat(200)}…" is not a valid name`)
  })
})

describe('JSON shapes outside ADR 0010', () => {
  it('refuses a positional spec, a positional entrypoint and a tagged kind', () => {
    const base = rawSpec()
    const entrypoint = base.entrypoint as { path: string; args: string[] }
    for (const vm of [
      Object.values(base),
      rawSpec({ entrypoint: [entrypoint.path, entrypoint.args] }),
      rawSpec({ kind: { worker: null } }),
    ]) {
      const parsed = parseVmSpec(vm)
      expect(isInvalidVm(parsed)).toBe(true)
      expect(isPrivileged(parsed)).toBe(true)
    }
  })
})

describe('bounded work on a huge invalid vm', () => {
  it('stops walking once the preview is full', () => {
    let visited = 0
    const wide = new Proxy(
      Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i])),
      {
        get(target, key, receiver) {
          visited += 1
          return Reflect.get(target, key, receiver)
        },
      },
    )
    previewJson(wide, 16, 100)
    expect(visited).toBeLessThan(50)
    expect(previewJson('x'.repeat(1_000_000), 16, 100).length).toBeLessThan(200)
  })

  it('shows -0 and non-finite numbers as such', () => {
    expect(previewJson({ diskMiB: -0, vcpu: JSON.parse('1e999') })).toBe(
      '{\n  "diskMiB": -0,\n  "vcpu": Infinity\n}',
    )
  })

  it('lists a few unknown fields, cut short, and counts the rest', () => {
    const raw = rawSpec()
    for (let i = 0; i < 1000; i += 1) raw[`extra${i}`] = i
    raw['y'.repeat(10_000)] = 1
    const vm = parseVmSpec(raw)
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    const unknown = vm.problems.filter((p) => p.startsWith('unknown field'))
    expect(unknown).toHaveLength(5)
    expect(vm.problems).toContain('and 996 more unknown fields')
    expect(vm.problems.every((p) => p.length < 300)).toBe(true)
  })
})

describe('review round 6 edge cases', () => {
  const BIN = '/nix/store/00000000000000000000000000000000-x/bin/x'
  it('does not list the keys of a container past the depth limit', () => {
    let listed = 0
    const wide = new Proxy(
      Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i])),
      {
        ownKeys(target) {
          listed += 1
          return Reflect.ownKeys(target)
        },
      },
    )
    expect(previewJson({ a: { b: wide } }, 2)).toBe('{\n  "a": {\n    "b": {…}\n  }\n}')
    expect(listed).toBe(0)
    expect(previewJson({ a: [] }, 1)).toBe('{\n  "a": []\n}')
  })

  it('does not descend under a key that already fills the preview', () => {
    let read = false
    const child = new Proxy([1, 2, 3], {
      get(target, key, receiver) {
        read = true
        return Reflect.get(target, key, receiver)
      },
    })
    const text = previewJson({ ['k'.repeat(500)]: child }, 16, 100)
    expect(read).toBe(false)
    expect(text).toMatch(/… \(cut at 100 characters\)$/)
  })

  it('stops before a child when a key fills the text exactly', () => {
    let read = false
    const child = new Proxy([1], {
      get(target, key, receiver) {
        read = true
        return Reflect.get(target, key, receiver)
      },
    })
    // '{\n  "' + key + '": ' is 3 + 2 + key + 3 characters: fill exactly 100.
    const text = previewJson({ ['k'.repeat(92)]: child }, 16, 100)
    expect(read).toBe(false)
    expect(text).toMatch(/… \(cut at 100 characters\)$/)
  })

  it('stops the parent too when a nested key fills the text exactly', () => {
    let siblingRead = false
    const parent = new Proxy(
      { a: { ['k'.repeat(81)]: 1 }, b: 2 },
      {
        get(target, key, receiver) {
          if (key === 'b') siblingRead = true
          return Reflect.get(target, key, receiver)
        },
      },
    )
    // '{\n  "a": ' is 9 characters and '{\n    "<key>": ' 10 plus the key: 100.
    const text = previewJson(parent, 16, 100)
    expect(siblingRead).toBe(false)
    expect(text).toMatch(/… \(cut at 100 characters\)$/)
  })

  it('quotes unknown field names, so blank ones stay visible', () => {
    const vm = parseVmSpec({
      ...rawSpec({ entrypoint: { path: BIN, args: [], x: 1 } }),
      '': 1,
      ' ': 2,
      ['y'.repeat(300)]: 3,
      'entrypoint.x': 4,
    })
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    expect(vm.problems).toEqual([
      'unknown field ""',
      'unknown field " "',
      `unknown field "${'y'.repeat(200)}…"`,
      'unknown field "entrypoint.x"',
      'unknown field "x" in entrypoint',
    ])
  })

  it('refuses an over-long list without checking its entries', () => {
    const tooMany = Array.from({ length: 65 }, () => 'x'.repeat(5000))
    const vm = parseVmSpec(rawSpec({ entrypoint: { path: BIN, args: tooMany } }))
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    expect(vm.problems).toEqual(['entrypoint.args has more than 64 entries'])
  })

  it('checks a list\'s length before its entries\' types', () => {
    const vm = parseVmSpec(rawSpec({ roles: [...Array.from({ length: 16 }, () => 'r'), 1] }))
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    expect(vm.problems).toEqual(['roles has more than 16 entries'])
    const mixed = parseVmSpec(rawSpec({ packages: [1] }))
    if (!isInvalidVm(mixed)) throw new Error('expected an invalid spec')
    expect(mixed.problems).toEqual(['packages must be a list of strings'])
  })

  it('accepts each list at its limit', () => {
    const ok = (overrides: Record<string, unknown>) => !isInvalidVm(parseVmSpec(rawSpec(overrides)))
    expect(ok({ entrypoint: { path: BIN, args: Array.from({ length: 64 }, () => 'a') } })).toBe(true)
    expect(ok({ packages: Array.from({ length: 256 }, () => '/nix/store/00000000000000000000000000000000-p') })).toBe(true)
    expect(ok({ roles: Array.from({ length: 16 }, (_, i) => `r${i}`) })).toBe(true)
  })

  it('accepts each engine maximum and refuses one more', () => {
    const maxima = { vcpu: 64, memMiB: 262_144, diskMiB: 1_048_576, deadlineS: 604_800 }
    for (const [key, max] of Object.entries(maxima)) {
      expect(isInvalidVm(parseVmSpec(rawSpec({ [key]: max })))).toBe(false)
      expect(isInvalidVm(parseVmSpec(rawSpec({ [key]: max + 1 })))).toBe(true)
    }
  })

  it('refuses a bundle that is not valid UTF-8, like the engine', () => {
    const bytes = new TextEncoder().encode('{"a":"x"}')
    expect(parseJsonBytes(bytes.buffer, 'b.json')).toEqual({ a: 'x' })
    const bad = new Uint8Array([...new TextEncoder().encode('{"a":"'), 0xff, ...new TextEncoder().encode('"}')])
    expect(() => parseJsonBytes(bad.buffer, 'b.json')).toThrow('b.json is not valid UTF-8')
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])
    expect(() => parseJsonBytes(bom.buffer, 'b.json')).toThrow(SyntaxError)
  })

  it('escapes bidirectional controls wherever a string is shown', () => {
    const rlo = 'a\u202Eb'
    const facts = vmFacts(spec({ entrypoint: { path: BIN, args: [rlo] } }))
    expect(facts.find((fact) => fact.field === 'entrypoint.args')?.list).toEqual(['"a\\u202Eb"'])
    expect(previewJson({ [rlo]: rlo })).toBe('{\n  "a\\u202Eb": "a\\u202Eb"\n}')
    const vm = parseVmSpec(rawSpec({ roles: [rlo] }))
    if (!isInvalidVm(vm)) throw new Error('expected an invalid spec')
    expect(vm.problems).toEqual(['roles entry "a\\u202Eb" is not a valid name'])
  })

  it('measures args in UTF-8 bytes at the edges', () => {
    const ok = (args: string[]) =>
      !isInvalidVm(parseVmSpec(rawSpec({ entrypoint: { path: BIN, args } })))
    expect(ok(['a'.repeat(4096)])).toBe(true)
    expect(ok(['a'.repeat(4097)])).toBe(false)
    expect(ok(['é'.repeat(2048)])).toBe(true)
    expect(ok(['é'.repeat(2049)])).toBe(false)
    expect(ok(['€'.repeat(1365) + 'a'])).toBe(true)
    expect(ok(['€'.repeat(1366)])).toBe(false)
  })

  it('reads an empty role list as "no roles"', () => {
    const facts = vmFacts(spec({ roles: [] }))
    expect(facts.find((fact) => fact.field === 'roles')?.empty).toBe('no roles')
  })

  it('keeps the long-standing placement under a pinned card above zero', async () => {
    const auto = await layoutGraph(plainBundle)
    const pinned = await layoutGraph(plainBundle, { square: { x: 0, y: -100 } })
    const free = Object.keys(auto).filter((id) => id !== 'square')
    const top = Math.min(...free.map((id) => pinned[id].y))
    // As on main: max(0, y + 64) + 80.
    expect(top).toBe(80)
  })
})
