## Agent skills

### Git workflow

`main` is **locked**: no direct pushes. Every change lands through a pull request — branch, commit, push the branch, open the PR with `scripts/tea.sh pulls create --base main`, and stop there; merging is a human's call. See `docs/agents/pull-requests.md`.

### Issue tracker

Issues live in Forgejo at `https://git.free-rat.dev` (`Free-Rat/rhysis`), driven by the `tea` CLI through `scripts/tea.sh`; issue dependencies go through `scripts/forgejo-api.sh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

Link each ADR backwards in its frontmatter: `depends-on` (decisions it builds on), `replaces`, and `source` (the issue where it was made). Use full IDs such as `rhysis ADR 0010` or `fr-factory#64`. To see what builds on a decision, search for its ID in all factory repos. Mark a replaced decision `superseded by <ID>`.

### Sibling repos

fr-factory (factory modules, decisions across repos in `docs/adr/`), stocznia (VMs), locja (issue graph), lore_sharing (first customer). Current factory work: fr-factory#54.
