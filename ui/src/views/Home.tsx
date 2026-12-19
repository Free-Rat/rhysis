import { useCallback, useEffect, useRef, useState } from 'react'
import { resolveAssetUrl } from '../router'
import { type Bundle, parseBundle, parseBundleFile, parseJsonBytes } from '../types'
import { Viewer } from './Viewer'

type Props = {
  bundleUrl?: string
}

type Loaded = { bundle: Bundle; title: string }

const DEMOS = [
  {
    title: 'parallel demo',
    detail: 'generator → square/double → gather → condition → figlet/cowsay',
    url: 'examples/parallel.bundle.json',
  },
  {
    title: 'parallel demo + run',
    detail: 'the same graph with a recorded event log to replay',
    url: 'examples/parallel-run.bundle.json',
  },
  {
    title: 'VM spec demo',
    detail: 'checkout → agent → check → report, with node and graph VM specs',
    url: 'examples/vm.bundle.json',
  },
]

export function Home({ bundleUrl }: Props) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [urlText, setUrlText] = useState(bundleUrl ?? '')
  const fileInput = useRef<HTMLInputElement>(null)

  const loadFromUrl = useCallback(async (value: string, label?: string) => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(resolveAssetUrl(value))
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
      const bundle = parseBundle(parseJsonBytes(await response.arrayBuffer(), 'the bundle'))
      setLoaded({ bundle, title: label ?? value })
    } catch (cause) {
      setError(`failed to load bundle: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (bundleUrl) void loadFromUrl(bundleUrl)
  }, [bundleUrl, loadFromUrl])

  const loadFromFile = async (file: File | null) => {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      setLoaded({ bundle: await parseBundleFile(file), title: file.name })
    } catch (cause) {
      setError(`failed to load bundle: ${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setBusy(false)
    }
  }

  if (loaded) {
    return (
      <Viewer
        bundle={loaded.bundle}
        title={loaded.title}
        subtitle={loaded.bundle.hash}
        initialEvents={loaded.bundle.events}
        onOpenOther={() => setLoaded(null)}
        banner={
          loaded.bundle.layout
            ? { kind: 'info', text: `bundle carries positions for ${Object.keys(loaded.bundle.layout).length} nodes` }
            : null
        }
      />
    )
  }

  return (
    <div className="landing">
      <header className="landing-head">
        <h1>
          rhysis <span className="muted">viewer</span>
        </h1>
        <p className="lede">Open a bundle: a graph with its interfaces, optionally with a run, to inspect and replay.</p>
      </header>

      {error ? <div className="banner error">{error}</div> : null}

      <section className="landing-card">
        <h2>demo bundles</h2>
        <div className="demo-row">
          {DEMOS.map((demo) => (
            <button
              key={demo.url}
              type="button"
              className="demo-button"
              disabled={busy}
              onClick={() => void loadFromUrl(demo.url, demo.title)}
            >
              <strong>{demo.title}</strong>
              <span className="muted">{demo.detail}</span>
            </button>
          ))}
        </div>
      </section>

      <div
        className={`drop-zone ${dragOver ? 'drag-over' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragOver(false)
          void loadFromFile(event.dataTransfer.files?.[0] ?? null)
        }}
      >
        <h2>open a bundle file</h2>
        <p className="muted">
          drop a <code>*.bundle.json</code> here, or pick one. An optional{' '}
          <code>&lt;graph&gt;.layout.json</code> sidecar can be applied afterwards from the
          toolbar to override auto-layout.
        </p>
        <button
          type="button"
          className="tool-button primary"
          onClick={() => fileInput.current?.click()}
          disabled={busy}
        >
          {busy ? 'loading…' : 'choose bundle file'}
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(event) => {
            void loadFromFile(event.target.files?.[0] ?? null)
            event.target.value = ''
          }}
        />
      </div>

      <details className="landing-more">
        <summary>More ways to open</summary>
        <section className="landing-card">
          <h2>load from a URL</h2>
          <p className="muted">
            or open the viewer with <code>?bundle=&lt;url&gt;</code> in the address bar.
          </p>
          <div className="url-row">
            <input
              type="text"
              value={urlText}
              placeholder="https://…/graph.bundle.json"
              onChange={(event) => setUrlText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && urlText.trim()) void loadFromUrl(urlText.trim())
              }}
            />
            <button
              type="button"
              className="tool-button primary"
              disabled={busy || !urlText.trim()}
              onClick={() => void loadFromUrl(urlText.trim())}
            >
              open
            </button>
          </div>
        </section>

        <section className="landing-card">
          <h2>server routes</h2>
          <p className="muted">
            served by <code>rhysis-server</code>: <code>/graphs/&#123;id&#125;/view</code> shows a
            pushed graph with a run-input form; <code>/runs/&#123;id&#125;/view</code> streams a live
            run over Server-Sent Events and replays it with the same reducer.
          </p>
        </section>
      </details>
    </div>
  )
}
