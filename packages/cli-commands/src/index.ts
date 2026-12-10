// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fabio Marcello Salvadori

// Public API of @viberevert/cli-commands.
//
// Two consumers:
//   1. `viberevert` CLI binary (packages/cli/src/index.ts) — imports
//      the 23 Command classes for register(). The binary is a thin
//      wrapper that does `new Cli + register + runExit`.
//   2. @viberevert/mcp (M G1a Step 3+) — imports:
//        - 4 operation functions for the typed-operation backend surface
//          (endSessionOperation is exported now; MCP end_session is future)
//        - 10 operation-public typed-error classes
//          (EndSessionRaceError is reserved for a future MCP end_session handler)
//        - 5 package-local passthrough error classes (3 resolver +
//          runtime-env + concurrent-operation) for the same map
//        - runCommandInProcess for the command-harness backend
//
// D99.M.19 barrel guard: a number of CLI-internal symbols are
// intentionally NOT re-exported. The substep 11 architectural-invariants
// test asserts both directions — the listed exports are present AND the
// known-internal symbols are absent. See the "Intentionally NOT exported"
// note at the bottom of this file.

// =============================================================================
// 1. Command classes — consumed by the `viberevert` CLI binary's
//    `new Cli + register` boot path in packages/cli/src/index.ts
// =============================================================================

export { CheckCommand } from "./commands/check.js";
export { CheckpointCommand } from "./commands/checkpoint.js";
export { CheckpointsCommand } from "./commands/checkpoints.js";
export { DoctorCommand } from "./commands/doctor.js";
export { EndCommand } from "./commands/end.js";
export { HookInstallCommand } from "./commands/hook-install.js";
export { HookUninstallCommand } from "./commands/hook-uninstall.js";
export { InitCommand } from "./commands/init.js";
export { InstallCommand } from "./commands/install.js";
// M 0.9.0 step 11: policy introspection. `explain` renders the core model;
// `test` runs the real evaluator over a hypothetical subject.
export { PolicyExplainCommand, PolicyTestCommand } from "./commands/policy.js";
export { PromptFixCommand } from "./commands/prompt-fix.js";
export { ReportCommand } from "./commands/report.js";
export { RollbackCommand } from "./commands/rollback.js";
export { RunCommand } from "./commands/run.js";
// M 0.9.0 step 10b: the three scope-expansion surfaces.
export {
  ScopeDecideCommand,
  ScopeRequestCommand,
  ScopeShowCommand,
} from "./commands/scope.js";
export { SessionsCommand } from "./commands/sessions.js";
export { ShellCommand } from "./commands/shell.js";
export { StartCommand } from "./commands/start.js";
export { UninstallCommand } from "./commands/uninstall.js";
export { VersionCommand } from "./commands/version.js";

// =============================================================================
// 2. Typed operations — consumed by @viberevert/mcp typed-operation backend
//    (D99.E). Each export group: the operation function + its Opts/Result
//    types + any operation-public typed-error classes defined alongside it.
// =============================================================================

export {
  CheckpointNameCollisionError,
  CreateCheckpointListLoadError,
  type CreateCheckpointOperationOpts,
  type CreateCheckpointOperationResult,
  createCheckpointOperation,
} from "./operations/create-checkpoint.js";
// endSessionOperation defines ONE operation error: EndSessionRaceError,
// wrapping core's NoActiveSessionError when a concurrent end wins the
// race between the operation's pre-check and core's re-check. Everything
// else it throws is passthrough (RepoRootNotFoundError,
// NoActiveSessionError from the pre-check, RuntimeEnvInvalidError).
export {
  type EndSessionOperationOpts,
  type EndSessionOperationResult,
  EndSessionRaceError,
  endSessionOperation,
} from "./operations/end-session.js";
export {
  type GenerateFixPromptOperationOpts,
  type GenerateFixPromptOperationResult,
  generateFixPromptOperation,
  PromptFixDriftDetectedError,
  PromptFixEmptyFindingsError,
  PromptFixIoFailureError,
  PromptFixReadFailureError,
  PromptFixReportParseError,
  PromptFixStaleRemovalFailureError,
  PromptFixTargetResolutionError,
} from "./operations/generate-fix-prompt.js";
// startSessionOperation has no operation-defined error classes — all errors
// it throws are passthrough (see section 4 below). Only the function +
// types are exported here.
export {
  type StartSessionOperationOpts,
  type StartSessionOperationResult,
  startSessionOperation,
} from "./operations/start-session.js";

// =============================================================================
// 3. In-process Clipanion harness — consumed by @viberevert/mcp
//    command-harness backend (D99.E + D99.W + D99.X)
// =============================================================================

export {
  type RunCommandInProcessOpts,
  type RunCommandInProcessResult,
  runCommandInProcess,
} from "./run-command-in-process.js";

// =============================================================================
// 4. Package-local passthrough error classes — re-exported for MCP
//    envelope mapping. These originate inside @viberevert/cli-commands
//    (the resolver, runtime-env, locks) and operations propagate them
//    unchanged. MCP's MCP_ERROR_CODE_MAP keys on these so the envelope
//    can carry a stable code. The barrel re-exports them so
//    @viberevert/mcp gets them via a single seam (`@viberevert/cli-commands`)
//    rather than reaching into deep paths (forbidden by D99.M.19).
//
//    `ConcurrentOperationError` is the SOLE allowed export from
//    `./locks.js` — its sibling symbols (`LockInfo`, `withExclusiveLock`)
//    are package-internal. `startSessionOperation` and
//    `createCheckpointOperation` can throw it from D22 lock acquisition.
//    `generateFixPromptOperation` deliberately has no lock — its
//    concurrency mitigation is D88's byte-level drift guard instead.
//
//    Core-originating passthrough errors such as RepoRootNotFoundError,
//    ConfigNotFoundError, ConfigParseError, ConfigValidationError, and
//    SessionAlreadyActiveError are NOT re-exported here — MCP imports
//    them directly from @viberevert/core per D99.M.6's narrow carve-out.
// =============================================================================

// M 0.9.0 step 10b: the class moved to @viberevert/core with the lock
// primitive. Re-exported under the SAME NAME so the locked barrel surface and
// every consumer are unchanged.
export { ConcurrentOperationError } from "@viberevert/core";

export {
  AmbiguousReportSelectionError,
  InvalidReportSelectionError,
  ReportNotFoundError,
} from "./prompt-fix-targets.js";

export { RuntimeEnvInvalidError } from "./runtime-env.js";

// =============================================================================
// Intentionally NOT exported (D99.M.19 barrel guard)
// =============================================================================
//
// The substep 11 architectural-invariants test asserts NONE of these
// symbols are reachable through `@viberevert/cli-commands`:
//
//   - START_LOCK_REL                       (from ./operations/start-session.js)
//   - CHECKPOINT_NAME_LOCK_REL             (from ./operations/create-checkpoint.js)
//     → internal display/lock-path plumbing for the Commands' stderr
//       templates; not part of MCP's public surface.
//
//   - CollisionExitSentinel                (from ./checkpoint-helpers.js)
//   - CheckpointListLoadError              (from ./checkpoint-helpers.js)
//   - safeListCheckpoints                  (from ./checkpoint-helpers.js)
//     → package-internal helpers; the operation wraps CheckpointListLoadError
//       into CreateCheckpointListLoadError (operation-public) so MCP keys
//       on the wrap, not the helper.
//
//   - PromptFixReportTarget (type)         (from ./prompt-fix-targets.js)
//   - resolvePromptFixReportTarget         (from ./prompt-fix-targets.js)
//   - resolveReportPaths                   (from ./report-paths.js)
//     → resolver implementation details; operations consume them
//       internally, MCP does not.
//
//   - resolveProductVersionForReport       (from ./runtime-env.js)
//   - resolveNowForCliTimestamp            (from ./runtime-env.js)
//     → CLI-side utilities; operations consume them internally.
//
//   - normalizeCommand, matchGuardEntry,
//     evaluateCommandPolicy,
//     CommandsPolicyConfig (type),
//     CommandPolicyDecision (type)         (from ./command-guard.js)
//     → M G2 Step 1 (D102.C): pure guard-matching internals consumed
//       only by RunCommand; exporting would freeze the v1 matching
//       semantics as public API.
//
//   - mapChildExitToCode,
//     ChildExitStatus (type)               (from ./commands/run.js)
//     → M G2 Step 4 (D102.E): command-internal test surfaces for the
//       exit-code mapper; deep-imported by unit tests only. Exporting
//       them from the package barrel would freeze run's exit-mapping
//       helper as public API.
//
//   - tokenizeShellLine,
//     TokenizeResult (type)                (from ./commands/shell-tokenize.js)
//     → M G3 Step 1 (D103.D): pure v1 shell line tokenizer consumed only
//       by ShellCommand; exporting would freeze the v1 tokenizing
//       semantics as public API.
//
//   - loadPtyModule,
//     PtyModule (type), PtyProcess (type),
//     PtySpawnOptions (type), PtyDisposable (type),
//     PtyImporter (type)                    (from ./commands/pty-loader.js)
//     → M G4 Step 2 (D104.D / D104.M.1): the OPTIONAL node-pty native-dep
//       loader seam, consumed only by the PTY engine (shell-pty.ts, Step 3).
//       Exporting any of it would create a public API surface around an
//       optional native dependency.
//
//   - resolveInteractiveShell,
//     ShellKind (type), ResolvedShell (type),
//     ShellResolverEnv (type),
//     ShellResolverInput (type)             (from ./commands/shell-resolver.js)
//     → M G4 Step 3a (D104.N): pure interactive-shell resolver. Intentionally
//       internal until the PTY engine (shell-pty.ts, Step 3) owns the public
//       `shell --pty` path; exporting would freeze the shell-selection
//       contract as public API before it is used.
//
//   - createExecutablePathResolver, createExecutableProbe,
//     createHostExecutablePathResolver, createHostExecutableProbe,
//     ExecutableProbeDeps (type)            (from ./commands/executable-probe.js)
//     → M G4 Step 3b (D104.N): the fs/PATH host seam for shell resolution
//       (path resolver + boolean probe). Internal until the PTY engine
//       (shell-pty.ts, Step 3) owns the public path; exporting would freeze
//       the executable-resolution contract as public API before it is used.
//
//   - resolveHostInteractiveShell,
//     ResolvedInteractiveShell (type),
//     HostShellResolutionDeps (type),
//     evaluatePtyPreconditions,
//     PtyPreconditionResult (type),
//     PtyPreconditionDeps (type),
//     PtyPreconditionRefusalReason (type),
//     attachTerminalBridge,
//     TerminalBridge (type),
//     PtyBridgeStreams (type),
//     PtyExitResult (type),
//     TerminalBridgeDisposeResult (type),
//     runPtyShell,
//     RunPtyShellDeps (type),
//     PtyShellContext (type),
//     PtyShellSession (type),
//     PtyShellSessionOpen (type),
//     PtyShellSessionClose (type),
//     createG3BackedPtyShellSession,
//     G3BackedPtyShellSessionOps (type),
//     CreateG3BackedPtyShellSessionArgs (type),
//     createScopedSignalCleanup,
//     SignalSource (type),
//     createRunPtyShellDeps,
//     CreateRunPtyShellDepsOptions (type),
//     RunPtyShellFactoryContext (type)      (from ./commands/shell-pty.js)
//     → M G4 Step 3c (D104.C/F/G/I/J/N): the PTY engine's host shell
//       resolution, pre-spawn precondition gate, raw terminal bridge,
//       runPtyShell orchestration, and the real deps factory + G3-backed
//       session adapter + scoped signal cleanup. Internal until the engine is
//       wired behind the guarded `--pty` path (Step 3d/4); exporting would
//       surface engine internals as public API.
//
//   - PTY_INTERCEPTION_PROTOCOL_VERSION,
//     PTY_INTERCEPTION_DECISION_TIMEOUT_MS,
//     createInstalledInterceptionHandle,
//     InstalledInterception (type),
//     InterceptionChannelRef (type),
//     InterceptionRequest (type),
//     InterceptionDecision (type),
//     InterceptionFailureReason (type),
//     InterceptionInstallFailureReason (type),
//     InterceptionLiveFailureReason (type),
//     InterceptionDecisionBlockReason (type),
//     InterceptionShellSupport (type)       (from ./commands/pty-interception.js)
//     → M G4 Step 4a (D104.E/H/J/O): the interception protocol CONTRACT (wire
//       types + constants + the branded InstalledInterception handle factory).
//       Internal until the guarded interception path is wired (Step 4f);
//       exporting would freeze the interception wire contract as public API
//       before it exists.
//
//   - ParseInterceptionRequestResult (type),
//     parseInterceptionRequest,
//     DecideInterceptionDeps (type),
//     decideInterception              (from ./commands/pty-interception-service.js)
//     → M G4 Step 4b-i (D104.E/H/J/O): the parent-side interception decision
//       CORE (wire-envelope parser + the nonce/policy fail-closed decision).
//       Internal until the guarded interception path is wired (Step 4f).
//
//   - encodeDecisionFrame,
//     handleRequestLine,
//     createInterceptionService,
//     InterceptionServiceDeps (type),
//     InterceptionFrameOutcome (type),
//     InterceptionConnectionRead (type),
//     InterceptionServiceConnection (type),
//     InterceptionServiceTransport (type),
//     InterceptionService (type)      (from ./commands/pty-interception-service.js)
//     → M G4 Step 4b-ii (D104.E/H/J/O): the parent-side interception SERVICE
//       (NDJSON frame kernel + the accept-loop lifecycle over an injected
//       transport port; still socket-free). Internal until the guarded
//       interception path is wired (Step 4f); the real 127.0.0.1 loopback
//       transport is Step 4b-iii.
//
//   - SocketLike (type),
//     takeFirstLine, TakeFirstLineResult (type),
//     PTY_INTERCEPTION_MAX_LINE_BYTES,
//     CancelTimer (type),
//     InterceptionConnectionOptions (type),
//     createInterceptionConnection    (from ./commands/pty-interception-connection.js)
//     → M G4 Step 4b-iii-a (D104.E/H/J/O): the interception CONNECTION core over
//       a socket-like -- NDJSON line framing (LF split, raw-byte cap, fatal UTF-8)
//       + the per-read timeout + fail-closed teardown, wrapping a SocketLike into
//       the 4b-ii connection port. Socket-free (no node:net); the real 127.0.0.1
//       loopback adapter + endpoint is 4b-iii-b. Internal until the guarded
//       interception path is wired (Step 4f).
//
//   - createLoopbackInterceptionTransport,
//     isLoopbackPeer,
//     LoopbackInterceptionTransportOptions (type),
//     LoopbackInterceptionTransport (type) (from ./commands/pty-interception-transport.js)
//     → M G4 Step 4b-iii-b (D104.E/H/J/O): the REAL 127.0.0.1 loopback net
//       adapter -- the sole node:net file, implementing the interception
//       transport port + the InterceptionChannelRef endpoint. Internal until the
//       guarded interception path is wired (Step 4f).
//
//   - resolveInterceptionShellSupport (from ./commands/pty-interception-shell-support.js)
//     → M G4 Step 4c (D104.E/O): the interception hook capability matrix -- bash
//       supported, everything else (incl. future ShellKinds) refused. Pure; the
//       first gate in the interception-install path. Internal until the guarded
//       interception path is wired (Step 4f).
//
//   - generateBashInterceptionHook,
//     BashInterceptionHookParams (type)  (from ./commands/pty-interception-hook.js)
//     → M G4 Step 4d (D104.E/O): the pure bash DEBUG-trap interception HOOK
//       generator -- emits the nonce-bound rc-script that reports each command
//       observed at Bash's interactive DEBUG boundary to the private 127.0.0.1
//       channel and fail-closed skips unless the parent returns the exact allow.
//       Validates+injects nonce/port/timeout (throws on unsafe). Internal until
//       the guarded interception path is wired (Step 4f).
//
//   - InterceptionShellStartup (type)  (from ./commands/pty-interception.js)
//     → M G4 Step 4e-i (D104.E/H): the 4a contract's guarded-shell startup
//       material, carried INSIDE the branded InstalledInterception handle so it
//       is inseparable from a genuine install. Internal until the guarded
//       interception path is wired (Step 4f).
//
//   - installBashInterception,
//     publicReasonFor,
//     BashInterceptionInstallResult (type),
//     BashInterceptionInstallFailureCause (type),
//     MaterializedInterceptionHook (type),
//     InterceptionInstallDiagnostic (type),
//     InstallBashInterceptionDeps (type)  (from ./commands/pty-interception-installer.js)
//     → M G4 Step 4e-i (D104.E/H/J/O): the fully-injected bash interception
//       INSTALLER -- assembles the channel (4b) + hook (4d) behind the shell
//       gate (4c) into one branded handle; fail-closed + hostile-dependency-
//       resistant, never throws. Internal until the guarded interception path is
//       wired (Step 4f).
//
//   - materializeBashHook,
//     createMaterializeFs,
//     MaterializeBashHookOptions (type),
//     MaterializeFs (type),
//     MaterializeFileHandle (type)  (from ./commands/pty-interception-hook-materializer.js)
//     → M G4 Step 4e-ii (D104.I): the hook MATERIALIZATION fs seam -- writes the
//       guarded rc file (PS1/PROMPT_COMMAND prelude + the 4d hook, byte-exact)
//       into a private per-session 0700 dir with a 0600 exclusive+no-follow rc
//       file, returning {rcPath, cleanup} for the installer's injected
//       materializeHook. Internal until the guarded interception path is wired
//       (Step 4f).
//
//   - createBashInterceptionInstallerDeps,
//     createBashInterceptionInstallerDepsWithBindings,
//     CreateBashInterceptionInstallerDepsArgs (type),
//     BashInterceptionInstallerBindings (type)
//       (from ./commands/pty-interception-installer-bindings.js)
//     → M G4 Step 4e-iii (D104.E/H/J/O): the REAL BINDINGS factory -- wires the
//       installer's (4e-i) injected deps to the real crypto nonce, loopback
//       transport (4b), interception service (4b), hook generator (4d),
//       materializer (4e-ii), and the branded-handle factory (4a). The SOLE
//       production importer of createInstalledInterceptionHandle. Adds no
//       validation. Internal until the guarded interception path is wired
//       (Step 4f).
//
//   - All file-internal helpers in operations/*.ts (readReportBytes,
//     parseReportFile, assertSourceReportUnchanged, removeStaleFixPrompt,
//     persistFixPrompt, formatCause, etc.)
//
//   - LockInfo and lock-path/helper internals from ./locks.js
//     → internal to operations. Exception: ConcurrentOperationError is
//       exported (see section 4 above) because it is an operation
//       passthrough error needed by MCP_ERROR_CODE_MAP.
//
//   - writeFileAtomic, renameDirAtomic     (from ./atomic.js)
//     → package-private per D17c; each package owns its own atomic helpers.
//
//   - All other CLI-internal modules: format.ts, gitignore.ts,
//     check-orchestration.ts, check-since-resolution.ts,
//     checkpoint-helpers.ts (the whole module, modulo the 3 exports
//     covered by the "not exported" notes above), report-paths.ts,
//     rollback-orchestration.ts, profiles/, etc.
//
//   - hook-script.ts, hook-managers.ts     (moved to @viberevert/adapters)
//     → moved per the D98.M.8 amendment (M G1b Step 1) to break the
//       cli-commands → installers → adapters → cli-commands cycle.
//       hook-install.ts and hook-uninstall.ts import the surface via
//       @viberevert/adapters; this barrel does NOT re-export it.
