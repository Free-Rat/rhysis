---
status: accepted, partly superseded by 0009 (Nix is the authoring format; JSON stays the compiled form)
depends-on: []
---

# JSON graph documents replace Nix graph expressions

Graphs are authored as declarative JSON **graph documents** (`graphs/*.json`) that name nodes by catalog package name, instead of as Nix expressions (`graphs/parity.nix`, `graphs/parallel.nix`). Agents push graphs through an API and humans edit them on a canvas; neither can reliably read or write arbitrary Nix, where an edge might come from `//`, `builtins.tail` or a generated list. One format for every graph avoids a class of graphs that can be viewed but not edited.

The document carries `"version": 1`. A node's `package` is a plain string today; the field is reserved to also accept an object (e.g. `{"name": "square", "hash": "<store hash>"}`) so pinning by store hash (ADR-0002) is not a breaking change. Run inputs are not part of the document: unconnected input ports are the parameters a run must supply. Canvas positions live in an optional sidecar (`<graph>.layout.json`); without one the UI auto-lays out.

## Considered Options

- **Keep Nix graphs alongside JSON.** Rejected: two formats, and only one editable.
- **Canvas edits a Nix file it owns.** Rejected: a restricted Nix dialect is JSON with extra steps.
- **Authoring graphs in Nix is still desirable** (composition, reuse, store-path pinning for free). Deferred, not ruled out: a future Nix front end could *generate* graph documents.
