# Documentation guide

These are working notes, written while the project was being built. They record
decisions, measurements and defects in the order they happened, so older files
describe plans that later ones replaced. When two disagree, trust the code first and
[status.md](status.md) second.

## Read these first

1. [design.md](design.md): the domain model, the window and reminder engine, and what
   was left out of scope. The model and engine (sections 1 and 2) are mostly current. The
   server owning the state and sending the reminders is not.
2. [where-the-engine-runs.md](where-the-engine-runs.md): why the engine moved from the
   server to the phone, with measurements and the strongest case against doing it.
3. [what-the-engine-gets-wrong.md](what-the-engine-gets-wrong.md): an audit of the
   project's own core, with defects reproduced by running the code. Fixed ones are
   marked.
4. [status.md](status.md): what exists, the decisions that hold everything up, the known
   gaps and what comes next. Long, but the most current.

## The rest

| File | What it is |
|---|---|
| [research.md](research.md) | What NFC can and cannot do on Android and iOS, and what already existed |
| [architecture.md](architecture.md) | What runs where. Section 8, on handing a tap from Kotlin to JavaScript, is still current. The server push flow is not |
| [moving-the-engine.md](moving-the-engine.md) | The plan for moving the engine to the phone |
| [retiring-the-server.md](retiring-the-server.md) | Why the API is being removed, and in what order. In progress |
| [what-two-engines-cost.md](what-two-engines-cost.md) | The defects caused by running the engine in two places; the evidence for the file above |
| [goals-that-evolve.md](goals-that-evolve.md) | Design for changing a goal without rewriting past days. Its header says "not yet built"; it has since been built on the phone |
| [editing-a-past-day.md](editing-a-past-day.md) | Design for correcting a past day. Same outdated header; the app does this now |
| [what-the-app-looks-like.md](what-the-app-looks-like.md) | Interface audit, with fixed findings marked |
| [ui-flow-findings.md](ui-flow-findings.md) | An earlier pass over the app's flows |
| [java-error-investigation.md](java-error-investigation.md) | The investigation of one intermittent error on the phone |
