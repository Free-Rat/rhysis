import type { ReactNode } from 'react'
import {
  type PackageDefinition,
  type PackageDerivation,
  type PackageInspection,
  type PathInfo,
  definitionPath,
  formatBytes,
  showHidden,
  signatureSummary,
} from '../inspection'
import { CodeView, CopyLine } from './CodeView'

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** A collapsed part of the review; long content stays out of the way until asked for. */
function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="more review-part">
      <summary>{title}</summary>
      <div className="review-part-body">{children}</div>
    </details>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  )
}

function PathList({ paths, empty }: { paths: string[]; empty: string }) {
  if (paths.length === 0) return <p className="muted empty-note">{empty}</p>
  return (
    <ul className="path-list">
      {paths.map((path, index) => (
        <li key={`${index}-${path}`}>
          <code className="wrap">{showHidden(path)}</code>
        </li>
      ))}
    </ul>
  )
}

export function Identity({ info, sameBuild }: { info: PackageInspection; sameBuild: boolean }) {
  return (
    <dl className="facts review-identity">
      <Fact label="package">
        <code>{showHidden(info.name)}</code>
      </Fact>
      <Fact label="hash">
        <code className="wrap">{showHidden(info.hash) || 'not given'}</code>{' '}
        <span className={sameBuild ? 'muted' : 'review-flag'}>
          {sameBuild ? '(same as this graph)' : '(hash match unconfirmed)'}
        </span>
      </Fact>
      <Fact label="executable">
        <CopyLine text={info.executable} label="executable path" />
      </Fact>
      <Fact label="store path">
        {info.storePath ? (
          <code className="wrap">{showHidden(info.storePath)}</code>
        ) : (
          <span className="review-flag">No store path reported</span>
        )}
      </Fact>
      {info.interfaceFile ? (
        <Fact label="interface">
          <code className="wrap">{showHidden(info.interfaceFile)}</code>
        </Fact>
      ) : null}
    </dl>
  )
}

function Interpreter({ path }: { path: string | null }) {
  if (!path) return null
  const pinned = path.startsWith('/nix/store/')
  return (
    <p className="review-interpreter">
      interpreter <code className="wrap">{showHidden(path)}</code>
      {pinned ? null : (
        <span className="review-flag"> not a store path: resolved on the host when the node runs</span>
      )}
    </p>
  )
}

export function SourcePart({ info }: { info: PackageInspection }) {
  const source = info.source
  return (
    <Part title="Executable source">
      <Interpreter path={info.interpreter} />
      {source.kind === 'text' ? (
        <CodeView
          title={`${basename(info.executable)} · ${source.lines} lines · ${formatBytes(source.bytes)}`}
          text={source.text}
        />
      ) : source.kind === 'binary' ? (
        <p className="muted">
          Non-UTF-8 executable ({formatBytes(source.bytes)}): no source to show. Review its Nix
          definition and build record instead.
        </p>
      ) : source.kind === 'too-large' ? (
        <p className="muted">The executable ({formatBytes(source.bytes)}) is too large to show here.</p>
      ) : (
        <p className="muted">The executable could not be read: {source.message}</p>
      )}
    </Part>
  )
}

export function DefinitionPart({
  name,
  definition,
  withheld,
}: {
  name: string
  definition: PackageDefinition | null
  /** The server sent one, but the review did not accept it (see its warnings). */
  withheld: boolean
}) {
  return (
    <Part title="Nix definition">
      {definition ? (
        <>
          <p className="review-warning">
            {definition.note || 'From the current checkout. The build may have used a different revision.'}
          </p>
          <CodeView title={definition.path} text={definition.text} />
          {definition.related.map((file, index) => (
            <div key={`${index}-${file.path}`} className="review-related">
              <h5>imported builder</h5>
              <CodeView title={file.path} text={file.text} />
            </div>
          ))}
        </>
      ) : withheld ? (
        <p className="muted">Not shown: see the warning above.</p>
      ) : (
        <p className="muted">
          No checkout definition available for <code>{showHidden(definitionPath(name))}</code>.
        </p>
      )}
    </Part>
  )
}

function Derivation({ derivation }: { derivation: PackageDerivation }) {
  return (
    <>
      <dl className="facts">
        <Fact label="drv">
          <CopyLine text={derivation.drv} label="derivation path" />
        </Fact>
        {derivation.system ? (
          <Fact label="system">
            <code>{showHidden(derivation.system)}</code>
          </Fact>
        ) : null}
        {derivation.builder ? (
          <Fact label="builder">
            <code className="wrap">{showHidden(derivation.builder)}</code>
          </Fact>
        ) : null}
      </dl>
      {derivation.args.length > 0 ? (
        <CodeView title="builder arguments" text={derivation.args.join('\n')} />
      ) : null}
      <h5>input derivations</h5>
      <PathList paths={derivation.inputs} empty="none" />
      <h5>input sources</h5>
      <PathList paths={derivation.sources} empty="none" />
      {derivation.env.length > 0 ? (
        <>
          <h5>environment variables (names only)</h5>
          <p className="review-env">{derivation.env.map(showHidden).join(' · ')}</p>
        </>
      ) : null}
    </>
  )
}

function Signatures({ pathInfo }: { pathInfo: PathInfo }) {
  return (
    <>
      <dl className="facts">
        <Fact label="record">
          <span className={pathInfo.signatures.length === 0 ? 'review-flag' : undefined}>
            {signatureSummary(pathInfo)}
          </span>
        </Fact>
        {pathInfo.narSize !== null ? <Fact label="size">{formatBytes(pathInfo.narSize)}</Fact> : null}
        {pathInfo.ca ? (
          <Fact label="ca">
            <code className="wrap">{showHidden(pathInfo.ca)}</code>
          </Fact>
        ) : null}
      </dl>
      {pathInfo.signatures.length > 0 ? (
        <CodeView title="signatures" text={pathInfo.signatures.join('\n')} />
      ) : null}
    </>
  )
}

/** References, derivation and signatures: the Nix store's own record of the catalog build. */
export function BuildParts({ info }: { info: PackageInspection }) {
  return (
    <>
      <Part title="Dependencies">
        <PathList paths={info.references} empty="No references found." />
        <p className="muted empty-note">
          Direct run-time references of the store path, not its whole closure.
          {info.referencesNote ? ` ${info.referencesNote}` : ''}
        </p>
      </Part>
      <Part title="Derivation">
        {info.derivation ? (
          <Derivation derivation={info.derivation} />
        ) : (
          <p className="muted">
            Not available: the server found no derivation for this store path (Nix may be
            missing, slow, or the deriver unknown).
          </p>
        )}
      </Part>
      <Part title="Signatures">
        {info.pathInfo ? (
          <Signatures pathInfo={info.pathInfo} />
        ) : (
          <p className="muted">Not available: the server could not read the store path’s info.</p>
        )}
      </Part>
    </>
  )
}
