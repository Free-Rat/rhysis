import { useEffect, useRef, useState } from 'react'
import { showHidden } from '../inspection'

type CopyState = 'idle' | 'copied' | 'failed'

/**
 * A button copying `text` exactly, saying whether it worked. A function is
 * called on click, so text that is costly to make is made only then.
 */
export function CopyButton({ text, label }: { text: string | (() => string); label: string }) {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const show = (next: CopyState) => {
    setState(next)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setState('idle'), 1500)
  }
  const copy = () => {
    if (!navigator.clipboard) return show('failed')
    let value: string
    try {
      value = typeof text === 'function' ? text() : text
    } catch {
      return show('failed')
    }
    navigator.clipboard.writeText(value).then(
      () => show('copied'),
      () => show('failed'),
    )
  }
  return (
    <button type="button" className="icon-button text copy-button" aria-label={`Copy ${label}`} onClick={copy}>
      <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</span>
    </button>
  )
}

/**
 * Text as written, in a scrollable, focusable block. No highlighting: React
 * escapes markup, and bidirectional and control characters are shown as
 * `\uXXXX` so the display cannot be reordered. Copy gives the original text.
 */
export function CodeView({ title, text }: { title: string; text: string }) {
  return (
    <figure className="code-view">
      <figcaption>
        <span className="code-view-title">{showHidden(title)}</span>
        <CopyButton text={text} label={title} />
      </figcaption>
      <pre tabIndex={0} role="region" aria-label={title}>
        {showHidden(text)}
      </pre>
    </figure>
  )
}

/** A path or other identifier as code, with a copy button. */
export function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <span className="copy-line">
      <code className="wrap">{showHidden(text)}</code>
      <CopyButton text={text} label={label} />
    </span>
  )
}
