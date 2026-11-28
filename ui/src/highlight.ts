export type Language = 'python' | 'nix' | 'json' | 'bash' | 'text'
export type TokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'builtin'
  | 'punct'
  | 'interp'
export interface Token {
  text: string
  kind: TokenKind
}

const PY_KEYWORDS = new Set(
  'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield True False None'.split(
    ' ',
  ),
)
const PY_BUILTINS = new Set(
  'print len range dict list set tuple str int float bool bytes open map filter zip enumerate sorted sum min max any all isinstance type super self cls repr abs iter next input'.split(
    ' ',
  ),
)
const NIX_KEYWORDS = new Set(
  'let in with rec inherit if then else import assert or true false null'.split(' '),
)
const NIX_BUILTINS = new Set(['builtins', 'throw', 'abort', 'toString', 'map', 'derivation'])
const SH_KEYWORDS = new Set(
  'if then else elif fi for while until do done case esac in function select return exit set export local readonly unset trap shift source'.split(
    ' ',
  ),
)
const SH_BUILTINS = new Set(
  'echo printf cd test read mkdir cp mv rm cat chmod ln eval exec printf true false'.split(' '),
)

const IDENT = /[A-Za-z_][\w]*/y
const NIX_IDENT = /[A-Za-z_][\w'-]*/y
const NUMBER = /(?:0[xX][0-9a-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/y
const NIX_PATH = /(?:\.\.?|~)?\/[\w.+\-/]+/y
const SH_VAR = /\$(?:[A-Za-z_]\w*|[0-9?$!#@*-])/y

class Out {
  tokens: Token[] = []
  push(kind: TokenKind, text: string) {
    if (!text) return
    const last = this.tokens[this.tokens.length - 1]
    if (last && last.kind === kind) last.text += text
    else this.tokens.push({ text, kind })
  }
}

function match(re: RegExp, s: string, i: number): string | null {
  re.lastIndex = i
  const m = re.exec(s)
  return m && m[0].length > 0 ? m[0] : null
}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r'
const isDigit = (c: string) => c >= '0' && c <= '9'
const isIdentStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_'

/** End index (exclusive) of a quoted string starting at i. Single-line quotes stop at a newline. */
function scanQuoted(s: string, i: number, q: string, multiline: boolean): number {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === q) return j + 1
    if (c === '\n' && !multiline) return j
    j++
  }
  return s.length
}

function scanPython(s: string, o: Out) {
  let i = 0
  let lineStart = true
  while (i < s.length) {
    const c = s[i]
    if (c === '\n') {
      o.push('plain', c)
      i++
      lineStart = true
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      o.push('plain', c)
      i++
      continue
    }
    const atStart = lineStart
    lineStart = false
    if (c === '#') {
      let j = s.indexOf('\n', i)
      if (j < 0) j = s.length
      o.push('comment', s.slice(i, j))
      i = j
      continue
    }
    if (c === '"' || c === "'") {
      i = pyString(s, i, i, o)
      continue
    }
    if (c === '@' && atStart) {
      const m = match(/@[\w.]*/y, s, i) ?? '@'
      o.push('builtin', m)
      i += m.length
      continue
    }
    if (isIdentStart(c)) {
      const id = match(IDENT, s, i) ?? c
      const next = s[i + id.length]
      if (id.length <= 2 && /^[rRbBfFuU]+$/.test(id) && (next === '"' || next === "'")) {
        i = pyString(s, i + id.length, i, o)
        continue
      }
      o.push(PY_KEYWORDS.has(id) ? 'keyword' : PY_BUILTINS.has(id) ? 'builtin' : 'plain', id)
      i += id.length
      continue
    }
    if (isDigit(c) || (c === '.' && isDigit(s[i + 1] ?? ''))) {
      const n = match(NUMBER, s, i) ?? c
      o.push('number', n)
      i += n.length
      continue
    }
    o.push('punct', c)
    i++
  }
}

function pyString(s: string, q: number, start: number, o: Out): number {
  const quote = s[q]
  const triple = s[q + 1] === quote && s[q + 2] === quote
  let end: number
  if (triple) {
    const close = quote.repeat(3)
    let j = q + 3
    end = s.length
    while (j < s.length) {
      if (s[j] === '\\') {
        j += 2
        continue
      }
      if (s.startsWith(close, j)) {
        end = j + 3
        break
      }
      j++
    }
  } else {
    end = scanQuoted(s, q, quote, false)
  }
  end = Math.min(end, s.length)
  o.push('string', s.slice(start, end))
  return end
}

/**
 * Matching `}` for a `${` at i; returns end (exclusive) or s.length. Braces
 * inside "strings" and comments do not count.
 */
function scanInterp(s: string, i: number): number {
  let depth = 0
  for (let j = i; j < s.length; j++) {
    const c = s[j]
    if (c === '"') {
      // skip to the closing quote, past escapes
      for (j++; j < s.length && s[j] !== '"'; j++) if (s[j] === '\\') j++
    } else if (c === '#') {
      const nl = s.indexOf('\n', j)
      j = nl < 0 ? s.length : nl
    } else if (c === '/' && s[j + 1] === '*') {
      const close = s.indexOf('*/', j + 2)
      j = close < 0 ? s.length : close + 1
    } else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return j + 1
  }
  return s.length
}

function scanNix(s: string, o: Out) {
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (isSpace(c)) {
      o.push('plain', c)
      i++
      continue
    }
    if (c === '#') {
      let j = s.indexOf('\n', i)
      if (j < 0) j = s.length
      o.push('comment', s.slice(i, j))
      i = j
      continue
    }
    if (c === '/' && s[i + 1] === '*') {
      const j = s.indexOf('*/', i + 2)
      const end = j < 0 ? s.length : j + 2
      o.push('comment', s.slice(i, end))
      i = end
      continue
    }
    if (c === '$' && s[i + 1] === '{') {
      const end = scanInterp(s, i + 1)
      o.push('interp', s.slice(i, end))
      i = end
      continue
    }
    if (c === '"') {
      i = nixString(s, i, '"', o)
      continue
    }
    if (c === "'" && s[i + 1] === "'") {
      i = nixString(s, i, "''", o)
      continue
    }
    if (c === '.' || c === '/' || c === '~') {
      const p = match(NIX_PATH, s, i)
      if (p) {
        o.push('string', p)
        i += p.length
        continue
      }
    }
    if (isIdentStart(c)) {
      const id = match(NIX_IDENT, s, i) ?? c
      o.push(NIX_KEYWORDS.has(id) ? 'keyword' : NIX_BUILTINS.has(id) ? 'builtin' : 'plain', id)
      i += id.length
      continue
    }
    if (isDigit(c)) {
      const n = match(NUMBER, s, i) ?? c
      o.push('number', n)
      i += n.length
      continue
    }
    o.push('punct', c)
    i++
  }
}

function nixString(s: string, i: number, delim: string, o: Out): number {
  const dl = delim.length
  let buf = delim
  let j = i + dl
  const flush = () => {
    o.push('string', buf)
    buf = ''
  }
  while (j < s.length) {
    const c = s[j]
    if (delim === '"') {
      if (c === '\\') {
        buf += s.slice(j, j + 2)
        j += 2
        continue
      }
      if (c === '"') {
        buf += c
        j++
        flush()
        return j
      }
    } else {
      if (c === "'" && s[j + 1] === "'") {
        // ''' and ''$ and ''\ are escapes, anything else closes
        if (s[j + 2] === "'" || s[j + 2] === '$' || s[j + 2] === '\\') {
          buf += s.slice(j, j + 3)
          j += 3
          continue
        }
        buf += "''"
        j += 2
        flush()
        return j
      }
    }
    if (c === '$' && s[j + 1] === '{') {
      flush()
      const end = scanInterp(s, j + 1)
      o.push('interp', s.slice(j, end))
      j = end
      continue
    }
    buf += c
    j++
  }
  flush()
  return s.length
}

function scanJson(s: string, o: Out) {
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (isSpace(c)) {
      o.push('plain', c)
      i++
    } else if (c === '"') {
      const end = scanQuoted(s, i, '"', false)
      o.push('string', s.slice(i, end))
      i = end
    } else if (isDigit(c) || (c === '-' && isDigit(s[i + 1] ?? ''))) {
      const n = match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, s, i) ?? c
      o.push('number', n)
      i += n.length
    } else if (isIdentStart(c)) {
      const id = match(IDENT, s, i) ?? c
      o.push(id === 'true' || id === 'false' || id === 'null' ? 'keyword' : 'plain', id)
      i += id.length
    } else {
      o.push('punct', c)
      i++
    }
  }
}

function shDouble(s: string, i: number, o: Out): number {
  let buf = '"'
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === '\\') {
      buf += s.slice(j, j + 2)
      j += 2
      continue
    }
    if (c === '"') {
      o.push('string', buf + '"')
      return j + 1
    }
    if (c === '$') {
      let end = 0
      if (s[j + 1] === '{') {
        const k = s.indexOf('}', j)
        end = k < 0 ? s.length : k + 1
      } else {
        const v = match(SH_VAR, s, j)
        end = v ? j + v.length : 0
      }
      if (end > j) {
        o.push('string', buf)
        buf = ''
        o.push('interp', s.slice(j, end))
        j = end
        continue
      }
    }
    buf += c
    j++
  }
  o.push('string', buf)
  return s.length
}

function scanBash(s: string, o: Out) {
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (isSpace(c)) {
      o.push('plain', c)
      i++
      continue
    }
    const prev = i === 0 ? ' ' : s[i - 1]
    if (c === '#' && (isSpace(prev) || prev === ';' || prev === '|' || prev === '&' || prev === '(')) {
      let j = s.indexOf('\n', i)
      if (j < 0) j = s.length
      o.push('comment', s.slice(i, j))
      i = j
      continue
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      const end = j < 0 ? s.length : j + 1
      o.push('string', s.slice(i, end))
      i = end
      continue
    }
    if (c === '"') {
      i = shDouble(s, i, o)
      continue
    }
    if (c === '$') {
      if (s[i + 1] === '{') {
        const k = s.indexOf('}', i)
        const end = k < 0 ? s.length : k + 1
        o.push('interp', s.slice(i, end))
        i = end
        continue
      }
      const v = match(SH_VAR, s, i)
      if (v) {
        o.push('interp', v)
        i += v.length
        continue
      }
    }
    if (isIdentStart(c)) {
      const id = match(/[A-Za-z_][\w-]*/y, s, i) ?? c
      o.push(SH_KEYWORDS.has(id) ? 'keyword' : SH_BUILTINS.has(id) ? 'builtin' : 'plain', id)
      i += id.length
      continue
    }
    if (isDigit(c)) {
      const n = match(/\d+(?:\.\d+)?/y, s, i) ?? c
      o.push('number', n)
      i += n.length
      continue
    }
    o.push('punct', c)
    i++
  }
}

function splitLines(tokens: Token[]): Token[][] {
  const lines: Token[][] = [[]]
  for (const t of tokens) {
    const parts = t.text.replace(/\r/g, '').split('\n')
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push([])
      if (part) lines[lines.length - 1].push({ text: part, kind: t.kind })
    })
  }
  return lines
}

function plainLines(text: string): Token[][] {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => (l ? [{ text: l, kind: 'plain' as const }] : []))
}

export function highlight(text: string, language: Language): Token[][] {
  try {
    if (language === 'text') return plainLines(text)
    const o = new Out()
    if (language === 'python') scanPython(text, o)
    else if (language === 'nix') scanNix(text, o)
    else if (language === 'json') scanJson(text, o)
    else scanBash(text, o)
    return splitLines(o.tokens)
  } catch {
    return plainLines(text)
  }
}

export function detectLanguage(fileNameOrShebang: string, firstLine?: string): Language {
  const name = (fileNameOrShebang ?? '').trim().toLowerCase()
  const base = name.split('/').pop() ?? name
  if (base.endsWith('.py')) return 'python'
  if (base.endsWith('.nix')) return 'nix'
  if (base.endsWith('.json')) return 'json'
  if (base.endsWith('.sh') || base.endsWith('.bash')) return 'bash'
  for (const candidate of [name, (firstLine ?? '').trim().toLowerCase()]) {
    if (!candidate.startsWith('#!')) continue
    if (/python/.test(candidate)) return 'python'
    if (/(^|[\s/])(ba|z|da|a)?sh(\s|$)/.test(candidate)) return 'bash'
    if (/bash/.test(candidate)) return 'bash'
  }
  return 'text'
}
