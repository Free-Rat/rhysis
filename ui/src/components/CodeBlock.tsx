import { useEffect, useMemo, useRef, useState } from 'react'
import { type Language, detectLanguage, highlight } from '../highlight'
import { showBidi } from '../types'
import './CodeBlock.css'

export function CodeBlock({
  text,
  language,
  fileName,
  caption,
  maxHeight = 'min(60vh, 520px)',
  defaultWrap,
}: {
  text: string
  language?: Language
  fileName?: string
  caption?: string
  maxHeight?: number | string
  /** Start with long lines wrapped (data files, where a cut line hides content). */
  defaultWrap?: boolean
}) {
  const lang = language ?? detectLanguage(fileName ?? '', text.split('\n', 1)[0])
  const lines = useMemo(() => {
    const all = highlight(text, lang)
    if (all.length > 1 && all[all.length - 1].length === 0) all.pop()
    return all
  }, [text, lang])
  const [wrap, setWrap] = useState(defaultWrap ?? false)
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const title = fileName ?? caption
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }

  return (
    <div className="code-block">
      <div className="code-header">
        <span className="code-title">{title}</span>
        <button
          type="button"
          className="code-copy"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          Wrap
        </button>
        <button type="button" className="code-copy" onClick={copy} aria-live="polite">
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div
        className="code-scroll"
        role="region"
        aria-label={title ? `Source code: ${title}` : 'Source code'}
        tabIndex={0}
        style={{ maxHeight }}
      >
        <pre className={wrap ? 'code-pre code-wrap' : 'code-pre'}>
          <code>
            {lines.map((tokens, i) => (
              <span className="code-line" key={i}>
                <span className="code-gutter" aria-hidden="true" data-line={i + 1} />
                <span className="code-text">
                  {tokens.map((t, k) => (
                    <span key={k} className={`code-${t.kind}`}>
                      {showBidi(t.text)}
                    </span>
                  ))}
                  {'\n'}
                </span>
              </span>
            ))}
          </code>
        </pre>
      </div>
    </div>
  )
}
