import type { RunState } from '../reducer'
import { type Bundle, type JsonValue } from '../types'
import { JsonBlock } from './JsonBlock'
import { ValueView } from './ValueView'

function Values({ values, title }: { values: Record<string, JsonValue>; title: string }) {
  const entries = Object.entries(values)
  if (entries.length === 0) return null
  return (
    <section className="panel-section">
      <h3>{title}</h3>
      {entries.map(([key, value]) => (
        <div key={key} className="io-row">
          <code>{key}</code>
          <ValueView value={value} label={`${title.toLowerCase().replace(/s$/, '')} ${key}`} />
        </div>
      ))}
    </section>
  )
}

/** What the right panel shows while nothing is selected: the run's inputs and outputs. */
export function RunSummary({
  bundle,
  run,
  runForm,
}: {
  bundle: Bundle
  run: RunState
  runForm?: React.ReactNode
}) {
  const outputs: Record<string, JsonValue> = {}
  for (const entry of run.outputs) outputs[entry.port] = entry.data
  return (
    <>
      {runForm ? <section className="panel-section">{runForm}</section> : null}
      <Values title="Outputs" values={outputs} />
      {run.error ? (
        <section className="panel-section">
          <h3>Error</h3>
          <JsonBlock value={run.error} className="error-block" />
        </section>
      ) : null}
      <Values title="Inputs" values={run.inputs} />
      <details className="more panel-section">
        <summary>Graph</summary>
        <p>
          {Object.keys(bundle.graph.nodes).length} nodes · {bundle.graph.edges.length} edges ·{' '}
          {Object.keys(bundle.schemas).length} schemas
        </p>
        <p className="muted mono wrap">{bundle.hash}</p>
      </details>
      <p className="hint">Click a node on the canvas to inspect it.</p>
    </>
  )
}
