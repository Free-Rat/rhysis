import { useMemo, useState } from 'react'
import { type Field, buildFields, collectInputs, defaultRaw } from '../form'
import type { Bundle, JsonValue } from '../types'
import { unconnectedInputs } from '../types'

type Props = {
  bundle: Bundle
  onSubmit: (inputs: Record<string, JsonValue>) => void
  submitting: boolean
  error?: string
  /** The inputs as typed so far, kept by the page: the form unmounts while a node is inspected. */
  draft?: Record<string, string>
  onDraft?: (raws: Record<string, string>) => void
}

function FieldEditor({
  field,
  raw,
  error,
  onChange,
}: {
  field: Field
  raw: string
  error?: string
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
    <div className={`form-field ${error ? 'has-error' : ''}`}>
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
    </div>
  )
}

export function RunForm({ bundle, onSubmit, submitting, error, draft, onDraft }: Props) {
  const fields = useMemo(
    () => buildFields(bundle, unconnectedInputs(bundle)),
    [bundle],
  )
  const [raws, setRaws] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const field of fields) initial[field.key] = draft?.[field.key] ?? defaultRaw(field)
    return initial
  })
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
          onChange={(raw) => {
            const next = { ...raws, [field.key]: raw }
            setRaws(next)
            onDraft?.(next)
          }}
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
