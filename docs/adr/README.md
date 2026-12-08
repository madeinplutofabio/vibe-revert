# Architecture decision records

Architecture decision records (ADRs) capture significant decisions and their
rationale — why a choice was made. The contract documents in `docs/` define
current behavior.

Accepted decisions:

- [ADR 0001: Deterministic license audit](0001-deterministic-license-audit.md)
- [ADR 0002: State-based rollback](0002-state-based-rollback.md)
- [ADR 0003: Deterministic risk classification](0003-deterministic-risk-classification.md)
- [ADR 0004: Best-effort, fail-closed PTY interception](0004-best-effort-fail-closed-pty-interception.md)
- [ADR 0005: Resolve-then-launch command resolution](0005-windows-command-resolution-and-launch.md)
- [ADR 0006: Session contribution and content-addressed object store](0006-session-contribution-and-object-store.md)
- [ADR 0007: Session-start evaluation snapshot](0007-session-start-evaluation-snapshot.md)
- [ADR 0009: Authority digest construction](0009-authority-digest-construction.md)
- [ADR 0010: The written project-policy surface, its glob grammar, and its limits](0010-project-policy-input-and-limits.md)
- [ADR 0011: A project policy cannot decide a scope expansion in 0.9.0](0011-no-policy-decided-expansion.md)

Open decisions:

- [ADR 0008: End-of-session oracle materialization cost](0008-end-of-session-oracle-cost.md)

ADR 0006 and ADR 0007 record accepted decisions for 0.8.0. As of 0.8.0 both
describe shipped, observable behavior: `viberevert end` persists the session
contribution and `viberevert start` persists the evaluation snapshot.

ADR 0008 is OPEN. It records a measured cost and a deliberate decision to ship
without fixing it, with the reopening criteria stated.

ADR 0009 records an accepted decision for 0.9.0. Its digest construction ships
and is pinned by fixed vectors; the records it covers are declared but not yet
produced, in the same sequence 0.8.0 used for the rollback receipts.

ADR 0010 records an accepted decision for 0.9.0. The written `project_policy`
surface, its glob grammar and its limits all ship and are enforced by
`loadConfig`; nothing evaluates a resolved policy yet, so a policy declared
today is validated and explainable and alters no command's outcome.

ADR 0011 records an accepted decision for 0.9.0. A project policy cannot decide
a scope expansion, because no predicate in the policy vocabulary describes a
proposed contract and the natural reading needs glob containment, which is
deliberately not implemented. A decision is captured through the CLI, the
approval record goes with the policy source that required it, and the three
sources that could restore automatic approval are named.
