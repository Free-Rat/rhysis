import { type RunState, payloadErrorsOf } from '../reducer'
import { type Bundle, type JsonValue, type PayloadError } from '../types'
import { JsonBlock } from './JsonBlock'
import { PayloadErrors } from './PayloadErrors'
import { ValueView } from './ValueView'

function Values({
  values,
  title,
  rejections = () => [],
}: {
  values: Record<string, JsonValue>
  title: string
  rejections?: (key: string) => PayloadError[]
}) {
  const entries = Object.entries(values)
  if (entries.length === 0) return null
  return (
    <section className="panel-section">
      <h3>{title}</h3>
      {entries.map(([key, value]) => (
        <div key={key} className="io-row">
          <code>{key}</code>
          <ValueView
            value={value}
            label={`${title.toLowerCase().replace(/s$/, '')} ${key}`}
            rejections={rejections(key)}
          />
        </div>
      ))}
    </section>
  )
}

const endpointOf = (error: PayloadError) => `${error.node}.${error.port}`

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
  const rejected = payloadErrorsOf(run)
  // Run inputs are shown, so their rejections are marked on them; the rest
  // (outputs that never transferred) are listed with their location.
  const onInput = (error: PayloadError) =>
    error.direction === 'input' && Object.prototype.hasOwnProperty.call(run.inputs, endpointOf(error))
  const elsewhere = rejected.filter((error) => !onInput(error))
  return (
    <>
      {runForm ? <section className="panel-section">{runForm}</section> : null}
      <Values title="Outputs" values={outputs} />
      {run.error && rejected.length > 0 ? (
        <details className="more panel-section">
          <summary>Original engine error</summary>
          <JsonBlock value={run.error} className="error-block" />
        </details>
      ) : run.error ? (
        <section className="panel-section">
          <h3>Error</h3>
          <JsonBlock value={run.error} className="error-block" />
        </section>
      ) : null}
      {elsewhere.length > 0 ? (
        <section className="panel-section">
          <h3>Rejected payloads</h3>
          <PayloadErrors
            errors={elsewhere}
            showPort
            note="Schema validation stopped these payloads before transfer."
          />
        </section>
      ) : null}
      <Values
        title="Inputs"
        values={run.inputs}
        rejections={(key) => rejected.filter((error) => onInput(error) && endpointOf(error) === key)}
      />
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
