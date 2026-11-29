import { useEffect, useState, type ReactNode } from 'react'
import { detectLanguage } from '../highlight'
import {
  type PackageInfo,
  formatBytes,
  signerOf,
  splitStorePath,
} from '../packageInfo'
import type { RunState } from '../reducer'
import { type Bundle, type JsonValue, edgeId, endpointId, isInvalidVm } from '../types'
import { vmSize } from '../vm'
import { usePackageState } from '../usePackageInfo'
import { CodeBlock } from './CodeBlock'
import { JsonBlock, formatTimestamp } from './JsonBlock'
import { schemaForEndpoint } from '../portSchema'
import { ValueView } from './ValueView'
import { SchemaView } from './SchemaView'
import './NodeInspector.css'

type Tab = 'overview' | 'interface' | 'source' | 'definition' | 'run'

const TAB_LABELS: Record<Tab, string> = {
  overview: 'Overview',
  interface: 'Interface',
  source: 'Source',
  definition: 'Definition',
  run: 'Run',
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** A store path with its `/nix/store/<hash>-` prefix dimmed, so the name stands out. */
function PathText({ path }: { path: string }) {
  const match = /^\/nix\/store\/([0-9a-z]{32})-(.*)$/.exec(path)
  if (!match) return <>{path}</>
  // The hash is shortened for reading; the title and the Copy button carry the full path.
  return (
    <>
      <span className="path-dim">/nix/store/{match[1].slice(0, 8)}…-</span>
      {match[2]}
    </>
  )
}

function CopyLine({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="copy-line">
      <code title={text}>
        <PathText path={text} />
      </code>
      <button
        type="button"
        className="icon-button text"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          })
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

function StorePath({ path }: { path: string }) {
  const parts = splitStorePath(path)
  if (!parts) return <code title={path}>{path}</code>
  return (
    <span className="store-path" title={path}>
      <span className="store-name">{parts.name}</span>
      <span className="store-hash">{parts.hash.slice(0, 8)}</span>
    </span>
  )
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

/** What the node can reach, stated from what is declared and what the engine enforces today. */
function Permissions({ bundle, nodeId }: { bundle: Bundle; nodeId: string }) {
  const vm = bundle.nodes[nodeId]?.vm
  return (
    <section className="ni-section">
      <h4>Permissions</h4>
      <dl className="facts">
        <dt>isolation</dt>
        {vm && !isInvalidVm(vm) ? (
          <dd className="warn">
            requests a VM, {vmSize(vm)}: network <code>{vm.network}</code>,{' '}
            {vm.roles.length === 0 ? 'no roles' : `role ${vm.roles.join(', ')}`}
            {vm.workspace ? ', the run workspace' : ''}. Not enforced: this engine runs the
            node on the host as its own user, with that user&apos;s network and filesystem access
          </dd>
        ) : vm ? (
          <dd className="warn">a VM is declared but its spec is invalid</dd>
        ) : (
          <dd className="warn">
            none declared: runs on the host as the engine&apos;s user, with that user&apos;s
            network and filesystem access
          </dd>
        )}
        <dt>environment</dt>
        <dd className="warn">the engine&apos;s whole environment, not restricted</dd>
      </dl>
    </section>
  )
}

function Overview({
  bundle,
  nodeId,
  info,
  loading,
  otherBuild,
  vm,
}: {
  bundle: Bundle
  nodeId: string
  info: PackageInfo | null
  loading: boolean
  /** The hash of the server's build when it is not the one this graph uses. */
  otherBuild: string | null
  vm: ReactNode
}) {
  const node = bundle.nodes[nodeId]
  if (!node) return null
  const iface = node.interface
  const signed = info?.pathInfo ? info.pathInfo.signatures.map(signerOf) : []
  return (
    <>
      {iface.description ? (
        <>
          <p className="description">{iface.description}</p>
          <p className="muted small">Declared by the node, not verified.</p>
        </>
      ) : null}

      <section className="ni-section">
        <h4>Command</h4>
        {info ? (
          <>
            <p className="muted small">
              From the server's current catalog. A run started with an older build of this
              package is not told apart here (TODO #39).
            </p>
            <CopyLine text={info.executable} label="command" />
            <dl className="facts">
              <dt>protocol</dt>
              <dd
                title={`${iface.execution}: started with no arguments, reads JSON Lines on stdin, answers on stdout, logs on stderr`}
              >
                {iface.execution}, JSON Lines on stdin and stdout
              </dd>
              <dt>arguments</dt>
              <dd>none</dd>
              {info.interpreter ? (
                <>
                  <dt>interpreter</dt>
                  {info.interpreter.startsWith("/nix/store/") ? (
                    <dd>
                      <StorePath path={info.interpreter} />
                    </dd>
                  ) : (
                    <dd className="warn">
                      <code>{info.interpreter}</code>: not pinned, resolved from PATH when it runs
                    </dd>
                  )}
                </>
              ) : null}
            </dl>
          </>
        ) : (
          <p className={otherBuild ? 'warn' : 'muted'}>
            {loading
              ? 'Loading the package…'
              : otherBuild
                ? `The server has a different build of ${node.package} (hash ${otherBuild === 'none' ? 'not given' : otherBuild.slice(0, 12)}) than this graph was recorded with, so its command, source and definition are not shown.`
                : 'Command, source and definition need the rhysis server.'}
          </p>
        )}
      </section>

      <Permissions bundle={bundle} nodeId={nodeId} />

      <section className="ni-section">
        <h4>Package</h4>
        <dl className="facts">
          <dt>name</dt>
          <dd>
            <code>{node.package}</code>
          </dd>
          <dt>hash</dt>
          <dd>
            <code title={node.hash.startsWith("local-") ? "SHA-256 of the executable and interface.json when the server started" : node.hash}>
              {node.hash.slice(0, 12)}
            </code>
          </dd>
          {info && !info.storePath ? (
            <>
              <dt>origin</dt>
              <dd className="warn">
                local file, not a Nix store path: not pinned, not signed; it can change between runs
              </dd>
            </>
          ) : info && !info.pathInfo ? (
            <>
              <dt>trust</dt>
              <dd className="warn">a Nix store path; the server could not read its signatures</dd>
            </>
          ) : null}
          {info?.pathInfo ? (
            <>
              <dt>size</dt>
              <dd>{info.pathInfo.narSize !== null ? formatBytes(info.pathInfo.narSize) : 'unknown'}</dd>
              <dt>trust</dt>
              <dd className={signed.length === 0 ? 'warn' : undefined}>
                {signed.length > 0
                  ? `signed by ${signed.join(', ')}`
                  : info.pathInfo.contentAddressed
                    ? 'content-addressed, not signed'
                    : info.pathInfo.ultimate
                      ? 'built on this machine, not signed'
                      : 'not signed'}
              </dd>
            </>
          ) : null}
        </dl>
      </section>

      {info && (info.references.length > 0 || info.referencesNote) ? (
        <section className="ni-section">
          <h4>Depends on</h4>
          <ul className="ref-list">
            {info.references.map((reference) => (
              <li key={reference}>
                <StorePath path={reference} />
              </li>
            ))}
          </ul>
          <p className="muted small">
            Direct references of this package, not its whole closure.
            {info.referencesNote ? ` ${info.referencesNote}.` : ''}
          </p>
        </section>
      ) : null}

      {vm}
    </>
  )
}

function InterfaceTab({ bundle, nodeId }: { bundle: Bundle; nodeId: string }) {
  const iface = bundle.nodes[nodeId]?.interface
  if (!iface) return null
  const side = (title: string, ports: typeof iface.inputs) => {
    const entries = Object.entries(ports)
    return (
      <section className="ni-section">
        <h4>{title}</h4>
        {entries.length === 0 ? <p className="muted">none</p> : null}
        {entries.map(([name, spec]) => (
          <article key={name} className="port-card">
            <header>
              <strong>{name}</strong>
              <span className={`mark ${spec.required ? 'required' : 'optional'}`}>
                {spec.required ? 'required' : 'optional'}
              </span>
            </header>
            {spec.description ? <p className="description">{spec.description}</p> : null}
            <SchemaView schema={bundle.schemas[spec.schema]} name={basename(spec.schema)} />
          </article>
        ))}
      </section>
    )
  }
  return (
    <>
      {side('Inputs', iface.inputs)}
      {side('Outputs', iface.outputs)}
    </>
  )
}

function SourceTab({ info }: { info: PackageInfo }) {
  const source = info.source
  if (source.kind === 'text') {
    const first = source.text.split('\n', 1)[0] ?? ''
    return (
      <CodeBlock
        text={source.text}
        language={detectLanguage(info.executable, first)}
        fileName={`${basename(info.executable)} · ${source.text.replace(/\n$/, "").split("\n").length} lines`}
        caption={info.executable}
      />
    )
  }
  if (source.kind === 'binary') {
    return (
      <p className="muted">
        A compiled program ({formatBytes(source.bytes)}). There is no source to show; review the
        package&apos;s definition instead.
      </p>
    )
  }
  if (source.kind === 'too-large') {
    return <p className="muted">The executable is too large to show here.</p>
  }
  return <p className="muted">The executable could not be read: {source.message}</p>
}

function DefinitionTab({ info }: { info: PackageInfo }) {
  const { definition, derivation } = info
  return (
    <>
      {definition ? (
        <>
          <CodeBlock
            text={definition.text}
            language={definition.kind === 'nix' ? 'nix' : 'json'}
            fileName={`${basename(definition.path)} · ${definition.text.replace(/\n$/, "").split("\n").length} lines`}
            defaultWrap={definition.kind === "interface-json"}
            caption={definition.kind === "interface-json" ? `${definition.path} · local node, no Nix definition` : definition.path}
          />
          {definition.related.map((file) => (
            <details key={file.path} className="more recipe">
              <summary>Imported builder: {file.path}</summary>
              <CodeBlock
                text={file.text}
                language="nix"
                fileName={basename(file.path)}
                caption={file.path}
              />
            </details>
          ))}
          <p className="muted small">
            Read from the server&apos;s checkout, not from the build: it can differ from what built
            this package. The derivation below is the build&apos;s own record.
          </p>
        </>
      ) : (
        <p className="muted">
          The Nix file that defines this node was not found next to the server. It is looked up as
          nodes/&lt;name&gt;/default.nix under RHYSIS_ROOT or the working directory.
        </p>
      )}
      {derivation ? (
        <section className="ni-section">
          <h4>Derivation</h4>
          <dl className="facts">
            <dt>drv</dt>
            <dd>
              <code className="wrap" title={derivation.drv}>
                <PathText path={derivation.drv} />
              </code>
            </dd>
            {derivation.system ? (
              <>
                <dt>system</dt>
                <dd>
                  <code>{derivation.system}</code>
                </dd>
              </>
            ) : null}
          </dl>
          {derivation.inputs.length > 0 ? (
            <>
              <h4>Built from</h4>
              <ul className="ref-list">
                {derivation.inputs.map((input) => (
                  <li key={input}>
                    <StorePath path={input.replace(/\.drv$/, '')} />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {derivation.sources.length > 0 ? (
            <>
              <h4>Source files</h4>
              <ul className="ref-list">
                {derivation.sources.map((source) => (
                  <li key={source}>
                    <StorePath path={source} />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <details className="more">
            <summary>Builder and environment</summary>
            <dl className="facts">
              {derivation.builder ? (
                <>
                  <dt>builder</dt>
                  <dd>
                    <code className="wrap">{derivation.builder}</code>
                  </dd>
                </>
              ) : null}
              {derivation.args.length > 0 ? (
                <>
                  <dt>args</dt>
                  <dd>
                    {derivation.args.map((arg) => (
                      <div key={arg}>
                        <code className="wrap">{arg}</code>
                      </div>
                    ))}
                  </dd>
                </>
              ) : null}
              {derivation.env.length > 0 ? (
                <>
                  <dt>env</dt>
                  <dd className="env-names">{derivation.env.join(' · ')}</dd>
                </>
              ) : null}
            </dl>
          </details>
        </section>
      ) : null}
    </>
  )
}

function lastPayload(list: { data: JsonValue }[] | undefined): JsonValue | undefined {
  return list && list.length > 0 ? list[list.length - 1].data : undefined
}

function RunTab({ bundle, run, nodeId }: { bundle: Bundle; run: RunState; nodeId: string }) {
  const node = bundle.nodes[nodeId]
  const state = run.nodes[nodeId]
  if (!node) return null
  const rows: { key: string; label: string; value: JsonValue; schema?: unknown }[] = []
  const silent: string[] = []
  for (const name of Object.keys(node.interface.inputs)) {
    // An input nothing is wired to is a run input: its value is in the run record.
    const received = lastPayload(run.transfers[`${nodeId}.${name}`])
    const value = received !== undefined ? received : run.inputs[`${nodeId}.${name}`]
    if (value !== undefined) rows.push({ key: `in-${name}`, label: `in · ${name}`, value, schema: schemaForEndpoint(bundle, `${nodeId}.${name}`, 'input') })
  }
  for (const name of Object.keys(node.interface.outputs)) {
    let sent = false
    for (const edge of bundle.graph.edges) {
      if (endpointId(edge.from) !== `${nodeId}.${name}`) continue
      const value = lastPayload(run.transfers[edgeId(edge)])
      if (value !== undefined) {
        rows.push({ key: `out-${name}`, label: `out · ${name}`, value, schema: schemaForEndpoint(bundle, `${nodeId}.${name}`, 'output') })
        sent = true
        break
      }
    }
    if (!sent) {
      // A port nothing is wired to is a graph output: its value is in the run outputs.
      const terminal = run.outputs.find((output) => output.port === `${nodeId}.${name}`)
      if (terminal) rows.push({ key: `out-${name}`, label: `out · ${name}`, value: terminal.data, schema: schemaForEndpoint(bundle, `${nodeId}.${name}`, 'output') })
      else silent.push(name)
    }
  }
  if (!state || state.status === 'pending') {
    return <p className="muted">This node has not run{run.cursor === 0 ? ' yet' : ''}.</p>
  }
  const duration =
    state.startedAt !== undefined && state.finishedAt !== undefined
      ? formatDuration(state.finishedAt - state.startedAt)
      : null
  return (
    <>
      <dl className="facts">
        <dt>status</dt>
        <dd>
          <span className={`status-chip status-${state.status}`}>{state.status}</span>
        </dd>
        {state.startedAt !== undefined ? (
          <>
            <dt>started</dt>
            <dd>{formatTimestamp(state.startedAt)}</dd>
          </>
        ) : null}
        {duration ? (
          <>
            <dt>took</dt>
            <dd>{duration}</dd>
          </>
        ) : null}
        {state.exitCode !== undefined && state.exitCode !== null ? (
          <>
            <dt>exit code</dt>
            <dd>{state.exitCode}</dd>
          </>
        ) : null}
        {state.reason ? (
          <>
            <dt>skipped</dt>
            <dd>{state.reason}</dd>
          </>
        ) : null}
      </dl>
      {state.error ? (
        <section className="ni-section">
          <h4>Error</h4>
          <JsonBlock value={state.error} className="error-block" />
        </section>
      ) : null}
      <section className="ni-section">
        <h4>Values</h4>
        {rows.map((row) => (
          <div key={row.key} className="io-row">
            <code>{row.label}</code>
            <ValueView value={row.value} label={row.label} schema={row.schema} />
          </div>
        ))}
        {silent.length > 0 && state.status !== 'skipped' ? (
          <p className="muted small">No output on: {silent.join(', ')}.</p>
        ) : null}
      </section>
      <section className="ni-section">
        <h4>Log (stderr)</h4>
        {state.logs.length > 0 ? (
          <div className="log-lines">
            {state.logs.map((line, index) => (
              <div key={index} className="log-line">
                {line}
              </div>
            ))}
          </div>
        ) : (
          <p className="muted small">The node wrote nothing to stderr.</p>
        )}
      </section>
    </>
  )
}

export function NodeInspector({
  bundle,
  run,
  nodeId,
  vm,
  onWide,
}: {
  bundle: Bundle
  run: RunState
  nodeId: string
  vm: ReactNode
  /** Source and definition read better wide; the panel widens when they open. */
  onWide: (wide: boolean) => void
}) {
  const node = bundle.nodes[nodeId]
  const loaded = usePackageState(node?.package)
  const fetched = loaded.status === 'ready' ? loaded.info : null
  // The server serves its current build of the package; a graph recorded against
  // another build must not be shown that build's command and source.
  // Only an explicit match of name and a non-empty hash shows the server's build.
  const sameBuild =
    fetched !== null &&
    node !== undefined &&
    fetched.name === node.package &&
    fetched.hash !== '' &&
    fetched.hash === node.hash
  const otherBuild = fetched && !sameBuild ? fetched.hash || 'none' : null
  const info = sameBuild ? fetched : null
  const [chosen, setChosen] = useState<Tab>('overview')

  const available: Tab[] = ['overview', 'interface']
  if (info) available.push('source')
  if (info && (info.definition || info.derivation)) available.push('definition')
  available.push('run')
  const tab = available.includes(chosen) ? chosen : 'overview'

  useEffect(() => {
    if (tab === 'source' || tab === 'definition') onWide(true)
  }, [tab, onWide])

  if (!node) {
    return (
      <p className="muted">
        Unknown node <code>{nodeId}</code>: no bundle entry.
      </p>
    )
  }

  const choose = (next: Tab) => {
    setChosen(next)
    if (next === 'source' || next === 'definition') onWide(true)
  }
  const onKey = (event: React.KeyboardEvent) => {
    const index = available.indexOf(tab)
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!delta) return
    event.preventDefault()
    const next = available[(index + delta + available.length) % available.length]
    choose(next)
    requestAnimationFrame(() => document.getElementById(`tab-${next}`)?.focus())
  }

  return (
    <div className="node-inspector">
      <div className="tabs" role="tablist" aria-label="Node" onKeyDown={onKey}>
        {available.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`tab-${name}`}
            aria-selected={tab === name}
            aria-controls="tabpanel"
            tabIndex={tab === name ? 0 : -1}
            className={`tab ${tab === name ? 'active' : ''}`}
            onClick={() => choose(name)}
          >
            {TAB_LABELS[name]}
          </button>
        ))}
      </div>
      <div id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="tab-body">
        {tab === 'overview' ? (
          <Overview
            bundle={bundle}
            nodeId={nodeId}
            info={info}
            loading={loaded.status === 'loading'}
            otherBuild={otherBuild}
            vm={vm}
          />
        ) : null}
        {tab === 'interface' ? <InterfaceTab bundle={bundle} nodeId={nodeId} /> : null}
        {tab === 'source' && info ? <SourceTab info={info} /> : null}
        {tab === 'definition' && info ? <DefinitionTab info={info} /> : null}
        {tab === 'run' ? <RunTab bundle={bundle} run={run} nodeId={nodeId} /> : null}
      </div>
    </div>
  )
}
