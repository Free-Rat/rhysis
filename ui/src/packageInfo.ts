/**
 * What the server knows about one catalog package, for review: where it runs
 * from, its source, the Nix file that defines it and what it depends on.
 * Served at GET /catalog/{name}; absent when the bundle was opened as a file.
 */

export type PackageSource =
  | { kind: 'text'; bytes: number; lines: number; text: string }
  | { kind: 'binary'; bytes: number }
  | { kind: 'too-large'; bytes: number }
  | { kind: 'missing'; message: string }

export type PackageDefinition = {
  kind: 'nix' | 'interface-json'
  path: string
  text: string
  /** Files the definition imports (the shared builder), as the recipe. */
  related: { path: string; text: string }[]
}

export type PathInfo = {
  narSize: number | null
  signatures: string[]
  ultimate: boolean | null
  contentAddressed: boolean
}

export type PackageDerivation = {
  drv: string
  system?: string
  builder?: string
  args: string[]
  inputs: string[]
  sources: string[]
  env: string[]
}

export type PackageInfo = {
  name: string
  hash: string
  executable: string
  interfaceFile: string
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

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  // Newer nix describes input derivations as an object keyed by store path.
  if (isRecord(value)) return Object.keys(value)
  return []
}

function parseSource(raw: unknown): PackageSource {
  if (!isRecord(raw)) return { kind: 'missing', message: 'no source information' }
  const bytes = typeof raw.bytes === 'number' ? raw.bytes : 0
  switch (raw.kind) {
    case 'text':
      return typeof raw.text === 'string'
        ? { kind: 'text', bytes, lines: typeof raw.lines === 'number' ? raw.lines : raw.text.split('\n').length, text: raw.text }
        : { kind: 'missing', message: 'the server sent no text' }
    case 'binary':
      return { kind: 'binary', bytes }
    case 'too-large':
      return { kind: 'too-large', bytes }
    default:
      return { kind: 'missing', message: text(raw.message) ?? 'the executable could not be read' }
  }
}

function parseDefinition(raw: unknown): PackageDefinition | null {
  if (!isRecord(raw)) return null
  const kind = raw.kind === 'nix' || raw.kind === 'interface-json' ? raw.kind : null
  const path = text(raw.path)
  const body = text(raw.text)
  const related = Array.isArray(raw.related)
    ? raw.related.flatMap((entry): { path: string; text: string }[] => {
        if (!isRecord(entry)) return []
        const relatedPath = text(entry.path)
        const relatedBody = text(entry.text)
        return relatedPath && relatedBody !== null ? [{ path: relatedPath, text: relatedBody }] : []
      })
    : []
  return kind && path && body !== null ? { kind, path, text: body, related } : null
}

function parseDerivation(raw: unknown): PackageDerivation | null {
  if (!isRecord(raw)) return null
  const drv = text(raw.drv)
  if (!drv) return null
  return {
    drv,
    system: text(raw.system) ?? undefined,
    builder: text(raw.builder) ?? undefined,
    args: strings(raw.args),
    inputs: strings(raw.inputs),
    sources: strings(raw.sources),
    env: strings(raw.env),
  }
}

/** Null when the body is not a package description at all. */
export function parsePackageInfo(raw: unknown): PackageInfo | null {
  if (!isRecord(raw)) return null
  const name = text(raw.name)
  const executable = text(raw.executable)
  if (!name || !executable) return null
  return {
    name,
    hash: text(raw.hash) ?? '',
    executable,
    interfaceFile: text(raw.interface_file) ?? '',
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

/** `/nix/store/<hash>-<name>` split for display; null for any other path. */
export function splitStorePath(path: string): { hash: string; name: string } | null {
  const match = /^\/nix\/store\/([0-9a-z]{32})-(.+)$/.exec(path)
  return match ? { hash: match[1], name: match[2] } : null
}

function parsePathInfo(raw: unknown): PathInfo | null {
  if (!isRecord(raw)) return null
  return {
    narSize: typeof raw.nar_size === 'number' ? raw.nar_size : null,
    signatures: strings(raw.signatures),
    ultimate: typeof raw.ultimate === 'boolean' ? raw.ultimate : null,
    contentAddressed: typeof raw.ca === 'string' && raw.ca.length > 0,
  }
}

/** The key name of a signature `name:base64`. */
export function signerOf(signature: string): string {
  const colon = signature.indexOf(':')
  return colon > 0 ? signature.slice(0, colon) : signature
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
