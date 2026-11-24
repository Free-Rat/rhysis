import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildFlowElements, nodeListRows } from './flow'
import { nodeSize } from './layout'
import { replay } from './reducer'
import { type VmSpec, normalizeVmSpec, parseBundle } from './types'
import {
  formatDisk,
  isPrivileged,
  privilegeReasons,
  vmBadge,
  vmFacts,
  vmFooterHeight,
  vmGrants,
} from './vm'

const examplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'examples')
const load = (name: string) =>
  parseBundle(JSON.parse(readFileSync(join(examplesDir, name), 'utf8')))
const vmBundle = load('vm.bundle.json')
const plainBundle = load('parallel.bundle.json')

const flowNodes = (bundle: ReturnType<typeof load>) =>
  new Map(
    buildFlowElements(bundle, replay(bundle.graph, []), {}, null).nodes.map((node) => [
      node.id,
      node,
    ]),
  )

const spec = (overrides: Partial<VmSpec> = {}): VmSpec => ({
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

describe('a node with no vm', () => {
  it('parses without a vm field anywhere, as before', () => {
    expect(plainBundle.graph.vm).toBeUndefined()
    for (const node of Object.values(plainBundle.graph.nodes)) expect('vm' in node).toBe(false)
    for (const node of Object.values(plainBundle.nodes)) expect('vm' in node).toBe(false)
    expect(vmBundle.nodes.report.vm).toBeUndefined()
  })

  it('keeps its card size and is neither a VM nor privileged', () => {
    for (const bundle of [plainBundle, vmBundle]) {
      const nodes = flowNodes(bundle)
      for (const [id, bundleNode] of Object.entries(bundle.nodes)) {
        if (bundleNode.vm) continue
        const data = nodes.get(id)?.data
        expect(data?.vm).toBeUndefined()
        expect(data?.privileged).toBe(false)
        expect(data?.height).toBe(nodeSize(bundleNode.interface).height)
      }
    }
    expect(vmFooterHeight(undefined)).toBe(0)
    expect(nodeListRows(plainBundle, replay(plainBundle.graph, [])).some((row) => row.vm)).toBe(false)
  })
})

describe('a plain worker', () => {
  const check = vmBundle.nodes.check.vm

  it('takes its spec from the document node when the bundle node has none', () => {
    expect(check).toEqual(vmBundle.graph.nodes.check.vm)
    expect(check?.vcpu).toBe(2)
    expect(check?.memMiB).toBe(1536)
  })

  it('is a VM but not privileged, with one VM row on its card', () => {
    const data = flowNodes(vmBundle).get('check')?.data
    expect(data?.vm).toEqual(check)
    expect(data?.privileged).toBe(false)
    expect(privilegeReasons(check)).toEqual([])
    expect(vmBadge(check!)).toBe('2 vCPU · 1536 MiB')
    expect(data?.height).toBe(
      nodeSize(vmBundle.nodes.check.interface).height + vmFooterHeight(check),
    )
    expect(vmFooterHeight(check)).toBeLessThan(vmFooterHeight(spec({ roles: ['a'] })))
  })

  it('shows diskMiB 0 as the read-only store, and every field in ADR order', () => {
    expect(formatDisk(0)).toBe('read-only store')
    const facts = vmFacts(check!)
    expect(facts.map((fact) => fact.field)).toEqual([
      'version',
      'kind',
      'entrypoint',
      'args',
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
    expect(byField.diskMiB.value).toBe('read-only store')
    expect(byField.entrypoint.value).toMatch(/^\/nix\/store\/[0-9a-z]{32}-check\/bin\/check$/)
    expect(byField.packages.list).toEqual([])
    expect(byField.network.value).toBe('none')
    expect(byField.workspace.value).toBe('yes')
  })
})

describe('a privileged node (role)', () => {
  const agent = vmBundle.nodes.agent.vm!

  it('is privileged by its role with no network', () => {
    expect(agent.network).toBe('none')
    expect(agent.roles).toEqual(['majtek'])
    expect(isPrivileged(agent)).toBe(true)
    expect(privilegeReasons(agent)).toEqual(['role majtek'])
    expect(vmGrants(agent)).toBe('roles majtek · net none')
    expect(vmBadge(agent)).toBe('2 vCPU · 2 GiB')
  })

  it('marks the card and the node list row', () => {
    const data = flowNodes(vmBundle).get('agent')?.data
    expect(data?.privileged).toBe(true)
    expect(data?.height).toBe(
      nodeSize(vmBundle.nodes.agent.interface).height + vmFooterHeight(agent),
    )
    const row = nodeListRows(vmBundle, replay(vmBundle.graph, [])).find(
      (candidate) => candidate.nodeId === 'agent',
    )
    expect(row?.vm).toBe(true)
    expect(row?.privileged).toBe(true)
  })

  it('lists packages and args as given, and a writable disk in MiB', () => {
    const byField = Object.fromEntries(vmFacts(agent).map((fact) => [fact.field, fact]))
    expect(byField.packages.list).toHaveLength(2)
    expect(byField.packages.list?.every((path) => path.startsWith('/nix/store/'))).toBe(true)
    expect(byField.args.list).toEqual(['--max-turns', '40'])
    expect(byField.diskMiB.value).toBe('4 GiB writable store layer')
    expect(byField.roles.list).toEqual(['majtek'])
    expect(byField.deadlineS.value).toBe('30 min')
  })
})

describe('a privileged node (network only)', () => {
  const checkout = vmBundle.nodes.checkout.vm!

  it('is privileged by its network profile with no role', () => {
    expect(checkout.roles).toEqual([])
    expect(checkout.network).toBe('forgejo')
    expect(isPrivileged(checkout)).toBe(true)
    expect(privilegeReasons(checkout)).toEqual(['network forgejo'])
    expect(vmGrants(checkout)).toBe('roles none · net forgejo')
    expect(flowNodes(vmBundle).get('checkout')?.data.privileged).toBe(true)
  })

  it('treats any profile but none as network access', () => {
    expect(isPrivileged(spec({ network: 'egress' }))).toBe(true)
    expect(isPrivileged(spec())).toBe(false)
    expect(isPrivileged(undefined)).toBe(false)
  })
})

describe('a graph-level vm', () => {
  it('is read from the document and marked like a node spec', () => {
    const graphVm = vmBundle.graph.vm
    expect(graphVm).toBeDefined()
    expect(graphVm?.roles).toEqual(['orchestrator'])
    expect(isPrivileged(graphVm)).toBe(true)
    expect(vmBadge(graphVm!)).toBe('2 vCPU · 1 GiB')
    expect(vmFacts(graphVm!).find((fact) => fact.field === 'deadlineS')?.value).toBe('1 h')
  })

  it('does not become a node of its own', () => {
    expect(Object.keys(vmBundle.graph.nodes).sort()).toEqual(['agent', 'check', 'checkout', 'report'])
    expect(flowNodes(vmBundle).size).toBe(4)
  })
})

describe('normalizeVmSpec', () => {
  it('means no VM for an absent or non-object value', () => {
    expect(normalizeVmSpec(undefined)).toBeUndefined()
    expect(normalizeVmSpec(null)).toBeUndefined()
    expect(normalizeVmSpec([1])).toBeUndefined()
  })

  it('lets a bundle node copy of the spec win over the document node', () => {
    const raw = JSON.parse(readFileSync(join(examplesDir, 'vm.bundle.json'), 'utf8'))
    raw.nodes.check.vm = { ...raw.graph.nodes.check.vm, vcpu: 8 }
    expect(parseBundle(raw).nodes.check.vm?.vcpu).toBe(8)
  })
})
