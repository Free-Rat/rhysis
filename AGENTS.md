## Agent skills

### Git workflow

`main` is **locked**: no direct pushes. Every change lands through a pull request — branch, commit, push the branch, open the PR with `scripts/tea.sh pulls create --base main`, and stop there; merging is a human's call. See `docs/agents/pull-requests.md`.

### Issue tracker

Issues live in Forgejo at `https://git.free-rat.dev` (`Free-Rat/paipes`), driven by the `tea` CLI through `scripts/tea.sh`; issue dependencies go through `scripts/forgejo-api.sh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
