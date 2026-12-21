/**
 * One catalog package as `GET /catalog/{name}` describes it for review
 * (engine/crates/server/src/inspection.rs). The server gathers every part on
 * demand and any part may be empty or null on its own, so each is parsed
 * separately and a missing one never hides the others.
 */

export type PackageSource =
  | { kind: 'text'; bytes: number; lines: number; text: string }
  | { kind: 'binary'; bytes: number }
  | { kind: 'too-large'; bytes: number }
  | { kind: 'missing'; message: string }

export type CheckoutFile = { path: string; text: string }

/** `nodes/<name>/default.nix` from the server's checkout, with the shared builder it imports. */
export type PackageDefinition = CheckoutFile & {
  note: string | null
  related: CheckoutFile[]
}

export type PackageDerivation = {
  drv: string
  system: string | null
  builder: string | null
  args: string[]
  inputs: string[]
  sources: string[]
  env: string[]
}

export type PathInfo = {
  narSize: number | null
  signatures: string[]
  ca: string | null
  ultimate: boolean | null
}

export type PackageInspection = {
  name: string
  hash: string
  executable: string
  interfaceFile: string | null
  storePath: string | null
  interpreter: string | null
  source: PackageSource
  references: string[]
  referencesNote: string | null
  definition: PackageDefinition | null
  derivation: PackageDerivation | null
  pathInfo: PathInfo | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function parseSource(raw: unknown): PackageSource {
  if (!isRecord(raw)) return { kind: 'missing', message: 'the server sent no source information' }
  switch (raw.kind) {
    case 'text': {
      const body = text(raw.text)
      if (body === null) return { kind: 'missing', message: 'the server sent no text' }
      const lines = typeof raw.lines === 'number' ? raw.lines : body.split('\n').length
      return { kind: 'text', bytes: count(raw.bytes), lines, text: body }
    }
    case 'binary':
      return { kind: 'binary', bytes: count(raw.bytes) }
    case 'too-large':
      return { kind: 'too-large', bytes: count(raw.bytes) }
    default:
      return { kind: 'missing', message: text(raw.message) ?? 'the executable could not be read' }
  }
}

function parseFile(raw: unknown): CheckoutFile | null {
  if (!isRecord(raw)) return null
  const path = text(raw.path)
  const body = text(raw.text)
  return path && body !== null ? { path, text: body } : null
}

function parseDefinition(raw: unknown): PackageDefinition | null {
  if (!isRecord(raw) || raw.kind !== 'nix') return null
  const file = parseFile(raw)
  if (!file) return null
  const related = Array.isArray(raw.related)
    ? raw.related.map(parseFile).filter((entry): entry is CheckoutFile => entry !== null)
    : []
  return { ...file, note: text(raw.note), related }
}

function parseDerivation(raw: unknown): PackageDerivation | null {
  if (!isRecord(raw)) return null
  const drv = text(raw.drv)
  if (!drv) return null
  return {
    drv,
    system: text(raw.system),
    builder: text(raw.builder),
    args: strings(raw.args),
    inputs: strings(raw.inputs),
    sources: strings(raw.sources),
    env: strings(raw.env),
  }
}

function parsePathInfo(raw: unknown): PathInfo | null {
  if (!isRecord(raw)) return null
  return {
    narSize: typeof raw.nar_size === 'number' ? raw.nar_size : null,
    signatures: strings(raw.signatures),
    ca: text(raw.ca) || null,
    ultimate: typeof raw.ultimate === 'boolean' ? raw.ultimate : null,
  }
}

/** Null when the body is not a package description at all. */
export function parsePackageInspection(raw: unknown): PackageInspection | null {
  if (!isRecord(raw)) return null
  const name = text(raw.name)
  const executable = text(raw.executable)
  if (!name || !executable) return null
  return {
    name,
    hash: text(raw.hash) ?? '',
    executable,
    interfaceFile: text(raw.interface_file),
    storePath: text(raw.store_path),
    interpreter: text(raw.interpreter),
    source: parseSource(raw.source),
    references: strings(raw.references),
    referencesNote: text(raw.references_note),
    definition: parseDefinition(raw.definition),
    derivation: parseDerivation(raw.derivation),
    pathInfo: parsePathInfo(raw.path_info),
  }
}

/** Where the server reads a node's definition from, relative to its checkout. */
export const definitionPath = (name: string) => `nodes/${name}/default.nix`

/** A relative path under `nodes/` with no `..`, `.` or empty segment. */
export function isCheckoutPath(path: string): boolean {
  const parts = path.split('/')
  return (
    parts[0] === 'nodes' &&
    parts.length > 1 &&
    !path.includes('\\') &&
    parts.every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

/** `/nix/store/<entry>` for any path inside that store entry, else null (as the server's `store_root`). */
export function storeRoot(path: string): string | null {
  const match = /^\/nix\/store\/([^/]+)/.exec(path)
  return match && !match[1].startsWith('.') ? `/nix/store/${match[1]}` : null
}

/**
 * What of a package answer may be shown for a node of this graph. The answer
 * is for the catalog *now*, so it is checked against the node it is shown for:
 *  - another package name: nothing is shown (`refused`);
 *  - another hash: shown, under a warning that it is not this graph's build;
 *  - a store path the executable is not in: the Nix build record is dropped;
 *  - a definition at an unexpected path: the definition is dropped.
 */
export type InspectionReview =
  | { refused: string }
  | {
      refused?: undefined
      /** The catalog's hash equals the one this graph was built with. */
      sameBuild: boolean
      warnings: string[]
      /** Store path, references, derivation and path info agree with the executable. */
      storeTrusted: boolean
      definition: PackageDefinition | null
    }

export function reviewInspection(
  info: PackageInspection,
  node: { package: string; hash: string },
): InspectionReview {
  if (info.name !== node.package) {
    return {
      refused: `The server answered for package "${info.name}", not "${node.package}"; nothing of it is shown.`,
    }
  }
  const warnings: string[] = []
  const sameBuild = node.hash !== '' && info.hash === node.hash
  if (!info.hash) {
    warnings.push('The catalog supplied no hash for this package. The build cannot be matched to the graph.')
  } else if (!sameBuild) {
    warnings.push(
      node.hash === ''
        ? 'This graph records no hash for the package, so the catalog build below cannot be matched to it.'
        : `The catalog's current build (hash ${short(info.hash)}) is not the one this graph uses (hash ${short(node.hash)}). Everything below describes the catalog's build.`,
    )
  }
  const root = storeRoot(info.executable)
  const storeTrusted = info.storePath === null || info.storePath === root
  if (!storeTrusted) {
    warnings.push(
      `The store path ${info.storePath} does not contain the executable, so its references, derivation and signatures are not shown.`,
    )
  }
  let definition = info.definition
  if (definition && definition.path !== definitionPath(info.name)) {
    warnings.push(
      `The definition came from ${definition.path}, not ${definitionPath(info.name)}, so it is not shown.`,
    )
    definition = null
  }
  if (definition) {
    const related = definition.related.filter((file) => isCheckoutPath(file.path))
    if (related.length !== definition.related.length) {
      warnings.push('An imported file outside nodes/ in the checkout is not shown.')
    }
    definition = { ...definition, related }
  }
  return { sameBuild, warnings, storeTrusted, definition }
}

const short = (hash: string) => hash.slice(0, 12)

/**
 * Unicode bidirectional controls (which could reorder what is displayed) and
 * C0 controls other than tab, newline and carriage return, plus DEL.
 */
const HIDDEN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/**
 * Text for display with bidirectional and control characters (other than tab
 * and newline) shown as `\uXXXX` escapes, so what is read is what is there.
 * Copying uses the original text.
 */
export function showHidden(value: string): string {
  return value.replace(
    HIDDEN,
    (char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  )
}

/** The key name of a Nix signature `name:base64`. */
export function signerOf(signature: string): string {
  const colon = signature.indexOf(':')
  return colon > 0 ? signature.slice(0, colon) : signature
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** Report the keys in store metadata. The viewer does not verify signatures. */
export function signatureSummary(info: PathInfo): string {
  const signers = [...new Set(info.signatures.map(signerOf))]
  if (signers.length > 0) return `signature keys: ${signers.join(', ')}`
  if (info.ca) return 'content-addressed, no signatures recorded'
  if (info.ultimate) return 'marked ultimate, no signatures recorded'
  return 'no signatures recorded'
}

/** Why a package could not be inspected, from the HTTP status (0: no server) and error text. */
export function failureMessage(status: number, message: string, name: string): string {
  if (status === 0) {
    return 'No rhysis server answered. Package details need the server; a bundle opened from a file has none.'
  }
  if (status === 404) {
    return `The server's catalog has no package "${name}" now. It may have been renamed or removed since this graph was built.`
  }
  return `The server could not describe the package: ${message}`
}
