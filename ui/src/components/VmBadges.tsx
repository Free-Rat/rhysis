/**
 * The one privileged sign used everywhere (card, node list, header, inspector,
 * legend): the word "privileged" with a warning glyph. Containers add the
 * hatched edge with the `privileged-edge` class.
 */
export function PrivilegedBadge() {
  return (
    <span className="topo-chip privileged-chip">
      <span aria-hidden="true">⚠</span>
      privileged
    </span>
  )
}

/** A `vm` value that is not a valid spec (ADR 0010). */
export function InvalidVmBadge() {
  return <span className="topo-chip invalid-vm-chip">invalid VM spec</span>
}
