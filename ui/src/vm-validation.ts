/**
 * VM spec validation (ADR 0010): reading a `vm` value as a spec or as an
 * invalid one, with the engine's rules.
 *
 * Imports from ./types are type-only, so ./types can import this module
 * without a runtime cycle.
 */

import type { VmDeclaration, VmKind } from './types'

/*
 * VM spec rules, ported from engine/crates/core/src/vm.rs (VmSpec::validate,
 * is_store_path, is_entrypoint_path, is_name and the MAX_* constants), so a
 * spec is "valid" in the viewer exactly when the engine would accept it. Keep
 * these in step with that file; engine/crates/core/testdata/vm-specs.json is
 * checked by both.
 */
/** The only VM spec schema version understood today (ADR 0010). */
export const VM_SPEC_VERSION = 1
const MAX_VCPU = 64
const MAX_MEM_MIB = 262_144
const MAX_DISK_MIB = 1_048_576
const MAX_DEADLINE_S = 604_800
const MAX_ARGS = 64
const MAX_ARG_BYTES = 4096
const MAX_PACKAGES = 256
const MAX_ROLES = 16
/** `[min, max]` per integer field; diskMiB 0 means the read-only store only. */
const VM_BOUNDS: Record<'vcpu' | 'memMiB' | 'diskMiB' | 'deadlineS', [number, number]> = {
  vcpu: [1, MAX_VCPU],
  memMiB: [1, MAX_MEM_MIB],
  diskMiB: [0, MAX_DISK_MIB],
  deadlineS: [1, MAX_DEADLINE_S],
}
const STORE_PATH = /^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$/
const STORE_SEGMENT = /^[A-Za-z0-9+._?=-]+$/
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/

const VM_FIELDS = [
  'version',
  'kind',
  'entrypoint',
  'packages',
  'vcpu',
  'memMiB',
  'diskMiB',
  'deadlineS',
  'network',
  'roles',
  'workspace',
] as const
const ENTRYPOINT_FIELDS: ReadonlySet<string> = new Set(['path', 'args'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Problems with a list of strings: the length limit first, so an over-long
 * list is refused as a whole without looking at its entries; else the
 * entries' type, then `entry` for each (it returns a problem or nothing).
 */
function listProblems(
  name: string,
  value: unknown,
  max: number,
  problems: string[],
  entries: (list: string[]) => string[],
) {
  if (!Array.isArray(value)) problems.push(`${name} must be a list of strings`)
  else if (value.length > max) problems.push(`${name} has more than ${max} entries`)
  else if (!isStringList(value)) problems.push(`${name} must be a list of strings`)
  else problems.push(...entries(value))
}

export function isStorePath(path: string): boolean {
  return STORE_PATH.test(path)
}

/** A store path or a path inside one, with no empty, `.` or `..` segment. */
export function isEntrypointPath(path: string): boolean {
  const rest = path.startsWith('/nix/store/') ? path.slice('/nix/store/'.length) : null
  if (rest === null) return false
  const [top, ...inner] = rest.split('/')
  return (
    isStorePath(`/nix/store/${top}`) &&
    inner.every((segment) => segment !== '.' && segment !== '..' && STORE_SEGMENT.test(segment))
  )
}

export function isVmName(name: string): boolean {
  return NAME.test(name)
}

/** Unicode Bidi_Control characters: shown as escapes, they cannot reorder the text. */
const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/**
 * A string as a JSON literal for display, with bidirectional controls
 * escaped (`\u202E`), so what is shown is in the order of the actual value.
 */
export function quoteForDisplay(text: string): string {
  return JSON.stringify(text).replace(
    BIDI_CONTROL,
    (char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  )
}

/** A value quoted for a problem message, cut so a huge value stays readable. */
const quote = (text: string) => quoteForDisplay(text.length > 200 ? `${text.slice(0, 200)}…` : text)

/** Unknown fields listed one by one; past this many, the rest are counted. */
const MAX_UNKNOWN_LISTED = 5

function unknownFields(
  value: Record<string, unknown>,
  known: ReadonlySet<string>,
  /** The object the fields are in, or empty at the top level. */
  within: string,
  problems: string[],
) {
  let unknown = 0
  for (const key in value) {
    if (!Object.hasOwn(value, key) || known.has(key)) continue
    unknown += 1
    if (unknown <= MAX_UNKNOWN_LISTED) {
      // Quoted, so an empty or blank key stays visible.
      problems.push(`unknown field ${quote(key)}${within ? ` in ${within}` : ''}`)
    }
  }
  if (unknown > MAX_UNKNOWN_LISTED) {
    problems.push(`and ${unknown - MAX_UNKNOWN_LISTED} more unknown fields`)
  }
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length

/**
 * Longer than MAX_ARG_BYTES in UTF-8. A UTF-8 encoding has at least one byte
 * and at most three per UTF-16 unit, so only a string in between is encoded.
 */
const argTooLong = (arg: string) =>
  arg.length > MAX_ARG_BYTES || (arg.length * 3 > MAX_ARG_BYTES && utf8Length(arg) > MAX_ARG_BYTES)

/** serde_json refuses strings with an unpaired UTF-16 surrogate. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const hasLoneSurrogate = (text: string) => LONE_SURROGATE.test(text)

/**
 * Read a VM spec. Every field is required and nothing is defaulted (ADR
 * 0010). A spec the engine would refuse (a missing, unknown or mistyped
 * field, an unsupported version, a value out of bounds, a bad store path or
 * name, a list too long) comes back as an `InvalidVmSpec` listing its
 * problems field by field, not only the first. The list is bounded: at most
 * one problem of each kind per list field, and a few unknown fields with a
 * count of the rest. An absent (or null) value means no VM.
 *
 * Parity with the engine holds for the parsed JSON value. JSON.parse already
 * loses what Rust would also check in the text: number spelling (`1.0` and
 * `1e3` read as integers here, while the engine refuses them for integer
 * fields) and duplicate keys (the last one wins here; the engine refuses).
 * Like the engine, only the object shapes of ADR 0010 are accepted: not a
 * positional array for the spec or for `entrypoint`, nor `{"worker": null}`
 * for `kind`.
 */
export function parseVmSpec(raw: unknown): VmDeclaration | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return { invalid: true, problems: ['vm is not an object'], raw }
  const problems: string[] = []
  unknownFields(raw, new Set(VM_FIELDS), '', problems)
  for (const key of VM_FIELDS) {
    if (!(key in raw)) problems.push(`${key} is missing`)
  }
  const field = (key: string, ok: boolean, expected: string) => {
    if (key in raw && !ok) problems.push(`${key} must be ${expected}`)
  }
  if ('version' in raw) {
    if (!Number.isInteger(raw.version)) problems.push('version must be an integer')
    else if (raw.version !== VM_SPEC_VERSION) {
      problems.push(`version ${String(raw.version)} is not supported (expected ${VM_SPEC_VERSION})`)
    }
  }
  field('kind', raw.kind === 'worker' || raw.kind === 'service', '"worker" or "service"')
  if ('entrypoint' in raw) {
    const entrypoint = raw.entrypoint
    if (!isPlainObject(entrypoint)) {
      problems.push('entrypoint must be an object { path, args }')
    } else {
      unknownFields(entrypoint, ENTRYPOINT_FIELDS, 'entrypoint', problems)
      if (!('path' in entrypoint)) problems.push('entrypoint.path is missing')
      else if (typeof entrypoint.path !== 'string') problems.push('entrypoint.path must be a string')
      else if (!isEntrypointPath(entrypoint.path)) {
        problems.push(`entrypoint.path ${quote(entrypoint.path)} is not a store path or a path inside one`)
      }
      if (!('args' in entrypoint)) problems.push('entrypoint.args is missing')
      else {
        listProblems('entrypoint.args', entrypoint.args, MAX_ARGS, problems, (args) => {
          const found: string[] = []
          if (args.some(hasLoneSurrogate)) {
            found.push('an entrypoint.args entry is not valid Unicode (a lone surrogate)')
          } else if (args.some(argTooLong)) {
            found.push(`an entrypoint.args entry is longer than ${MAX_ARG_BYTES} bytes`)
          }
          if (args.some((arg) => arg.includes('\0'))) {
            found.push('an entrypoint.args entry contains a NUL byte')
          }
          return found
        })
      }
    }
  }
  if ('packages' in raw) {
    listProblems('packages', raw.packages, MAX_PACKAGES, problems, (packages) => {
      const bad = packages.find((path) => !isStorePath(path))
      return bad === undefined ? [] : [`packages entry ${quote(bad)} is not a store path`]
    })
  }
  for (const [key, [min, max]] of Object.entries(VM_BOUNDS)) {
    if (!(key in raw)) continue
    const value = raw[key]
    // serde reads -0 as a float, which a u32 field refuses.
    if (!Number.isInteger(value) || Object.is(value, -0)) problems.push(`${key} must be an integer`)
    else if ((value as number) < min || (value as number) > max) {
      problems.push(`${key} is ${String(value)}; expected ${min} to ${max}`)
    }
  }
  if ('network' in raw) {
    if (typeof raw.network !== 'string') problems.push('network must be a string')
    else if (!isVmName(raw.network)) {
      problems.push(`network ${quote(raw.network)} is not a valid name`)
    }
  }
  if ('roles' in raw) {
    listProblems('roles', raw.roles, MAX_ROLES, problems, (roles) => {
      const bad = roles.find((role) => !isVmName(role))
      return bad === undefined ? [] : [`roles entry ${quote(bad)} is not a valid name`]
    })
  }
  field('workspace', typeof raw.workspace === 'boolean', 'true or false')
  if (problems.length > 0) return { invalid: true, problems, raw }
  const entrypoint = raw.entrypoint as { path: string; args: string[] }
  return {
    version: raw.version as number,
    kind: raw.kind as VmKind,
    entrypoint: { path: entrypoint.path, args: [...entrypoint.args] },
    packages: [...(raw.packages as string[])],
    vcpu: raw.vcpu as number,
    memMiB: raw.memMiB as number,
    diskMiB: raw.diskMiB as number,
    deadlineS: raw.deadlineS as number,
    network: raw.network as string,
    roles: [...(raw.roles as string[])],
    workspace: raw.workspace as boolean,
  }
}
