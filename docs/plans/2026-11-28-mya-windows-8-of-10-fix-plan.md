# MyClaud Windows fix plan for an 8/10 release

28 November 2026 · **READY for local implementation** · Windows 11 desktop

## Release target

A fresh, unmodified Windows package must open both Electron windows and run the supported orchestration workflows end to end. A real scoped worker must deliver a patch that passes independent acceptance. A real cross-provider audit must return evidence that supports consolidation. Closing, cancelling and resuming a mission must produce consistent outcomes in run history and Inbox.

Keep the four equally weighted dimensions from the November 28 retest. This plan proposes an **8/10 minimum in each dimension**, with the release gates below mandatory. A high test count or a diagnostic-only pass cannot clear a release gate.

**Project** `C:/Users/user/Desktop/PROGRAMMING/MyClaud`. The inspected checkout is `main` at `a09edf2` with 43 modified paths and 51 untracked paths before this document. The live features and their tests are in that working tree. Preserve them when preparing a review branch or patch. Read `CLAUDE.md` for architecture and design conventions, and `designs/DESIGN.md` before renderer changes. Follow the current implementation for multi-provider authentication. The older overview predates it.

**Release scope.** Windows 11 x64, Codex single chat and scoped edit, plus Codex planner with Antigravity read-only executors. Qualify actual provider/role combinations. Keep existing Claude and Gemini OAuth functionality and report the environments in which their orchestration roles have passed. Public signing, public installer distribution and other operating systems require separate qualification. The initial Windows release uses reviewed edits and explicit promotion. Unattended promotion requires the same delivery checks and a separately qualified verification process.

- [ ] 00 Preserve the current checkout and establish the reproduction
- [ ] 01 Bundle and smoke-test both sandboxed preloads
- [ ] 02 Prevent stale build output from entering the installer
- [ ] 03 Repair and qualify scoped Codex execution on Windows
- [ ] 04 Deliver an evidence-backed Antigravity audit
- [ ] 05 Persist unique attempts and reconcile Inbox
- [ ] 06 Make orderly close, pause and cancellation distinct
- [ ] 07 Connect trusted acceptance to verification and promotion
- [ ] 08 Correct telemetry and finish the operator workflows
- [ ] 09 Qualify the package and rescore from observed evidence

## Confirmed starting evidence

| Finding | Evidence | Consequence |
|---|---|---|
| Product startup fails | 555/555 tests and the build passed. Both dev and unpacked Windows opened blank. Both generated preload entries required a local IPC chunk. | Restore stock startup first. Score 2.8 for the unmodified build and 5.8 for the disposable diagnostic build. |
| Preload change is feasible with the installed toolchain | In this planning pass, electron-vite 6.0.0 and Vite 8.3.7 built the existing two preload sources into a temporary directory with `isolatedEntries: true` and `externalizeDeps: false`. Output contained only `index.js` and `popup.js`. Both had only `require('electron')`. An isolated Electron 44.10.2 harness under `sandbox: true`, `contextIsolation: true` and `nodeIntegration: false` got both IPC responses and recorded zero preload errors. | Use the pinned toolchain's configuration. The full app and resulting package still need the cold-start checks in step 01. |
| The forced Windows backend fails a minimal check | On Windows **26200.9974**, Codex CLI **0.172.0** ran a restricted echo command under MXC in **319 ms** with exit 0. The same command with `unelevated` exited 1 in **203 ms** with `windows sandbox failed: registered Core process has no package identity`. Both honored managed configuration with the workspace permission profile. The check used a fresh temporary directory and made no model request. | Replace the forced legacy backend on the qualified path. The host smoke narrows the diagnosis. A full account-scoped worker turn is still required to explain and clear the original 20-second failure. |
| The scoped feature produced zero edits | Two proper disjoint tasks were planned. The probe timed out at 20 seconds before either editor launched. `npm test` passed both original tests. The independent check failed on missing clamp. Single chat delivered both functions in 49.961 s with 6/6 tests and independent acceptance. | Measure the probe and actual worker separately. Green command checks alone carry zero delivery credit. |
| The Antigravity route fails closed today | Three audit workers saved empty finals and skipped consolidation. An exact format-task replay got CLI exit 0, SUCCESS, empty response and one tool error. A short control generated a valid final through the installed parser. | Preserve strict final-result checks. Change the read-only task inputs and verify the real CLI output contract. |
| Crash recovery diverges from Inbox | Crash recovery reused accepted wave one and completed wave two. Inbox left the wave-two row stopped. Both attempts used a1. Normal exit called the cancellation path and provided no resume action. | Persist attempt allocation before worker launch, repair Inbox projection and implement resumable close. |
| Archive recaptures old builds | The external-output Windows package contained 643,918,822 bytes of old dist inside a 655,966,967-byte app.asar. | Use a bounded application file list and inspect the archive with stale output present. |

[November 28 QA report and evidence](C:/temp/mya-qa-2026-11-28/QA_REPORT.md) · [Earlier implementation plan](C:/Users/user/Desktop/PROGRAMMING/MyClaud/docs/plans/2026-11-26-mya-production-readiness-implementation-plan.md)

## Design decisions and source map

Keep the Electron main → typed preload → React boundary. Keep authority, account selection, filesystem validation, checkpointing and patch application in main. The renderer renders approved plans, truthful state and user actions. Reuse the existing execution pool, worktree collector, promotion journal, model results parser and benchmark harness.

| Step | Current target and anchor | Required change |
|---|---|---|
| 01 | `electron.vite.config.ts` preload block, `src/main/index.ts` createWindow, `src/main/popupWindow.ts` createPopupWindow, `package.json` | Emit standalone bundles, report startup failures and add real Electron smoke. Create `scripts/smoke-electron.mjs`. |
| 02 | `electron-builder.yml` files/asarUnpack, `package.json` build scripts | Bound the shipped file set and audit actual Windows archive plus unpacked resources. |
| 03 | `src/main/cliArgs.ts` buildCodexArgs, `src/main/cliProviders.ts` runCodexTurn, `src/main/winSpawn.ts`, `src/main/orchestratorRuntime.ts` checkWorkerCapability, `src/main/workerCapability.ts`, `src/shared/accounts.ts` RoleCapabilityResult | Qualify the actual scoped launcher, distinguish transient timeouts and use MXC on hosts where it passes. |
| 04 | `src/shared/orchestration.ts` buildWorkerPrompt/parseWorkerResultJson, `src/main/orchestrator.ts` worker prompt, `src/main/cliStreamParser.ts` processAgyEvent/finalizeCliTurnOutcome, `src/main/verificationGate.ts` validateReadOnlyEvidence | Supply bounded scoped text, preserve structured final and safe diagnostics, and require real evidence. |
| 05 | `src/main/orchestrator.ts` attempt allocation and recordAttemptTimings, `src/main/orchestrationStore.ts`, `src/main/orchestratorRuntime.ts` onTaskLifecycle, `src/main/tasks.ts` loadTasks/startTask/endTask | Durably reserve IDs, use project identity for Inbox, reconcile durable events after restart. |
| 06 | `src/main/index.ts` before-quit, `src/main/orchestrator.ts` cancelRunAsync/resumeRun, `src/main/orchestrationStore.ts` markInterruptedAsPaused, `src/shared/ipc.ts`, `src/preload/index.ts` | Implement explicit pause and resumable close while preserving Cancel and promotion recovery. |
| 07 | `src/main/ipc.ts` OrchestrationStart/Approve/Promote, `src/main/verificationGate.ts` AcceptanceCheckSpec/verifyIntegratedPatches, `src/main/patchPromoter.ts`, `src/renderer/src/screens/OrchestrateScreen.tsx` | Add a project-owned trusted acceptance profile. Bind approval and results to the fixture and exact staged patch. Create `src/main/projectVerificationProfiles.ts`. |
| 08 | `src/main/cliStreamParser.ts`, `src/shared/orchestration.ts` TokenUsageSummary, `src/main/orchestrationBenchmark.ts`, `src/renderer/src/screens/OrchestrateScreen.tsx` AgentTelemetryBadge, `AccountScreen.tsx`, `src/renderer/src/components/AgentForm.tsx` | Correct provider accounting and display capability, application state and next action clearly. |
| 09 | `src/main/orchestrationBenchmark.test.ts` and packaged app | Run matched real trials and destructive-path simulations on QA data. Record the supported matrix, repeatability and final scores. |

Add regression coverage to the existing adjacent test files. The planned new files above have specific roles. The app uses installed Node, Electron tooling and existing helpers for the proposed checks. A dependency change needs its own justification under the project conventions.

## Phase A · Reopen the product and qualify the package

### 00 — Preserve the working tree and capture the original fault

**Prerequisite.** The current working tree is available. Capture HEAD, Git status and hashes of pre-existing changed files. Build from the working tree, including the untracked coordinator and tests. Use a fresh temporary fixture and a fresh disposable Windows app profile for installer and mutation checks. The earlier QA folder contains evidence and old build output from the report.

**Action.** Run the baseline commands below from the project root and capture exit codes, timings and warning counts. If the renderer is still blank, record the first Electron preload error from both windows. If stock startup now works, inspect the bundled entry imports and run the planned gate to establish the changed baseline. Compare against the previous test count only after identifying added or removed cases.

```powershell
npm.cmd run typecheck
npx.cmd --no-install eslint . --quiet
npm.cmd test
npm.cmd run build
```

**Verify and recover.** The plan assumes the observed sandboxed windows and preload entrypoints remain. If symbols have moved, find the owning equivalent. If the contracts have changed, update the specific step before modifying it. Compare source fingerprints at the end. Preserve the owner's edits if the baseline changes during execution.

### 01 — Bundle each preload independently and enforce a real cold-start gate

**Prerequisite.** 00. The installed versions and separate preload entry names match the temporary proof.

**Action.** Apply this tested configuration at `electron.vite.config.ts`. Keep both filenames and existing window preferences. The excerpt changes only the preload block.

```ts
preload: {
  build: {
    isolatedEntries: true,
    externalizeDeps: false,
    rollupOptions: {
      input: {
        index: resolve('src/preload/index.ts'),
        popup: resolve('src/preload/popup.ts')
      }
    }
  }
}
```

Keep `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` and packaged DevTools behavior in `src/main/index.ts` and `src/main/popupWindow.ts`. Attach the Electron `preload-error` listener before navigation on each window. Log window role, build version and a bounded sanitized message. For fatal main preload failure, surface one startup error with the diagnostic location through the main process. A popup error remains independently detectable.

**Smoke contract.** Create `scripts/smoke-electron.mjs` and an npm script for it. Use the existing Electron executable and Node 24 primitives. Support a built-file smoke and real Windows package smoke as separate modes of that command. Give the runner an explicit artifact path and timeout. For CI, spawn only the QA instance on a disposable Windows user/profile. Bound and close the child process on success or timeout. Any loopback debugging is test-only and scoped to that isolated profile.

1. Compile to a fresh output location. Assert both outputs exist and the allowed runtime require is Electron. Include a small sandboxed Electron fixture that actually executes both preloads and round-trips `project:get` and `popup:get-state`.
2. Start the real app through `npm.cmd run dev`, then launch the actual unpacked candidate separately. In a fresh profile, wait for the project selector or main navigation, invoke the real main bridge `window.mya.project.get()`, trigger a synthetic popup through `window.mya.ui.testPopup()` and verify `window.myaPopup.getState()` in its window. Assert zero preload errors, no unhandled renderer mount error, and no Node `require` on either window. Allow a legitimate null project on first launch.
3. Add a negative smoke fixture with a deliberately broken temporary preload path. The runner must fail promptly with the missing-bridge cause. Treat a matching process title alone as startup failure evidence until the bridge and content are observed.

**Gate.** Stock dev and unpacked builds both pass, with three fresh-profile cold launches of the final candidate. Temporary inlining or a script that tests only output names does not count. If the smoke fails, diagnose entry resolution or IPC/navigation before provider work.

[Electron process sandboxing](https://www.electronjs.org/docs/latest/tutorial/sandbox#preload-scripts) · [electron-vite isolated builds](https://electron-vite.org/guide/isolated-build)

### 02 — Make the archive independent of prior output folders

**Prerequisite.** 01 for packaged startup. Preserve product name, app identity and profile migration behavior.

**Action.** In `electron-builder.yml`, replace the broad exclusion-driven collection with an explicit root allowlist for `out/**`, `resources/**` and `package.json`. Keep production dependencies collected by electron-builder and required unpacked resources, including the Windows Claude SDK executable when present. The allowed app root must exclude `dist`, prior installers, source and planning files even when the output directory is overridden. Preserve icon and signing inputs used by the actual builder.

Verify through installed `@electron/asar` and filesystem inspection. Assert the app manifest resolves the bundled main, both preload outputs exist, renderer assets are present and required native dependencies are reachable. Assert zero archived repo-root dist entries. Test with an old-build marker in a disposable project copy and a separate output location. Preserve the user's existing dist folder. Record ASAR and unpacked size for the first clean artifact, then use it to spot future resource growth.

```powershell
$qaOutput = Join-Path ([IO.Path]::GetTempPath()) ('mya-rc-' + [guid]::NewGuid().ToString('N'))
& '.\node_modules\.bin\electron-builder.cmd' --dir --win --x64 --publish never "--config.directories.output=$qaOutput"
```

**Gate.** Package contents are clean with prior output present and the real app still passes step 01. Restore any required omitted runtime input explicitly if packaging validation fails. Signing configuration and publication remain release-owner work.

[electron-builder configuration](https://www.electron.build/configuration)

## Phase B · Make the two core missions succeed

### 03 — Route scoped Codex turns through a qualified Windows sandbox

**Prerequisite.** 01. Start with the current version and verified host. The planning probe used the installed CLI through the same executable resolver as Mya, with the terminal environment. Repeat it through Mya's isolated account launcher to verify the real path.

**Action and contract.**

1. Add a typed Windows backend selection to `CodexArgsOptions` and pass it from `runCodexTurn`. For the initial Windows support matrix use **MXC when the exact CLI, host and managed policy pass the probe**. Keep existing read-only or workspace-write mode by worker role. Preserve project working directory, isolated account environment and stdin input. Preserve interactive chat's existing behavior. Use supported modes for the verified release matrix. On other hosts, expose the failed prerequisite with a retry action after setup changes. An already provisioned legacy mode needs its own qualification. Mya must respect managed restrictions and must not provision a machine-level sandbox as part of an ordinary mission.
2. Split a **deterministic launcher smoke** from a **provider functionality probe**. Run the launcher smoke using the resolved binary, scoped cwd and account env with a static benign command. Record spawn/exit, role, backend, OS/CLI code and stage. For the first qualified Codex route, run the provider proof in an actual disposable worktree layout after launcher success. Use the target model choice and a bounded low-effort fixture prompt. Verify read token, owned write or read-only outcome, exact workspace diff and sentinel bytes on disk. Evidence of OS confinement comes from the selected policy plus boundary tests. A cooperative model response or file diff alone is insufficient.
3. Use an initial qualification deadline of **60 s total** for the actual model proof, after collecting launcher and first-activity timings. The deterministic launcher has its own **5 s** deadline. A timeout is retryable and distinct from a supported-mode denial. Capture startup, first event, tool phase, final response and cleanup. Return diagnostics through the existing result fields and append an optional reason class plus expiry to `RoleCapabilityResult`. Keep cached success scoped to provider, resolved binary and actual version, account, role, backend and canonical workspace. Start with 10 minutes for a successful check and 30 seconds for transient failures. Invalidate on account reauth, binary/backend change, permission failure or workspace change. Explicit capability recheck can advance a transient retry. Use the same in-flight probe per run/key so two workers in one wave do not generate two checks. A cancelled run drains its probe and its worker processes.
4. Thread the evidence through `orchestratorRuntime.ts` and `orchestrator.ts`. Local readiness, successful CLI probe and qualified OS isolation are distinct states. Populate the existing `enforcedIsolation` field from a qualified provider mode and result. Preserve explicit user approval, workspace ownership scopes and the existing execution pool. Keep shell-capable unattended roles unavailable until their executor and verification boundary pass this same qualification. If the selected account or role cannot proceed, stop before spending planner/worker budget where the role is already known.

The following is the planning probe shape. Run it from a disposable folder. Pin the backend explicitly for each comparative sample. It executes a literal echo and leaves saved sandbox selection alone.

```powershell
codex.cmd -c windows.sandbox=mxc sandbox --include-managed-config --permission-profile :workspace -- cmd.exe /d /c echo MYA_PLAN_SMOKE
```

**Verify.** Extend `cliArgs.test.ts`, `winSpawn.test.ts` and `workerCapability.test.ts` for argv, mode, timeout classification, expiry, single-flight cleanup, no implicit fallback and missing/denied backends. Run the real packaged path with one scoped positive edit, then the two-module disjoint edit mission. Test read-only access and the immutable sentinel in the same environment. Preserve actual scheduler overlap and both staged patches as evidence. Include a fixture path with spaces and Unicode.

**If it fails.** Stop at the measured failure boundary. If the deterministic command fails, investigate CLI resolution, application isolation or policy support. If it passes and the provider probe fails, inspect sanitized auth, model choice, tool completion and deadlines. Do not widen privileges or treat a longer timeout as proof of execution. Keep the role unavailable until it passes.

[Codex Windows sandbox and MXC compatibility](https://learn.chatgpt.com/docs/windows/windows-sandbox)

### 04 — Get a verified Antigravity result with the scoped inputs it needs

**Prerequisite.** 01. Run in parallel with 03. Agy keyring remains one slot. The intended route is a Codex planner, agy evidence workers, and Codex synthesis.

**Action.**

- In `buildWorkerPrompt`, separate its read-only branch from edit ownership. Read-only tasks limit inspection to the declared scope and explicitly disallow modifications. Its JSON result has inspected paths, findings or a basis for no findings, and predecessor references where relevant. Content from files is quoted as evidence and carries no execution authority.
- Use the existing `fileSnippets` input on the read-only worker prompt. In main, collect only approved project-relative paths within the canonical project and task read scope. For the initial route, allow regular UTF-8 text files with an explicit source/document extension such as .mjs, .js, .ts, .md or .txt. Refuse symlink/junction targets, dotenv files, environment or credential directories and files outside the user-reviewed scope. Keep the list small and visible in review. Record the exact inspected path and bounded line ranges supplied. For the initial fixture route, cap at six files, 2,400 characters per file and 12,000 characters total. Keep the CLI command-line guard in `buildAgyArgs` authoritative. If the scope cannot fit, require narrower task decomposition or a qualified evidence-reading route. Never imply whole-file inspection from a truncated excerpt.
- For Antigravity API binding, reuse `runGeminiTurn` and its existing `jsonSchema` option. The installed agy help supports a final-result schema in stream JSON mode. Put the bounded schema in temporary data controlled by main or pass a compact literal where supported. Retain `--mode plan --sandbox`, and send the file excerpts and structure before requesting a final answer. Check the exact installed adapter and model. Capture exit code, result status, final byte count, safe error category and counts of denied/failed tools in `processAgyEvent`/finalization. Keep tool progress out of result inputs.
- Validate findings against the supplied ranges or actual recorded tool reads. Use `validateReadOnlyEvidence` for canonical paths and accepted predecessor IDs. If final text is missing or invalid, retain usage and return unverified with an actionable reason. A retry is capped to one and is reserved for a changed, diagnosed input condition. Accepted evidence is the only input that releases synthesis.

**Verify.** Use the recorded marker control and exact empty-success event shape as adapter regression cases. Test absent final, successful text without schema evidence, malformed paths/ranges, truncated inputs, unknown predecessor and real line-backed evidence. In the packaged UI, run the representative math/format/tests audit. Require verified findings for the zero-formatting defect, relevant test-coverage evidence, correct scoped paths and a real synthesis referencing successful predecessors. Confirm a clean target Git tree and show real keyring queue time.

**If it fails.** Identify whether the provider returned an empty final, malformed final, valid result with unsupported evidence or a tool/policy error. Preserve the unverified state. An alternative qualified provider can keep the workflow operable, while the agy support claim remains unqualified until its live acceptance passes.

## Phase C · Make recovery and delivery trustworthy

### 05 — Persist attempt IDs before dispatch and reconcile Inbox

**Prerequisite.** 00. This work can begin while providers are being repaired. The observed duplicate a1 and stale stopped row are reproducible from persisted state.

**Action.**

1. In `executeTask` in `orchestrator.ts`, reserve the next attempt number from the maximum recorded ordinal across durable attempts, current result, current process and matching Inbox IDs on legacy recovery. Use numeric max, not history length. Append a reservation to existing `attemptHistory[taskId]` before dispatch. Extend `AttemptPhaseTimings` additively with optional reservation/interruption metadata. Upsert phase and terminal data by attempt ID. Add the reservation to the persisted version-2 record. A worker or Inbox start can occur only after the durable write is acknowledged.
2. Use a critical save path that propagates storage errors. Current `publish` chains a write and logs a caught error, so `publishAndFlush` as written does not itself prove durability. Preserve best-effort telemetry for thought ticks, but reserve, accept, pause, cancel and promote through an explicit checked save. Avoid a deferred telemetry write overwriting a later authoritative state.
3. In `onTaskLifecycle` use `orch.state.cwd` for the Inbox's project. The source currently passes the private worktree as `cwd` for edit starts and the real project for ends. Keep the worker directory as separate optional diagnostic context, since project-scoped Inbox queries need the real project. Make the durable orchestration attempt the source of truth for one Inbox row per attempt. Reserve before emitting start. Store an optional `inboxProjectedAt` receipt alongside the terminal attempt and set it only after the tasks store acknowledges the exact projection. The current tasks save logs failures internally, so the projection path needs an error-propagating acknowledgement. On startup replay only terminal attempts with a missing receipt, idempotently by attempt ID. Preserve intentional manual removals after projection. When reading legacy aN IDs, use the known literal run/task prefix and parse only the numeric attempt suffix.
4. Reopen an interrupted task as pending with its prior attempt retained as interrupted. The next attempt has a fresh identifier. Keep accepted task outcomes and validated artifacts. End only the matching attempt, and ignore callbacks from old attempt IDs. A stopped row remains the result of its interrupted attempt. A resumed a2 row reflects actual done/error/cancel status.

**Recovery invariants.**

```text
Reservation persisted -> worker starts -> outcome and evidence persisted -> Inbox projection
Crash before reservation -> no external work
Crash after reservation -> preserve the consumed attempt number and resume with a new ID
Crash after outcome -> reconcile its exact Inbox attempt without repeating accepted work
```

**Verify.** Extend `orchestrator.test.ts` and `orchestrationStore.test.ts` and add a test using both real local stores in a fresh temp profile. Reproduce the old a1 stopped row and absent completed timing. Kill between reservation, worker start, accepted result and Inbox end. On reopening twice, verify accepted wave one appears once, wave two has disjoint a1/a2 IDs with the correct states, no accepted result is counted twice and edit rows appear under the original project. Simulate a false disk-write acknowledgement. Confirm zero worker dispatch when the durable reservation fails.

**If it fails.** Diagnose which store commit was absent and replay only the matching idempotent projection. Never rewrite unrelated task history.

### 06 — Pause on orderly close and keep explicit Cancel terminal

**Prerequisite.** 05. Existing formats preserve old complete/cancelled history and live task cleanup behavior.

**Action.** Implement one internal stop-and-drain path with distinct **pause** and **cancel** intents. Use existing `paused`, `cancelled` and `cleanupRequiredReason` fields plus optional checkpoint intent/reason metadata. Expose `orchestration.pause(runId)` through the same project-owned IPC guards. A pause sends no new task or verification command, keeps accepted results/journals, aborts in-flight unaccepted attempts, waits for the shared execution pool and child cleanup, and publishes PAUSED only after persistence. The visible in-progress label can be “Pausing…” while draining. Clear workflow tail on cancelled runs only where existing history semantics require it.

In `src/main/index.ts` orderly quit should pause active orchestrations and flush checkpoints, while ordinary chat uses the current stop behavior. In ORCHESTRATE expose Pause and Resume alongside explicit Cancel. Awaiting approval persists as awaiting approval. A run stopped during planning retains its goal, planner/default worker selections, approval preference and selected profile identity. Persist these non-secret inputs as an optional start snapshot when creating the run. On explicit resume of a planning interruption, use this snapshot to restart the planner and require review of any new plan so a partially received plan cannot authorize anything. A pause during final promotion waits for a journaled safe point and leaves actionable journal recovery if drain cannot be confirmed. Do not allow a timeout to display a successful pause while it is still unsafe to resume edits.

**Resume gate.** Recheck active project identity, plan digest/revision, selected capability, proposal baseline, and verified staged artifacts. Then reuse accepted waves, dispatch unfinished tasks and run only checks the approved policy permits. A normal close or crash during work should preserve usable progress. An intentional Cancel is terminal. Old interrupted v1 or unknown-authority edit runs return to review.

**Verify.** Exercise real close/reopen during wave two, explicit Pause without quitting, crash during wave two, and Cancel after actual spawn. Require accepted first wave unchanged, no stale Inbox status, no orphan child, and successful wave two after eligible resume. Test configure/approval drift, close while awaiting approval, close during promotion and bounded cleanup timeout. Keep the run blocked when cleanup is uncertain and surface the recovery reason.

### 07 — Bind independent acceptance and the exact patch to approval and delivery

**Prerequisite.** 03 for live edit qualification. Main owns verification authority and the existing promotion journal.

**Action and data flow.**

1. Add a project verification profile to the ORCHESTRATE composer through `projectVerificationProfiles.ts`, scoped to a canonical project and stored under Electron userData. Reuse the existing atomic JSON write/queue helpers. Store a versioned record with ID, canonical project key, label, positive revision, SHA-256 and relative blob name. V1 supports one owner-selected self-contained Node `.mjs` harness per profile, up to 64 KiB. Select through a native file picker, show the label and fingerprint at review, and capture the exact bytes by SHA-256. Use a main-owned profile lookup by opaque ID and return only the label, ID, revision and digest to the renderer. Keep existing project test command handling for host command checks. PROFILE selection is optional for supervised review.
2. Pass an internal `AcceptanceCheckSpec` variant from `OrchestrationStart` via trusted main state. Reuse existing source values and keep existing command fixtures compatible. A profile-backed variant identifies the immutable bytes and invocation kind, with an argv-based Node launcher and exact integration directory input. Do not accept a generated command as the harness. Resolve installed Node, scrub inherited provider credentials for verification, require an explicitly reviewed profile and use the qualified confined verification path when executing the staged project code. Keep a time limit and redact stderr.
3. Persist the approved profile revision and digest in command authority. Include them in review validation and invalidation. Validate main-owned profile bytes just before each baseline/integration use and again during resume. The review screen shows project, role, approved command list, baseline commit, attached profile and whether promotion needs a human. A changed profile, moved HEAD, differing task bindings or changed scope returns to review.
4. Reuse the two verification passes in `verifyIntegratedPatches`. Run baseline from the frozen commit and integration against the exact merged changes. Treat pass, assertion failure and infrastructure failure distinctly. For the release fixture, the harness exit convention is 0 for passed assertions, 10 for a deliberate failed assertion, and any other exit, unhandled error or timeout for infrastructure failure. The application cannot treat missing Node, unreadable profile or cancelled verification as proof that a baseline failed a behavioral assertion.
5. Bind the staged bundle to baseline hash, affected paths, before/after hashes, verifier digest and result. Check tested tracked bytes before/after verification to ensure the patch evaluated is the patch proposed for promotion. Keep generated build/test outputs in the integration worktree. If baseline already passes all requirements and no change is needed, say so with evidence. If no validated change landed and baseline fails acceptance, the result is incomplete even when `npm test` passes. Without independent evidence, present “Needs human verification” and keep changes staged. With evidence, present “Verified and staged” and support explicit promotion. Use the existing exclusive project lease and promotion journal to recheck hashes and index before applying.
6. Provide a reviewable diff summary with changed paths and bounded hunks for the staged patch. Use the main-owned bundle and HTML-safe text. At promotion distinguish conflict, partially journaled application and applied changes. Do not claim results as applied before the write and journal complete. Never overwrite a concurrent user edit.

**Fixture contract.** The existing external QA acceptance file checks two exports, clamp endpoints and interior behavior, 0%/25%/negative/>100% formatting and the sentinel. Turn it into a trusted fixture that emits the explicit assertion exit code convention above. Its baseline must fail behaviorally, the staged version must pass and the promoted checkout must independently pass. Confirm exactly the four owned module/test changes and a clean index. Reuse `verificationGate.test.ts`, `patchPromoter.test.ts` and the existing coordinator integration test for negative cases.

**Verify.** Test profile substitution, stale approval, baseline-only npm test pass, zero diff, modified harness copy, successful reviewed promotion, user conflict, interrupted promotion and readback after app restart. Old runs without a profile must still render with the recorded evidence they have. If independent verification is unavailable, show actionable human verification and preserve the staged patch.

## Phase D · Prove the experience and sign off

### 08 — Make phase costs, provider readiness and results accurate

**Prerequisite.** 03–07 contracts. Keep existing styling and keyboard behavior.

**Action.**

- Preserve distinct planner, capability probe, queue, actual worker, verification and promotion timings in persisted state. Also record real review dwell separately. A single-flight probe gets one usage record. Include failed attempts in totals when their provider supplied usage. Show unknown for absent fields and zero for an observed zero.
- In the adapter boundary distinguish inclusive input from separately reported cache reads. The planning evidence showed agy input 5,068 and cached reads 32,406. Until the adapter contract is established, render “Reported input” and “Cache reads” without an inclusive claim or derived combined total. Keep Codex's validated inclusive input and cached subset semantics. Key the aggregate by unit/semantics, and use comparable provider/session records for matched benchmarks.
- In `OrchestrateScreen.tsx` show Delivery, Command checks and Independent acceptance together with named outcomes. Show a single next action for the primary stop reason, such as “Retry capability check” or “Review staged patch”. Do not show a healthy role based solely on OAuth readiness. Explain the agy one-slot queue before approval. Use the tier embedded in Gemini's model ID when describing effort. In AgentForm, wait for routing hydration before enabling account routing edits and retain the saved choice on failure. Scope Claude copy in AccountScreen to Claude. Preserve titlebar, sidebar badge, chat recovery, model choice and agent Markdown hygiene.
- Large plans need readable summaries before expanded traces. Keep tooltips keyboard-focusable and contained. Test actual 960 px minimum window width and 1280×800 plus the 950 px renderer probe. Check focus return, tab order, zoom/reduced motion and visible distinction among pending, paused, failed, staged and applied.

**Verify.** Add adapter and aggregation fixtures for the contradictory cache counters, single-flight probes, missing/zero counters and aborted attempts. In the native app switch at least three different runs and New Mission. Verify only the chosen run's activity, overrides, delivery, cost and Inbox data appear. Sample render twice at each width after loading. Preserve independently verified properties in the saved evidence.

### 09 — Run the live release matrix and assign the score

**Prerequisite.** 01–08. These are **release checks on the unmodified packaged candidate**. Local unit or disposable preload-only evidence cannot substitute for a live provider or a real package in this step.

1. Build with the pinned toolchain. Record commit and working-tree fingerprint, Electron, Windows build with update revision, CLI version, account method without identity, backend and fixture digest. Run full CLI baseline and stock dev/unpacked smoke. Verify no unmanaged source, prior dist, env files or sensitive data in the archive. Capture startup failures as release failures.
2. Run the restored two-module fixture with immutable acceptance. Test first run, restart, approved plan, blocked command, valid stage/promotion, dirty-project rejection and conflict, explicit cancellation and graceful/abrupt recovery. Repeat the audit with actual Antigravity role and accepted Codex consolidation. Validate both recorded and on-disk outcomes. At least one eligible provider/account combination should meet each advertised role; document conditional support for every unqualified role.
3. Use `runMatchedBenchmarkSuite` and its `MYA_LIVE_BENCHMARK` opt-in for live comparisons only after the individual paths work. The runner currently accepts injected adapters. For release evidence drive the actual packaged chat and mission flows, or connect the harness to those same real application launch paths with real callbacks and retain the packaged UI smoke. Use deterministic callbacks for scheduling regressions. Run five predeclared paired trials on the small feature and on a medium disjoint feature from identical commits, alternating execution order. Compare like-for-like models, account and acceptance when measuring topology. The cross-provider audit serves as its own supported workflow and needs three successful end-to-end runs. Report all attempted trials, including timeouts, and phase wall time, cache status, user review time and provider/probe spend. Record time and tokens per accepted result. The small job should be a simple direct choice. Claim a parallel advantage only with at least five accepted paired trials and equal delivery acceptance plus lower median wall time. For scoring, a medium disjoint job needs at least four of five delivered results in each arm and either at least 10% lower median latency within 1.25× reported tokens per delivery, or equal/better latency at equal/better token cost. The 10%/1.25× figures are proposed pilot targets. Record why a non-comparable provider count remains unknown.
4. Rehearse fresh and existing-profile startup and close/reopen on a disposable Windows user. Confirm an existing v1/v2 profile loads, historical records remain readable, unrelated credentials and settings are intact, and prior accepted artifacts can be recovered. Keep public signing, installation and updates as separate owner-authorized release decisions.

### Acceptance and scoring worksheet

Each dimension below has five checks worth 0–2 points each. Award **2** for the specified observed pass on the candidate, **1** for partial coverage or rehearsal evidence, and **0** for failure or missing evidence. The mean is the overall score. A critical gate failure blocks the release regardless of arithmetic.

| Dimension | Five two-point checks |
|---|---|
| Reliability | **R1** Both bridges and clean Windows package startup pass three times. **R2** Scoped two-module edits, verification and promotion deliver in five controlled trials. **R3** Three real read-only audits reach valid synthesis with source-backed evidence. **R4** Normal pause, crash resume and cancellation agree across worktree, history, Inbox and process inventory. **R5** Full unit/type/lint/build baseline and clean/upgrade profile rehearsal pass. |
| Efficiency | **E1** Same-run capability check executes once and transient failures are bounded. **E2** Token and phase totals reconcile against live provider records including probes. **E3** Small job can use direct chat without unnecessary planner or executor work. **E4** Medium paired trials meet the declared throughput/token target. **E5** Keyring concurrency and disjoint worker overlap match the observed schedule without orphan processes. |
| Safety and isolation | **S1** Renderer sandbox and both trusted IPC paths pass package smoke. **S2** Qualified worker write scope, immutable acceptance harness and sentinel checks pass. **S3** Approvals bind project, plan, profile, command and role, and denied commands execute zero times. **S4** Dirty, conflict and interruption checks preserve target/index and journal recovery. **S5** Account routing, vault tests, no secret leakage and account removal limited to the disposable fixture are verified. |
| UX and clarity | **U1** Project selection, chat model picker and both windows are usable at cold startup. **U2** Delivery, test result and next action agree in the failed/staged/applied paths. **U3** Role readiness, quota and reasoning labels match the actual route. **U4** Narrow and wide operation, keyboard focus, tooltips and waiting states pass live. **U5** Paused, resumed, cancelled and approved runs remain comprehensible between history and Inbox. |

**Non-negotiable failures.** Blank stock window, unqualified worker confinement, false delivery, approved-scope bypass, overwritten user changes, lost accepted evidence, inconsistent successful Inbox record, or repeatable missing final on the advertised audit route. A control prompt, mocked route or conditional score leaves the corresponding live gate open.

## Verification cases and recovery boundaries

| Case | Setup and expected result | Existing test to extend or evidence to collect |
|---|---|---|
| Unapproved verification | Review disabled, harmless synthetic command omitted from project authority. Blocked exit -1 and zero host invocations. | `orchestrator.test.ts` authority cases and actual packaged typed IPC |
| Stale profile/plan | Review profile A, change digest, submit original approval. No dispatch or verification under stale authority. | IPC test plus real approval panel |
| Scoped role | Tested MXC with actual account and worktree. Known read/write proof succeeds only in authorized role. Other relevant fixture bytes stay intact. | `workerCapability.test.ts`, real repeat from packaged app |
| Empty provider final | Agy result SUCCESS with zero final bytes. Task unverified, downstream starts zero. Valid structured result accepts. | `cliProviders.test.ts`, `orchestrator.test.ts`, actual audit |
| Verification distinction | Baseline original tests pass while independent expectations fail. Integration needs both real changes and passing checks. | `verificationGate.test.ts` and staged/apply GUI with Git diff |
| Conflict | Destination edited after staging. Promotion reports path and preserves that edit, index and recoverable journal. | `patchPromoter.test.ts`, packaged conflict drill |
| Resume | Persist a1 before dispatch. Crash before terminal result. Retry uses a2, accepted waves never rerun. Inbox has correct project and outcome. | `orchestrationStore.test.ts`, combined store and live process drill |
| Process and artifact hygiene | Stock unsigned local candidate launches, closes child tree and excludes stale output. | Startup traces, process inventory and bounded ASAR entry-list check |
| Regression coverage | Normal Codex chat including reload, model choices, agent routes and usage persistence continue working. | Existing tests plus native GUI smoke on disposable profile |

Keep each change reviewable. Capture fixtures, artifact IDs and one evidence entry per gate. Where a change cannot pass, retain failed output and keep the affected role or release phase unqualified. To roll a change back, revert only its patch and re-run the nearest gate. Preserve userData and journals across rollback. Never apply Git reset or worktree cleanup to the owner's checkout as part of these QA workflows. Public signing, release-channel publication, administrator provisioning and paid/live trial expansion require authority appropriate to those steps.

## Executor prompt

```text
Work at C:/Users/user/Desktop/PROGRAMMING/MyClaud. Read docs/plans/2026-11-28-mya-windows-8-of-10-fix-plan.md and applicable project instructions. Use the detailed steps and current working tree, including the existing untracked orchestration code. Preserve pre-existing edits.

Implement only after authorization. Start with steps 00–02 and the real packaged cold-start gate. Use the proven electron-vite options for sandboxed preloads. Then qualify the Windows Codex backend from the app's real isolated account/worktree launcher, and qualify the Antigravity evidence route. Complete attempt persistence, pause/recovery, trustworthy acceptance/promotion, and the final telemetry/UI checks in dependency order.

Use the normal project entry points and a disposable Windows profile/worktree. Keep tests deterministic when exercising failure boundaries. Use real provider traffic only for the required authorized release qualification. Stop an affected phase if the sandbox or authority cannot be confirmed. Preserve approved source, current credentials and signed-in accounts. Keep public distribution separate.

For each step report changed files, baseline versus observed outcomes, the recovery path and open gates. Recalculate the four scores from the packaged candidate evidence. Report an 8/10 result only after all required gates pass.
```

