/**
 * RFC 6901 JSON Pointers as the engine reports them for rejected payloads.
 * Only locating: the viewer never validates payloads itself.
 */

/** Reference tokens of a pointer (`''` is the root: no tokens), or null when malformed. */
export function pointerTokens(pointer: string): string[] | null {
  if (pointer === '') return []
  if (!pointer.startsWith('/')) return null
  const tokens: string[] = []
  for (const raw of pointer.slice(1).split('/')) {
    // `~` may only start `~0` or `~1`.
    if (/~(?![01])/.test(raw)) return null
    tokens.push(raw.replace(/~1/g, '/').replace(/~0/g, '~'))
  }
  return tokens
}

/** A readable location: `the payload itself` for the root, else the pointer. */
export function pointerLabel(pointer: string): string {
  return pointer === '' ? 'the payload itself' : pointer
}
