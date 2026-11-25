/**
 * Display helpers for the VM spec of ADR 0010: which specs are privileged,
 * the short text on a node card and the full field list for the inspector.
 * The viewer only shows specs; it neither hashes them nor evaluates policy.
 */

import { type VmDeclaration, type VmSpec, isInvalidVm, quoteForDisplay } from './types'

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
 * role) or network access (any profile other than `none`). An invalid spec
 * (including an empty or malformed network name) counts as privileged too.
 */
export function isPrivileged(vm: VmDeclaration | undefined): boolean {
  if (vm === undefined) return false
  if (isInvalidVm(vm)) return true
  return vm.roles.length > 0 || vm.network !== NO_NETWORK
}

/** What makes a declaration privileged, in words; empty when it is not. */
export function privilegeReasons(vm: VmDeclaration | undefined): string[] {
  if (vm === undefined) return []
  if (isInvalidVm(vm)) return ['the VM spec is invalid']
  const reasons: string[] = []
  if (vm.roles.length > 0) {
    reasons.push(`${vm.roles.length === 1 ? 'role' : 'roles'} ${vm.roles.join(', ')}`)
  }
  if (vm.network !== NO_NETWORK) reasons.push(`network ${vm.network}`)
  return reasons
}

/** Number of VM rows on a card: always one (the grants are in the inspector). */
export function vmRows(vm: VmDeclaration | undefined): number {
  if (vm === undefined) return 0
  return 1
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

/** The card's size text: vCPU and memory. */
export function vmSize(spec: VmSpec): string {
  return `${spec.vcpu} vCPU · ${formatMiB(spec.memMiB)}`
}

/**
 * The card's grants for a privileged spec. Roles show as the first one and a
 * count of the rest (`majtek` `+2`), kept apart so only the name truncates.
 * `role` is null when the spec declares no roles, so an empty list never
 * reads like a role named `none`.
 */
export function vmGrants(spec: VmSpec): { role: string | null; moreRoles: number; network: string } {
  return {
    role: spec.roles[0] ?? null,
    moreRoles: Math.max(0, spec.roles.length - 1),
    network: spec.network,
  }
}

/** One inspector row: a field of the spec with its value or list of values. */
export type VmFact = {
  /** The wire name of the field (`memMiB`, `entrypoint.args`). */
  field: string
  /** A reader's label when the value is converted (`Memory`); else the field. */
  label: string
  value?: string
  /** List fields. */
  list?: string[]
  /** What an empty list reads as; never a value the list could hold, like `none`. */
  empty?: string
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
    // JSON-quoted with bidi controls escaped, so an empty arg, whitespace and
    // the real order of the characters stay visible.
    fact(
      'entrypoint.args',
      { list: spec.entrypoint.args.map(quoteForDisplay), code: true },
      'args',
    ),
    fact('packages', { list: spec.packages, code: true }),
    fact('vcpu', { value: String(spec.vcpu) }),
    fact('memMiB', { value: formatMiB(spec.memMiB) }, 'Memory'),
    fact('diskMiB', { value: formatDisk(spec.diskMiB) }, 'Disk'),
    fact('deadlineS', { value: formatSeconds(spec.deadlineS) }, 'Deadline'),
    fact('network', { value: spec.network, code: true }),
    fact('roles', { list: spec.roles, code: true, empty: 'no roles' }),
    fact('workspace', { value: spec.workspace ? 'yes' : 'no' }),
  ]
}

/** Limits for showing an invalid `vm` as parsed. */
export const RAW_PREVIEW_DEPTH = 16
export const RAW_PREVIEW_CHARS = 4000

/**
 * Pretty-printed JSON of an invalid `vm` as parsed, bounded while it is
 * built: a container past `maxDepth` shows as `{…}` or `[…]` (an object
 * there even when empty, since its keys are not listed), and the walk stops once the
 * text passes `maxChars`, with a note. JSON.stringify alone would throw on a
 * deeply nested value (JSON.parse accepts far deeper input) and serialise any
 * size in full. `-0` and non-finite numbers are shown as such, since the
 * validator refuses them and JSON would print `0` and `null`.
 */
export function previewJson(
  value: unknown,
  maxDepth = RAW_PREVIEW_DEPTH,
  maxChars = RAW_PREVIEW_CHARS,
): string {
  let out = ''
  // Set when the walk stops before a child because the text is already full.
  let cut = false
  const full = () => out.length > maxChars
  const scalar = (node: unknown) => {
    if (typeof node === 'string') {
      return quoteForDisplay(node.length > maxChars ? node.slice(0, maxChars) : node)
    }
    if (typeof node === 'number' && (Object.is(node, -0) || !Number.isFinite(node))) {
      return Object.is(node, -0) ? '-0' : String(node)
    }
    return JSON.stringify(node) ?? 'null'
  }
  const walk = (node: unknown, depth: number, indent: string) => {
    if (node === null || typeof node !== 'object') {
      out += scalar(node)
      return
    }
    const isList = Array.isArray(node)
    const [open, close] = isList ? ['[', ']'] : ['{', '}']
    // Past the depth limit a container is not entered, not even to list its keys.
    if (depth >= maxDepth) {
      out += isList && node.length === 0 ? '[]' : `${open}…${close}`
      return
    }
    const inner = `${indent}  `
    let first = true
    const item = (key: string | null, child: unknown) => {
      out += `${first ? open : ','}\n${inner}${key === null ? '' : `${scalar(key)}: `}`
      first = false
      if (out.length >= maxChars) {
        cut = true
        return false
      }
      walk(child, depth + 1, inner)
      return !full() && !cut
    }
    if (isList) {
      for (let index = 0; index < node.length; index += 1) {
        if (!item(null, node[index])) break
      }
    } else {
      for (const key in node) {
        if (!Object.hasOwn(node, key)) continue
        if (!item(key, (node as Record<string, unknown>)[key])) break
      }
    }
    if (first) {
      out += open + close
    } else if (!full() && !cut) {
      out += `\n${indent}${close}`
    }
  }
  walk(value, 0, '')
  return full() || cut ? `${out.slice(0, maxChars)}\n… (cut at ${maxChars} characters)` : out
}

/** The inspector's one-line summary of a valid spec. */
export function vmSummaryLine(spec: VmSpec): string {
  const roles = spec.roles.length === 0 ? 'no roles' : `${spec.roles.length === 1 ? 'role' : 'roles'} ${spec.roles.join(', ')}`
  return `${vmSize(spec)} · ${formatSeconds(spec.deadlineS)} · network ${spec.network} · ${roles}`
}
