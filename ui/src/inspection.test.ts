import { describe, expect, it } from 'vitest'
import {
  type PackageInspection,
  failureMessage,
  formatBytes,
  isCheckoutPath,
  parsePackageInspection,
  reviewInspection,
  showHidden,
  storeRoot,
  signatureSummary,
} from './inspection'

const ROOT = '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-gather'

/** A full answer in the shape engine/crates/server/src/inspection.rs writes. */
const full = {
  name: 'gather',
  hash: 'h1',
  executable: `${ROOT}/bin/gather`,
  interface_file: `${ROOT}/share/rhysis/interface.json`,
  store_path: ROOT,
  interpreter: '/nix/store/bbbb-python3/bin/python3',
  source: { kind: 'text', bytes: 30, lines: 2, text: '#!/nix/store/bbbb-python3/bin/python3\nprint(1)\n' },
  references: ['/nix/store/bbbb-python3'],
  references_note: null,
  definition: {
    kind: 'nix',
    origin: 'checkout',
    note: 'Read from the server\'s current checkout.',
    path: 'nodes/gather/default.nix',
    text: '{ }: import ../package.nix { }',
    related: [{ path: 'nodes/package.nix', text: '{ }: { }' }],
  },
  derivation: {
    drv: '/nix/store/cccc-gather.drv',
    system: 'x86_64-linux',
    builder: '/nix/store/dddd-bash/bin/bash',
    args: ['-e', '/nix/store/eeee-builder.sh'],
    inputs: ['/nix/store/ffff-python3.drv'],
    sources: ['/nix/store/gggg-src'],
    env: ['name', 'out'],
  },
  path_info: { nar_size: 4096, signatures: ['cache.nixos.org-1:abc=='], ca: null, ultimate: false },
}

const parse = (raw: unknown) => {
  const info = parsePackageInspection(raw)
  if (!info) throw new Error('not parsed')
  return info
}

const node = { package: 'gather', hash: 'h1' }

describe('parsePackageInspection', () => {
  it('reads every part of a full answer', () => {
    const info = parse(full)
    expect(info).toMatchObject({
      name: 'gather',
      hash: 'h1',
      storePath: ROOT,
      interfaceFile: `${ROOT}/share/rhysis/interface.json`,
      interpreter: '/nix/store/bbbb-python3/bin/python3',
      references: ['/nix/store/bbbb-python3'],
      referencesNote: null,
    })
    expect(info.source).toEqual({ kind: 'text', bytes: 30, lines: 2, text: full.source.text })
    expect(info.definition?.related).toEqual([{ path: 'nodes/package.nix', text: '{ }: { }' }])
    expect(info.definition?.note).toContain('checkout')
    expect(info.derivation).toMatchObject({ system: 'x86_64-linux', env: ['name', 'out'] })
    expect(info.pathInfo).toEqual({ narSize: 4096, signatures: ['cache.nixos.org-1:abc=='], ca: null, ultimate: false })
  })

  it('keeps what is there when the server could not gather the rest', () => {
    const info = parse({
      name: 'local',
      hash: 'h2',
      executable: '/home/me/local/run',
      interface_file: null,
      store_path: null,
      interpreter: null,
      source: { kind: 'missing', message: 'No such file or directory' },
      references: [],
      references_note: 'the executable is not in the Nix store',
      definition: null,
      derivation: null,
      path_info: null,
    })
    expect(info.source).toEqual({ kind: 'missing', message: 'No such file or directory' })
    expect(info).toMatchObject({ storePath: null, definition: null, derivation: null, pathInfo: null })
    expect(info.referencesNote).toBe('the executable is not in the Nix store')
  })

  it('reads binary and oversized executables without text', () => {
    expect(parse({ ...full, source: { kind: 'binary', bytes: 9000 } }).source).toEqual({ kind: 'binary', bytes: 9000 })
    expect(parse({ ...full, source: { kind: 'too-large', bytes: 300000 } }).source).toEqual({
      kind: 'too-large',
      bytes: 300000,
    })
    expect(parse({ ...full, source: { kind: 'text' } }).source.kind).toBe('missing')
    expect(parse({ ...full, source: undefined }).source.kind).toBe('missing')
  })

  it('drops malformed parts on their own', () => {
    const info = parse({
      ...full,
      references: ['/nix/store/x', 3, null],
      definition: { kind: 'other', path: 'nodes/gather/default.nix', text: '' },
      derivation: { system: 'x86_64-linux' },
      path_info: 'nope',
    })
    expect(info.references).toEqual(['/nix/store/x'])
    expect(info.definition).toBeNull()
    expect(info.derivation).toBeNull()
    expect(info.pathInfo).toBeNull()
    expect(parse({ ...full, definition: { ...full.definition, related: [{ path: 'x' }, 'y'] } }).definition?.related).toEqual([])
  })

  it('refuses what is not a package description', () => {
    for (const raw of [null, 'text', [], {}, { name: 'x' }, { executable: '/x' }, { name: '', executable: '/x' }]) {
      expect(parsePackageInspection(raw)).toBeNull()
    }
  })
})

describe('reviewInspection', () => {
  const review = (info: PackageInspection, against = node) => {
    const result = reviewInspection(info, against)
    if (result.refused !== undefined) throw new Error(result.refused)
    return result
  }

  it('passes a matching answer without warnings', () => {
    const result = review(parse(full))
    expect(result).toMatchObject({ sameBuild: true, storeTrusted: true, warnings: [] })
    expect(result.definition?.path).toBe('nodes/gather/default.nix')
  })

  it('refuses an answer for another package', () => {
    const result = reviewInspection(parse({ ...full, name: 'square' }), node)
    expect(result.refused).toContain('"square"')
  })

  it('warns when the catalog build is not the graph build', () => {
    const other = review(parse({ ...full, hash: 'ffffffffffffffffff' }))
    expect(other.sameBuild).toBe(false)
    expect(other.warnings[0]).toContain('ffffffffffff')
    expect(other.warnings[0]).toContain('not the one this graph uses')
    expect(review(parse({ ...full, hash: '' })).warnings[0]).toContain('no hash')
    expect(review(parse(full), { package: 'gather', hash: '' }).warnings[0]).toContain('records no hash')
  })

  it('distrusts a store path that does not contain the executable', () => {
    const result = review(parse({ ...full, store_path: '/nix/store/zzzz-other' }))
    expect(result.storeTrusted).toBe(false)
    expect(result.warnings.join(' ')).toContain('does not contain the executable')
    expect(review(parse({ ...full, store_path: null, executable: '/opt/gather' })).storeTrusted).toBe(true)
  })

  it('drops a definition read from an unexpected path, and imports outside nodes/', () => {
    const moved = review(parse({ ...full, definition: { ...full.definition, path: 'nodes/square/default.nix' } }))
    expect(moved.definition).toBeNull()
    expect(moved.warnings.join(' ')).toContain('nodes/square/default.nix')
    const escaping = review(
      parse({
        ...full,
        definition: {
          ...full.definition,
          related: [{ path: '../secret', text: 's' }, { path: 'nodes/package.nix', text: 'ok' }],
        },
      }),
    )
    expect(escaping.definition?.related).toEqual([{ path: 'nodes/package.nix', text: 'ok' }])
    expect(escaping.warnings.join(' ')).toContain('outside nodes/')
  })
})

describe('helpers', () => {
  it('finds the store entry of a path as the server does', () => {
    expect(storeRoot(`${ROOT}/bin/gather`)).toBe(ROOT)
    expect(storeRoot(ROOT)).toBe(ROOT)
    for (const path of ['/nix/store/', '/nix/store/.links/x', '/usr/bin/x', 'unknown-deriver']) {
      expect(storeRoot(path)).toBeNull()
    }
  })

  it('accepts only plain paths under nodes/', () => {
    expect(isCheckoutPath('nodes/package.nix')).toBe(true)
    for (const path of ['nodes', 'nodes/', '/nodes/x', 'nodes/../x', 'nodes/./x', 'nodes\\x', 'other/x']) {
      expect(isCheckoutPath(path)).toBe(false)
    }
  })

  it('shows bidirectional and control characters as escapes, keeping tabs and newlines', () => {
    expect(showHidden('a\u202Eb\u2066c')).toBe('a\\u202Eb\\u2066c')
    expect(showHidden('x\u0000y\u001Bz\u007F')).toBe('x\\u0000y\\u001Bz\\u007F')
    expect(showHidden('one\ttwo\r\nthree')).toBe('one\ttwo\r\nthree')
    // Ordinary letters and digits pass through, the Arabic letter mark does not.
    expect(showHidden('u61C dumps /bin/square')).toBe('u61C dumps /bin/square')
    expect(showHidden('a\u061Cb')).toBe('a\\u061Cb')
  })

  it('summarizes recorded signature metadata', () => {
    const base = { narSize: null, ca: null, ultimate: null }
    expect(signatureSummary({ ...base, signatures: ['a:1', 'b:2', 'a:3'] })).toBe('signature keys: a, b')
    expect(signatureSummary({ ...base, signatures: [], ca: 'fixed:sha256:x' })).toBe('content-addressed, no signatures recorded')
    expect(signatureSummary({ ...base, signatures: [], ultimate: true })).toBe('marked ultimate, no signatures recorded')
    expect(signatureSummary({ ...base, signatures: [] })).toBe('no signatures recorded')
  })

  it('formats byte counts', () => {
    expect(formatBytes(12)).toBe('12 B')
    expect(formatBytes(4096)).toBe('4.0 KiB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MiB')
  })

  it('explains why a package could not be inspected', () => {
    expect(failureMessage(0, 'x', 'gather')).toContain('No rhysis server answered')
    expect(failureMessage(404, '404: unknown package', 'gather')).toContain('no package "gather" now')
    expect(failureMessage(500, '500: boom', 'gather')).toContain('500: boom')
  })
})
