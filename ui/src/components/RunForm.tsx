import { useMemo, useState } from 'react'
import { type Field, buildFields, collectInputs, defaultRaw, rejectionsFor } from '../form'
import type { Bundle, JsonValue, PayloadError } from '../types'
import { unconnectedInputs } from '../types'
import { PayloadErrors } from './PayloadErrors'
import { ValueView } from './ValueView'

/** Inputs the server refused, and what the engine said was wrong with them. */
export type RunRejection = {
  draft: Record<string, string>
  inputs: Record<string, JsonValue>
  errors: PayloadError[]
}

type Props = {
  bundle: Bundle
  draft: Record<string, string>
  onDraft: (draft: Record<string, string>) => void
  onSubmit: (inputs: Record<string, JsonValue>) => void
  submitting: boolean
  error?: string
  rejection?: RunRejection
}

/** The engine's rejection of a field, shown in place: a tree for structured values. */
function Rejection({ field, value, errors }: { field: Field; value: JsonValue; errors: PayloadError[] }) {
  if (field.kind === 'json' && typeof value === 'object' && value !== null) {
    return <ValueView value={value} label={`rejected input ${field.key}`} rejections={errors} />
  }
  return <PayloadErrors errors={errors} note="The engine rejected this value." />
}

function FieldEditor({
  field,
  raw,
  error,
  rejected,
  onChange,
}: {
  field: Field
  raw: string
  error?: string
  rejected?: { value: JsonValue; errors: PayloadError[] }
  onChange: (raw: string) => void
}) {
  const id = `run-input-${field.key}`
  const typeName = Array.isArray(field.schema?.type)
    ? field.schema?.type.join(' | ')
    : field.schema?.type
  let editor: React.ReactNode
  switch (field.kind) {
    case 'boolean':
      editor = (
        <select id={id} value={raw} onChange={(event) => onChange(event.target.value)}>
          <option value="">—</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      )
      break
    case 'enum':
      editor = (
        <select id={id} value={raw} onChange={(event) => onChange(event.target.value)}>
          <option value="">—</option>
          {(field.schema?.enum ?? []).map((option) => (
            <option key={String(option)} value={String(option)}>
              {String(option)}
            </option>
          ))}
        </select>
      )
      break
    case 'integer':
    case 'number':
      editor = (
        <input
          id={id}
          type="number"
          step={field.kind === 'integer' ? 1 : 'any'}
          value={raw}
          placeholder={field.spec.required ? 'required' : 'optional'}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
    case 'string':
      editor = (
        <input
          id={id}
          type="text"
          value={raw}
          placeholder={field.spec.required ? 'required' : 'optional'}
          onChange={(event) => onChange(event.target.value)}
        />
      )
      break
    default:
      editor = (
        <textarea
          id={id}
          rows={4}
          spellCheck={false}
          value={raw}
          placeholder={field.kind === 'json' ? '{ … } or [ … ] JSON' : 'value'}
          onChange={(event) => onChange(event.target.value)}
        />
      )
  }
  return (
    <div className={`form-field ${error || rejected ? 'has-error' : ''}`}>
      <label htmlFor={id}>
        <code>{field.key}</code>
        <span className={`required-tag ${field.spec.required ? 'required' : 'optional'}`}>
          {field.spec.required ? 'required' : 'optional'}
        </span>
        {typeName ? <span className="muted type-tag">{typeName}</span> : null}
      </label>
      {field.spec.description ? (
        <p className="field-description">{field.spec.description}</p>
      ) : null}
      {editor}
      {error ? <p className="field-error">{error}</p> : null}
      {rejected ? <Rejection field={field} value={rejected.value} errors={rejected.errors} /> : null}
    </div>
  )
}

export function RunForm({ bundle, draft, onDraft, onSubmit, submitting, error, rejection }: Props) {
  const fields = useMemo(
    () => buildFields(bundle, unconnectedInputs(bundle)),
    [bundle],
  )
  const raws = Object.fromEntries(
    fields.map((field) => [field.key, draft[field.key] ?? defaultRaw(field)]),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})

  const handleSubmit = () => {
    const result = collectInputs(fields, raws)
    if (!result.ok) {
      setErrors(result.errors)
      return
    }
    setErrors({})
    onSubmit(result.inputs)
  }

  if (fields.length === 0) {
    return (
      <section className="run-form">
        <h3>run inputs</h3>
        <p className="muted">Every input port is fed by an edge; this graph takes no run inputs.</p>
        <button type="button" className="tool-button primary wide" onClick={() => onSubmit({})} disabled={submitting}>
          {submitting ? 'Starting…' : 'Run graph'}
        </button>
        {error ? <p className="field-error">{error}</p> : null}
      </section>
    )
  }

  return (
    <section className="run-form">
      <h3>run inputs</h3>
      <p className="muted">
        Unconnected input ports become run inputs. Required fields must parse before the run starts.
      </p>
      {fields.map((field) => (
        <FieldEditor
          key={field.key}
          field={field}
          raw={raws[field.key] ?? ''}
          error={errors[field.key]}
          rejected={rejection ? rejectionsFor(field, raws[field.key] ?? '', rejection) : undefined}
          onChange={(raw) => onDraft({ ...draft, [field.key]: raw })}
        />
      ))}
      <button
        type="button"
        className="tool-button primary wide"
        onClick={handleSubmit}
        disabled={submitting}
      >
        {submitting ? 'Starting…' : 'Run graph'}
      </button>
      {error ? <p className="field-error">{error}</p> : null}
    </section>
  )
}
