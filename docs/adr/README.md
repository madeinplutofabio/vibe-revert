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
- [ADR 0012: The authority-mutation capability is a runtime brand, not a type or a test](0012-authority-mutation-capability.md)
- [ADR 0013: Authority append needs no attempt marker](0013-no-expansion-attempt-marker.md)
- [ADR 0014: A decision records the complete intended application](0014-decision-carries-complete-intended-application.md)
- [ADR 0015: A waiver's approval evidence is preserved by content, not by id](0015-preserved-approval-evidence.md)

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

ADR 0012 records an accepted decision for 0.9.0. The authority-mutation
capability is branded by module-private runtime state and tracks operations
rather than merely existing, because a token checked only on entry is defeated
by an append nobody awaits. The AST invariant remains as supplementary coverage
and is explicitly not the boundary.

ADR 0013 records an accepted decision for 0.9.0, and it SUPERSEDES the 0.9.0
plan's requirement for an expansion-attempt marker. Authority append is a single
atomic no-replace publication performed after full verification, so the state a
marker would describe cannot occur. Both halves of principle 5 still hold, and
the table of recovery states says how.

ADR 0014 records an accepted decision for 0.9.0. A decision carries the complete
intended application, binding included, so a crash between the decision and its
application resumes from the record rather than from a `report.json` a later
`check` may have overwritten. The one recovery exception it creates is stated
rather than left to be discovered.

ADR 0015 records an accepted decision for 0.9.0. A waiver's approval evidence is
preserved by content in the object store, because a session's report is
overwritten by every later `check` and an id alone could not survive. The digest
is a live object reference, and there is no collector today.
