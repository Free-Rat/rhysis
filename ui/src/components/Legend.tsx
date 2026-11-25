import { useState } from 'react'
import { PrivilegedBadge } from './VmBadges'

export function Legend({ vm }: { vm: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="legend-wrap">
      <button
        type="button"
        className="icon-button"
        aria-expanded={open}
        aria-label="Legend"
        title="Legend"
        onClick={() => setOpen((value) => !value)}
      >
        ?
      </button>
      {open ? (
        <ul className="legend-pop">
          <li>
            <span className="port-marker filled" /> required port
          </li>
          <li>
            <span className="port-marker hollow" /> optional port
          </li>
          <li>
            <span className="topo-chip join">join</span> waits for all required inputs
          </li>
          <li>
            <span className="topo-chip branch">branch</span> picks one of several outputs
          </li>
          {vm ? (
            <>
              <li>
                <span className="topo-chip vm-badge">VM</span> declares a VM spec
              </li>
              <li>
                <PrivilegedBadge /> may get a role or network (or the spec is invalid)
              </li>
            </>
          ) : null}
        </ul>
      ) : null}
    </div>
  )
}
