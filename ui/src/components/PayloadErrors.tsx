import { showHidden } from '../inspection'
import { pointerLabel } from '../pointer'
import type { PayloadError } from '../types'

/**
 * Payloads the engine rejected, each with its location and reason as the
 * engine reported them. `showPort` adds the node and port for lists that are
 * not already about one port.
 */
export function PayloadErrors({
  errors,
  showPort = false,
  note,
}: {
  errors: PayloadError[]
  showPort?: boolean
  note?: string
}) {
  if (errors.length === 0) return null
  return (
    <div className="payload-errors" role="group" aria-label="rejected payloads">
      {note ? <p className="muted payload-errors-note">{note}</p> : null}
      <ul>
        {errors.map((error, index) => (
          <li key={index} className="payload-error">
            <div className="payload-error-where">
              {showPort ? (
                <>
                  {error.direction} <code>{showHidden(error.node)}.{showHidden(error.port)}</code>
                  {' · '}
                </>
              ) : null}
              at <code className="payload-error-pointer">{showHidden(pointerLabel(error.pointer))}</code>
            </div>
            <div className="payload-error-reason">{showHidden(error.reason)}</div>
            <div className="muted payload-error-schema">
              schema <code className="wrap">{showHidden(error.schema)}</code>
              {error.keyword ? (
                <>
                  {' · keyword '}
                  <code className="wrap">{showHidden(error.keyword)}</code>
                </>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
