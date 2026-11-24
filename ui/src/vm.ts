/**
 * Display helpers for the VM spec of ADR 0010: which specs are privileged,
 * the short badge on a node card and the full field list for the inspector.
 * The viewer only shows specs; it neither hashes them nor evaluates policy.
 */

import type { VmSpec } from './types'

/** The network profile that grants no network access. */
export const NO_NETWORK = 'none'

/** Card rows under the ports: the VM badge, and for privileged specs the grants. */
export const VM_ROW = 24
const VM_PADDING = 4

/**
 * A spec is privileged when it may be given an identity (at least one role)
 * or network access (any profile other than `none`).
 */
export function isPrivileged(spec: VmSpec | undefined): boolean {
  return spec !== undefined && (spec.roles.length > 0 || spec.network !== NO_NETWORK)
}

/** What makes a spec privileged, in words; empty when it is not. */
export function privilegeReasons(spec: VmSpec | undefined): string[] {
  if (!spec) return []
  const reasons: string[] = []
  if (spec.roles.length > 0) {
    reasons.push(`${spec.roles.length === 1 ? 'role' : 'roles'} ${spec.roles.join(', ')}`)
  }
  if (spec.network !== NO_NETWORK) reasons.push(`network ${spec.network || '(unnamed)'}`)
  return reasons
}

/** Extra card height for a node's VM rows; 0 for a node without a VM. */
export function vmFooterHeight(spec: VmSpec | undefined): number {
  if (!spec) return 0
  return VM_PADDING + (isPrivileged(spec) ? 2 : 1) * VM_ROW
}

export function formatMiB(mib: number): string {
  return mib >= 1024 && mib % 1024 === 0 ? `${mib / 1024} GiB` : `${mib} MiB`
}

export function formatSeconds(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} h`
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`
  return `${seconds} s`
}

/** The card badge: vCPU and memory. */
export function vmBadge(spec: VmSpec): string {
  return `${spec.vcpu} vCPU · ${formatMiB(spec.memMiB)}`
}

/** The card's grants line for a privileged spec: roles and network profile. */
export function vmGrants(spec: VmSpec): string {
  const roles = spec.roles.length > 0 ? spec.roles.join(', ') : 'none'
  return `roles ${roles} · net ${spec.network || '(unnamed)'}`
}

export function formatDisk(mib: number): string {
  return mib === 0 ? 'read-only store' : `${formatMiB(mib)} writable store layer`
}

/** One inspector row: a field of the spec with its value or list of values. */
export type VmFact = {
  field: string
  value?: string
  /** List fields and the entrypoint's args; an empty list shows as "none". */
  list?: string[]
  /** Store paths and names render as code. */
  code?: boolean
}

/** Every field of the spec, in the order of the ADR 0010 table. */
export function vmFacts(spec: VmSpec): VmFact[] {
  return [
    { field: 'version', value: String(spec.version) },
    { field: 'kind', value: spec.kind, code: true },
    { field: 'entrypoint', value: spec.entrypoint.path, code: true },
    { field: 'args', list: spec.entrypoint.args, code: true },
    { field: 'packages', list: spec.packages, code: true },
    { field: 'vcpu', value: String(spec.vcpu) },
    { field: 'memMiB', value: formatMiB(spec.memMiB) },
    { field: 'diskMiB', value: formatDisk(spec.diskMiB) },
    { field: 'deadlineS', value: formatSeconds(spec.deadlineS) },
    { field: 'network', value: spec.network, code: true },
    { field: 'roles', list: spec.roles, code: true },
    { field: 'workspace', value: spec.workspace ? 'yes' : 'no' },
  ]
}
