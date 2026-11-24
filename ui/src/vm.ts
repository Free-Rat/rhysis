/**
 * Display helpers for the VM spec of ADR 0010: which specs are privileged,
 * the short text on a node card and the full field list for the inspector.
 * The viewer only shows specs; it neither hashes them nor evaluates policy.
 */

import { type VmDeclaration, type VmSpec, isInvalidVm } from './types'

/** The network profile that grants no network access. */
export const NO_NETWORK = 'none'

/** DOM id of the inspector's graph VM heading, focused from the header chip. */
export const GRAPH_VM_HEADING_ID = 'graph-vm-heading'

/**
 * Geometry of the VM rows under a card's ports. NodeCard sets these as inline
 * styles and nodeSize adds the same total, so the model and the card agree.
 */
export const VM_ROW = 22
export const VM_BORDER = 1
export const VM_PADDING = 2

/**
 * A declaration is privileged when it may be given an identity (at least one
 * role) or network access (any profile other than `none`, including an empty
 * name). An invalid spec counts as privileged: the viewer cannot tell.
 */
export function isPrivileged(vm: VmDeclaration | undefined): boolean {
  if (vm === undefined) return false
  if (isInvalidVm(vm)) return true
  return vm.roles.length > 0 || vm.network !== NO_NETWORK
}

/** What makes a declaration privileged, in words; empty when it is not. */
export function privilegeReasons(vm: VmDeclaration | undefined): string[] {
  if (vm === undefined) return []
  if (isInvalidVm(vm)) return ['an invalid spec, which the viewer cannot check']
  const reasons: string[] = []
  if (vm.roles.length > 0) {
    reasons.push(`${vm.roles.length === 1 ? 'role' : 'roles'} ${vm.roles.join(', ')}`)
  }
  if (vm.network !== NO_NETWORK) reasons.push(`network ${networkName(vm.network)}`)
  return reasons
}

/** Number of VM rows on a card: one, plus one for the grants when privileged. */
export function vmRows(vm: VmDeclaration | undefined): number {
  if (vm === undefined) return 0
  return isPrivileged(vm) ? 2 : 1
}

/** Extra card height for a node's VM rows; 0 for a node without a VM. */
export function vmFooterHeight(vm: VmDeclaration | undefined): number {
  const rows = vmRows(vm)
  return rows === 0 ? 0 : VM_BORDER + 2 * VM_PADDING + rows * VM_ROW
}

export function formatMiB(mib: number): string {
  return mib >= 1024 && mib % 1024 === 0 ? `${mib / 1024} GiB` : `${mib} MiB`
}

export function formatSeconds(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600} h`
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} min`
  return `${seconds} s`
}

export function formatDisk(mib: number): string {
  return mib === 0 ? 'read-only store' : `${formatMiB(mib)} writable store layer`
}

function networkName(network: string): string {
  return network === '' ? '(empty name)' : network
}

/** The card's size text: vCPU and memory. */
export function vmSize(spec: VmSpec): string {
  return `${spec.vcpu} vCPU · ${formatMiB(spec.memMiB)}`
}

/** Roles for the card: the first one, and how many more (`majtek +2`). */
export function rolesShort(roles: string[]): string {
  if (roles.length === 0) return 'none'
  return roles.length === 1 ? roles[0] : `${roles[0]} +${roles.length - 1}`
}

/** The card's grants for a privileged spec: roles and network, each on its own. */
export function vmGrants(spec: VmSpec): { roles: string; network: string } {
  return { roles: rolesShort(spec.roles), network: networkName(spec.network) }
}

/** One inspector row: a field of the spec with its value or list of values. */
export type VmFact = {
  /** The wire name of the field (`memMiB`, `entrypoint.args`). */
  field: string
  /** A reader's label when the value is converted (`Memory`); else the field. */
  label: string
  value?: string
  /** List fields; an empty list shows as "none". */
  list?: string[]
  /** Store paths, names and args render as code. */
  code?: boolean
}

/** Every field of the spec, in the order of the ADR 0010 table. */
export function vmFacts(spec: VmSpec): VmFact[] {
  const fact = (
    field: string,
    rest: Omit<VmFact, 'field' | 'label'>,
    label = field,
  ): VmFact => ({ field, label, ...rest })
  return [
    fact('version', { value: String(spec.version) }),
    fact('kind', { value: spec.kind, code: true }),
    fact('entrypoint.path', { value: spec.entrypoint.path, code: true }, 'entrypoint'),
    // JSON-quoted, so an empty arg and whitespace inside one stay visible.
    fact(
      'entrypoint.args',
      { list: spec.entrypoint.args.map((arg) => JSON.stringify(arg)), code: true },
      'args',
    ),
    fact('packages', { list: spec.packages, code: true }),
    fact('vcpu', { value: String(spec.vcpu) }),
    fact('memMiB', { value: formatMiB(spec.memMiB) }, 'Memory'),
    fact('diskMiB', { value: formatDisk(spec.diskMiB) }, 'Disk'),
    fact('deadlineS', { value: formatSeconds(spec.deadlineS) }, 'Deadline'),
    fact('network', { value: networkName(spec.network), code: true }),
    fact('roles', { list: spec.roles, code: true }),
    fact('workspace', { value: spec.workspace ? 'yes' : 'no' }),
  ]
}
