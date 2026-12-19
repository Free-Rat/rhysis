import { type PackageInspection, reviewInspection } from '../inspection'
import { usePackageInspection } from '../usePackageInspection'
import { BuildParts, DefinitionPart, Identity, SourcePart } from './PackageParts'

type Node = { package: string; hash: string }

/**
 * The package behind a node, fetched from the server only when asked for.
 * Everything comes from the server's current catalog and checkout, which may
 * have moved on since this graph was built or run; that is said up front.
 */
export function PackageReview({ node }: { node: Node }) {
  const { state, load } = usePackageInspection(node.package)
  return (
    <section className="package-review" aria-label="Package review">
      <h4>package review</h4>
      {state.status === 'idle' ? (
        <>
          <p className="muted empty-note">
            Executable source, Nix definition, dependencies, derivation and signatures, read
            from the server on request.
          </p>
          <button type="button" className="tool-button review-load" onClick={load}>
            Inspect package
          </button>
        </>
      ) : state.status === 'loading' ? (
        <p className="muted empty-note" role="status">
          Loading package details…
        </p>
      ) : state.status === 'failed' ? (
        <>
          <p className="review-warning" role="alert">
            {state.message}
          </p>
          <button type="button" className="tool-button review-load" onClick={load}>
            Try again
          </button>
        </>
      ) : (
        <PackageDetails info={state.info} node={node} />
      )}
    </section>
  )
}

function PackageDetails({ info, node }: { info: PackageInspection; node: Node }) {
  const review = reviewInspection(info, node)
  if (review.refused !== undefined) {
    return (
      <p className="review-warning" role="alert">
        {review.refused}
      </p>
    )
  }
  return (
    <div className="review-body">
      <p className="review-note">
        From the server’s current catalog, read now. The run shown here may have used an
        earlier build of this package.
      </p>
      {review.warnings.length > 0 ? (
        <ul className="review-warnings" role="alert">
          {review.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      <Identity info={info} sameBuild={review.sameBuild} />
      <SourcePart info={info} />
      <DefinitionPart
        name={info.name}
        definition={review.definition}
        withheld={info.definition !== null && review.definition === null}
      />
      {review.storeTrusted && info.storePath ? <BuildParts info={info} /> : null}
    </div>
  )
}
