import { describe, expect, it } from 'vitest'
import { type Token, detectLanguage, highlight } from './highlight'

const MAIN_PY = `import json
import subprocess
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
text = subprocess.run(
    ["@figlet@"], input=f'{inputs["value"]["value"]}\\n', text=True,
    stdout=subprocess.PIPE, check=True,
).stdout
print(json.dumps({"port": "text", "data": text}), flush=True)
`

const DEFAULT_NIX = `{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "figlet-node";
  directory = ./.;
  label = "Figlet";
  description = "Renders a number record's value as large figlet ASCII-art lettering.";
  category = "render";
  inputs.value = {
    schema = "\${schemas.number-record}";
    description = "The record whose value is rendered.";
  };
  outputs.text = {
    schema = "\${schemas.text}";
    description = "The figlet lettering as plain text.";
  };
  replacements.figlet = "\${pkgs.figlet}/bin/figlet";
}
`

const PACKAGE_NIX = `{ pkgs }:
# label, description and category (and a port's description) are presentation
# metadata for agents and the UI palette; the engine ignores them.
{ name, directory, inputs, outputs, replacements ? {}
, label ? null, description ? null, category ? null }:
let
  interface = pkgs.writeText "\${name}-interface.json" (builtins.toJSON ({
    protocol = 1;
    execution = "one-shot";
    inherit inputs outputs;
  } // pkgs.lib.filterAttrs (_: value: value != null) { inherit label description category; }));
in
pkgs.runCommand name { meta.mainProgram = name; } ''
  mkdir -p "$out/bin" "$out/share/rhysis"
  printf '%s\\n' '#!\${pkgs.python3}/bin/python3' > "$out/bin/\${name}"
  cat \${pkgs.replaceVars (directory + /main.py) replacements} >> "$out/bin/\${name}"
  chmod +x "$out/bin/\${name}"
  cp \${interface} "$out/share/rhysis/interface.json"
''
`

const roundTrip = (text: string, language: Parameters<typeof highlight>[1]) =>
  highlight(text, language)
    .map((line) => line.map((t) => t.text).join(''))
    .join('\n')

const kinds = (line: Token[]) => line.map((t) => `${t.kind}:${t.text}`)

describe('highlight round trip', () => {
  it('reproduces realistic samples exactly', () => {
    expect(roundTrip(MAIN_PY, 'python')).toBe(MAIN_PY)
    expect(roundTrip(DEFAULT_NIX, 'nix')).toBe(DEFAULT_NIX)
    expect(roundTrip(PACKAGE_NIX, 'nix')).toBe(PACKAGE_NIX)
  })

  it('keeps carriage returns out of tokens', () => {
    const lines = highlight('a = 1\r\nb = 2\r\n', 'python')
    expect(lines.length).toBe(3)
    expect(lines.flat().some((t) => t.text.includes('\r'))).toBe(false)
  })

  it('round-trips every language on odd input', () => {
    const odd = `"a \\" 'b\n''x \${y\n/* z\n$\${ { ( """q\n\u0000 \t é`
    for (const lang of ['python', 'nix', 'json', 'bash', 'text'] as const) {
      expect(roundTrip(odd, lang)).toBe(odd)
    }
    expect(highlight('', 'python')).toEqual([[]])
  })
})

describe('python', () => {
  it('classifies comments, keywords, builtins, numbers, strings', () => {
    const [line] = highlight('for x in range(10): # hi', 'python')
    expect(kinds(line)).toContain('keyword:for')
    expect(kinds(line)).toContain('builtin:range')
    expect(kinds(line)).toContain('number:10')
    expect(kinds(line)).toContain('comment:# hi')
  })

  it('treats f-string prefixes and decorators', () => {
    const lines = highlight("@app.get\nx = f'a{b}'", 'python')
    expect(lines[0][0]).toEqual({ text: '@app.get', kind: 'builtin' })
    expect(lines[1].at(-1)).toEqual({ text: "f'a{b}'", kind: 'string' })
  })

  it('spans triple-quoted strings across lines', () => {
    const lines = highlight('x = """a\n# not comment\nb"""\ny = 1', 'python')
    expect(lines[1]).toEqual([{ text: '# not comment', kind: 'string' }])
    expect(lines[2][0]).toEqual({ text: 'b"""', kind: 'string' })
    expect(kinds(lines[3])).toContain('number:1')
  })

  it('stops an unterminated single-quoted string at the line end', () => {
    const lines = highlight("x = 'abc\ny = 2", 'python')
    expect(lines[0].at(-1)).toEqual({ text: "'abc", kind: 'string' })
    expect(kinds(lines[1])).toContain('number:2')
  })

  it('runs an unterminated triple string to the end', () => {
    const lines = highlight('x = """abc\ndef', 'python')
    expect(lines[1]).toEqual([{ text: 'def', kind: 'string' }])
  })
})

describe('nix', () => {
  it('marks interpolation inside strings and comments', () => {
    const [line] = highlight('a = "x${b.c}y"; # c', 'nix')
    expect(kinds(line)).toContain('interp:${b.c}')
    expect(kinds(line)).toContain('comment:# c')
  })

  it('ends an interpolation at its own brace, not one inside a string', () => {
    const [line] = highlight('a = "${f "}" { x = 1; }} z"', 'nix')
    expect(kinds(line)).toContain('interp:${f "}" { x = 1; }}')
  })

  it('handles multi-line double-apostrophe strings and escapes', () => {
    const lines = highlight("x = ''\n  # no\n  ''${lit} ${real}\n'';\ny = 1", 'nix')
    expect(lines[1]).toEqual([{ text: '  # no', kind: 'string' }])
    expect(kinds(lines[2])).toContain('interp:${real}')
    expect(kinds(lines[2]).some((k) => k.startsWith('interp:${lit}'))).toBe(false)
    expect(kinds(lines[4])).toContain('number:1')
  })

  it('handles block comments, keywords and paths', () => {
    const lines = highlight('let /* a\nb */ x = ./foo/bar.nix; in x', 'nix')
    expect(lines[0][2].kind).toBe('comment')
    expect(lines[1][0]).toEqual({ text: 'b */', kind: 'comment' })
    expect(kinds(lines[1])).toContain('string:./foo/bar.nix')
    expect(kinds(lines[1])).toContain('keyword:in')
  })

  it('tolerates unterminated strings and interpolation', () => {
    expect(roundTrip('x = "abc ${foo', 'nix')).toBe('x = "abc ${foo')
    expect(roundTrip("x = ''abc", 'nix')).toBe("x = ''abc")
  })
})

describe('json and bash', () => {
  it('colours json values', () => {
    const [line] = highlight('{"a": [1, -2.5e3, true, null]}', 'json')
    expect(kinds(line)).toContain('string:"a"')
    expect(kinds(line)).toContain('number:-2.5e3')
    expect(kinds(line)).toContain('keyword:true')
    expect(kinds(line)).toContain('keyword:null')
  })

  it('colours bash variables, quotes and comments', () => {
    const [line] = highlight('if [ -n "$x/${y}" ]; then echo $HOME # hi', 'bash')
    expect(kinds(line)).toContain('keyword:if')
    expect(kinds(line)).toContain('interp:$x')
    expect(kinds(line)).toContain('interp:${y}')
    expect(kinds(line)).toContain('interp:$HOME')
    expect(kinds(line)).toContain('comment:# hi')
    expect(kinds(highlight('echo $#', 'bash')[0])).toContain('interp:$#')
  })
})

describe('performance', () => {
  it('highlights 5,000 lines quickly in every language', () => {
    const line = 'let x = "abc ${y}" # c 123 \'q\' """ ${ { '
    const text = Array.from({ length: 5000 }, () => line).join('\n')
    const start = performance.now()
    for (const lang of ['python', 'nix', 'json', 'bash'] as const) {
      expect(highlight(text, lang).length).toBe(5000)
    }
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('detectLanguage', () => {
  it('uses file extensions', () => {
    expect(detectLanguage('main.py')).toBe('python')
    expect(detectLanguage('nodes/x/default.nix')).toBe('nix')
    expect(detectLanguage('interface.json')).toBe('json')
    expect(detectLanguage('run.sh')).toBe('bash')
    expect(detectLanguage('README')).toBe('text')
  })

  it('uses shebangs', () => {
    expect(detectLanguage('', '#!/nix/store/abc-python3-3.12/bin/python3')).toBe('python')
    expect(detectLanguage('', '#!/usr/bin/env python3')).toBe('python')
    expect(detectLanguage('', '#!/bin/sh')).toBe('bash')
    expect(detectLanguage('', '#!/nix/store/x-bash-5/bin/bash')).toBe('bash')
    expect(detectLanguage('#!/usr/bin/env bash')).toBe('bash')
    expect(detectLanguage('', 'hello')).toBe('text')
  })

  it('prefers the file name over the shebang', () => {
    expect(detectLanguage('x.nix', '#!/bin/sh')).toBe('nix')
  })
})
