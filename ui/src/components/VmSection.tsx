import { Fragment } from 'react'
import { type InvalidVmSpec, type VmDeclaration, type VmSpec, isInvalidVm } from '../types'
import { isPrivileged, previewJson, privilegeReasons, vmFacts, vmSummaryLine } from '../vm'
import { InvalidVmBadge, PrivilegedBadge } from './VmBadges'

/**
 * A VM spec (ADR 0010) with every field in the ADR's order. A privileged spec
 * (a role, or a network other than `none`) is labelled in words, not only
 * marked by colour.
 */
export function VmSection({
  vm,
  title,
  headingId,
}: {
  vm: VmDeclaration
  title: string
  headingId?: string
}) {
  const privileged = isPrivileged(vm)
  return (
    <div className={`vm-section ${privileged ? 'privileged privileged-edge' : 'plain'}`}>
      <h4 id={headingId} tabIndex={headingId ? -1 : undefined}>
        {title}{' '}
        {privileged ? <PrivilegedBadge /> : <span className="topo-chip">no roles, no network</span>}
        {isInvalidVm(vm) ? <> <InvalidVmBadge /></> : null}
      </h4>
      {isInvalidVm(vm) ? (
        <p className="privileged-note">Marked privileged because the VM spec is invalid.</p>
      ) : privileged ? (
        <p className="privileged-note">May be given {privilegeReasons(vm).join(' and ')}.</p>
      ) : null}
      {isInvalidVm(vm) ? (
        <InvalidVmDetail vm={vm} />
      ) : (
        <>
          <p className="vm-summary">{vmSummaryLine(vm)}</p>
          <details className="vm-more">
            <summary>All fields</summary>
            <VmFacts spec={vm} />
          </details>
        </>
      )}
    </div>
  )
}

function InvalidVmDetail({ vm }: { vm: InvalidVmSpec }) {
  return (
    <>
      <p className="invalid-vm-note">
        This <code>vm</code> is not a valid VM spec, so no values are shown as if it were:
      </p>
      <ul className="invalid-vm-problems">
        {vm.problems.map((problem, index) => (
          <li key={index}>{problem}</li>
        ))}
      </ul>
      <h4>as parsed</h4>
      <pre className="json-block vm-raw">{previewJson(vm.raw ?? null)}</pre>
    </>
  )
}

function VmFacts({ spec }: { spec: VmSpec }) {
  return (
    <dl className="facts vm-facts">
      {vmFacts(spec).map((fact) => (
        <Fragment key={fact.field}>
          <dt>
            {fact.label}
            {fact.label !== fact.field && !fact.field.startsWith(fact.label) ? (
              <span className="vm-wire-name">{fact.field}</span>
            ) : null}
          </dt>
          <dd>
            {fact.list !== undefined ? (
              fact.list.length === 0 ? (
                <span className="muted">{fact.empty ?? 'empty'}</span>
              ) : (
                <ul className="vm-list">
                  {fact.list.map((item, index) => (
                    <li key={`${index}-${item}`}>
                      {fact.code ? <code className="wrap">{item}</code> : item}
                    </li>
                  ))}
                </ul>
              )
            ) : fact.code ? (
              <code className="wrap">{fact.value}</code>
            ) : (
              fact.value
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  )
}
