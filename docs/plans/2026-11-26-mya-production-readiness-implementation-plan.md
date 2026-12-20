# Mya production-readiness implementation plan
26 November 2026 · READY for local implementation · Windows desktop first

**Release decision.** Keep unattended editing behind a release gate. The first milestone is a supervised run that either delivers a verified result or tells the user exactly why it stopped. The second milestone is safe unattended execution with repeatable evidence from a packaged build.

**Target** C:\Users\user\Desktop\PROGRAMMING\MyClaud, main at a09edf2, including its working tree. The orchestration implementation is largely untracked. A checkout of the commit alone is insufficient. The audit recorded 37 modified and 38 untracked paths before this plan. Read CLAUDE.md for main/preload/renderer boundaries and the agent Markdown convention. The supporting local report is C:\temp\mya-e2e-sandbox\QA_REPORT.md. The fixture itself was removed.

### Why this order

| Windows observation | Decision | Proof required |
|---|---|---|
| Three Gemini workers returned intentions. Each was marked completed. Codex spent 207,674 input tokens attempting consolidation. | Fix result parsing, delivery evidence and dependency release together. | An empty or unsupported handoff stops the dependent task before provider dispatch. |
| Two scoped Codex workers started 2 ms apart. Both failed to access the workspace. Ordinary chat delivered both functions. | Diagnose the actual scoped Windows process before tuning concurrency. | A real restricted worker reads a fixture, writes an owned change and passes an independent test. |
| The feature run failed but displayed Passed (1). Both original tests still passed on the untouched checkout. | Expose separate command and delivery verdicts. | A green baseline plus an empty diff cannot satisfy an implementation task. |
| A cancelled run stored completed tasks, including “(no output)”. A two-wave resume did preserve the first wave. | Give cancellation precedence and persist accepted work durably. | A late child event cannot resurrect a cancelled task or duplicate an Inbox item. |
| The full suite first passed 469/470 and later 470/470. | Remove the usage-write race and keep the initial failure in regression evidence. | Fresh store reload immediately after flush returns both accounts under load. |
| One feature comparison cost 294,340 tokens in orchestration versus 177,135 in chat. | Establish correctness before optimizing. | Compare elapsed time and tokens per **accepted** feature across repeated matched trials. |

### Scope and preserved behavior

The initial release target is an existing Windows user with local projects and separately configured provider accounts. Preserve normal chat, Ctrl+R reattachment, account-specific credentials, provider model discovery, the dedicated orchestration screen, plan review, per-task overrides, the Antigravity keyring concurrency limit and scope moves through agent-routing.json. Keep the current pixel styling. Customer files, global credentials and user-authored Markdown are outside the QA fixture. Use synthetic profiles for destructive and migration tests. Public distribution, signing, additional OS support and paid live-provider qualification are distinct release activities.

### Ownership and delivery sequence

| Checkpoint | Primary implementation files | Exit condition |
|---|---|---|
| [ ] S0 Reproducible baseline | package.json, existing main/shared tests | New executor can reproduce both reported failures offline |
| [ ] S1 Authoritative outcomes | src/shared/orchestration.ts, src/main/orchestrator.ts, src/main/orchestratorRuntime.ts, src/main/cliProviders.ts | No fabricated completion in run, dependencies or Inbox |
| [ ] S2 Scoped Windows execution | src/main/cliArgs.ts, cliProviders.ts, orchestratorRuntime.ts, accountRegistry.ts | Verified restricted capability or actionable block |
| [ ] S3 Authority and recovery | src/main/ipc.ts, orchestrator.ts, orchestrationStore.ts, verificationGate.ts, src/shared/ipc.ts, src/preload/index.ts | Same permission decision on launch, approval and resume |
| [ ] S4 Isolated edits | src/main/executionPool.ts, orchestrator.ts, verificationGate.ts; new src/main/taskWorkspace.ts | A worker’s output can be attributed and discarded independently |
| [ ] S5 Acceptance and promotion | verificationGate.ts, orchestrator.ts, orchestrationStore.ts | Only accepted changes reach the target project |
| [ ] S6 Provider and storage reliability | src/main/accountAuth.ts, accountRegistry.ts, credentialVault.ts, usageStore.ts, usage.test.ts | Account readiness is scoped and durable |
| [ ] S7 Operator experience | src/renderer/src/screens/OrchestrateScreen.tsx and CSS, AccountScreen.tsx, components/Sidebar.tsx | Every terminal state explains the outcome and next action |
| [ ] S8 Efficiency | src/main/orchestrationBenchmark.ts, executionPool.ts, orchestrator.ts | Reproducible cost and latency evidence |
| [ ] S9 Release qualification | package.json, electron-builder.yml, packaged Electron app | Candidate passes the supported Windows matrix and recovery drill |

Paths shortened after their first occurrence inherit their listed directory. Steps S0–S5 form the critical path. S6 can proceed after S0. S7 consumes the final state and evidence contracts. Start S8 instrumentation alongside S1, then measure the completed path. Each checkbox represents a reviewable change with its own rollback boundary.

### S0 · Freeze the baseline and build a safe rehearsal

1. From the target root record branch, HEAD, porcelain status, Node/npm/Electron versions and installed lockfile versions. Confirm the untracked coordinator, runtime and tests exist. Preserve their content. Use the actual working tree for the baseline. Avoid staging unrelated files.
2. Run the commands below individually in PowerShell. Record exit code and elapsed time. The audit’s timed repeat measured 16.198 s, 32.731 s, 5.778 s and 18.293 s respectively. Those are historical observations.
   
       npm.cmd run typecheck
       npx.cmd --no-install eslint . --quiet
       npm.cmd test
       npm.cmd run build

3. Extend orchestrator.test.ts using its injected planner, worker, stores and test directories. Seed two modules and two initially passing tests. Put an immutable acceptance test outside the worker’s editable directory. Add a read-only audit fixture with a known zero-formatting defect and an expected file reference. Use a deterministic fake clock and deferred promises for concurrency tests.
4. Add failing regression cases for intention-only text, invalid status, empty output after abort, a completed-looking edit with no patch, a planner returning direct mode for an explicit coding goal, and a green baseline with missing exports. Capture which assertions fail on the current tree. Never put raw provider responses from a real account into fixtures.

**Gate:** focused tests fail for the expected semantic reasons. If the checkout behaves differently, retain the observed baseline and update only the corresponding assumption.

### S1 · Make one component responsible for completion

At parseWorkerResultJson, use the existing TaskResult and unverified status. Require a single final structured result, a supported status and a nonempty summary. Parse the final payload from the adapter’s final response, keeping progress text and tool traces separate. Treat ambiguous, malformed, empty or unsupported results as unverified. Keep sanitized explanations bounded. A worker’s valid “blocked” or “failed” should preserve its reason. A parseable success is a candidate for host validation.

For read-only work, propose an optional structured finding with project-relative path, observation and evidence reference. Validate paths against the task’s permitted read scope and resolve evidence against the captured input or a tool-read record. For an audit that genuinely finds nothing, require what was inspected and the basis for that conclusion. For synthesis, require references to accepted predecessor handoffs. A sentence classifier or a keyword ban would reject legitimate findings and still admit fabricated ones.

In the coordinator, finalize in this order: cancellation or superseded attempt, provider failure, parse outcome, scope/evidence validation, persisted task result, Inbox lifecycle notification, dependent release. Permit dependencies to run only when every prerequisite is accepted. Inspect every consumer of unverified, including overall status, progress counts, compact summary and Inbox mapping. Set the existing run status to failed with a specific delivery reason if required work is unverified. A direct response can fulfill an informational request. An explicit edit or delegation request needs a plan or an operator-visible request to change mode.

**Tests:** one terminal outcome per task/attempt, zero dependent invocations after failed evidence, useful findings accepted from each adapter fixture, partial streams never treated as final, one Inbox item after duplicate terminal events. Preserve zero-token versus unreported usage.

### S2 · Diagnose the restricted worker on Windows

The QA run established a failure to access files. It did not identify an ACL, launcher or SDK defect. Trace the same path as a real task: routed account → isolated child environment → resolved binary → role-specific arguments → child working directory → tool response. Record only operation, provider/CLI version, role, redacted path category, OS error code, exit code and stage. Capture the origin of DEP0190 separately. Trace shell-enabled launch sites before changing invocation semantics for Windows command shims.

Use the same disposable fixture under a normal user project directory and under C:\temp. Test read-only and workspace-edit with each supported Windows adapter. Probe a known fixture read, a write in a disposable owned directory, cleanup and access to an unrelated sentinel through ordinary permitted operations. Record whether failure occurred before spawn, during authenticated startup or inside the file tool. Distinguish provider quota and keyring access from filesystem denial. Change the smallest confirmed cause and add its corresponding regression. Keep privileges, user ACLs and real credential files intact.

Add a capability result keyed by provider, binary version, account ID, role and workspace identity. Invalidate after login, project changes, binary changes or permission failures. Perform cheap local checks before planning; run an authenticated capability probe when the chosen worker needs an unverified capability. Bound its duration and count usage. One unsupported worker should disable that choice with a reason while other qualified choices remain available. Never silently substitute a less restrictive mode, account or billing type.

**Gate:** supervised Windows edit passes on a clean fixture, with an independently verified diff. If the provider cannot enforce the required role, keep the adapter available for its qualified roles and mark this role unsupported.

### S3 · Bind approvals to a specific plan and make interruption deterministic

Trace OrchestrationStart in ipc.ts through both supplied-plan and generated-plan paths. Compute command authority in main for every entry point. Represent authority explicitly as automatic project allowlist or a reviewed immutable plan. Persist approved commands, working directory identity, task roles, targets, plan digest and approval revision. Validate once more immediately before dispatch. Changes outside the approved revision require review. A missing policy or a legacy record defaults to review. Avoid using an absent Set as implicit approval. Display exactly which commands will run and where before “Approve & run”.

Centralize state transitions in orchestrator.ts. Identify every child, callback and queued lease by run ID, task ID and attempt number. Persist the cancellation intent first, stop admission, signal only owned children, wait for termination with a bounded timeout, release leases and publish the final state. Distinguish tasks accepted before cancel from in-flight and never-started tasks. If child cleanup cannot be confirmed, retain a cleanup-required reason and block conflicting new writes. Use the same outcome for Inbox and run history.

Extend orchestrationStore.ts additively with a format version, attempt identity, policy revision and accepted-result evidence. Serialize meaningful checkpoints before UI acknowledgment, coalesce transient telemetry separately. Retention of 50 records must preserve active, paused and recovery-required runs. On resume reacquire leases, revalidate project, baseline and approvals, and reuse only durably accepted tasks. Legacy completed records remain readable with “evidence unavailable”; legacy interrupted edits return to review. Verify reads of partially written and unknown-version files preserve the original data for recovery.

**Gate:** inject interruption before dispatch, during execution, after validation and before terminal notification. Reopen twice. Expect zero duplicate effects, preserved wave one, accurate wave two, and exactly one Inbox result. Exercise automatic command rejection with a benign deterministic plan through the same policy entry point and assert zero host invocations.

### S4 · Give each edit task an attributable workspace

For the first unattended editing release, support clean Git projects with explicit non-overlapping owned paths. A dirty or non-Git project can still use normal chat or qualified read-only missions. Explain the edit limitation before launch. Record HEAD, project identity and scoped file hashes. Preserve user changes if the target changes later.

Implement the new taskWorkspace.ts in main. Allocate a private temporary Git worktree per editing task at the mission baseline, with unique run/attempt directories. Route every provider’s cwd and allowed write root to that workspace. Keep secrets and account state outside it. Prevent path traversal, symlink/junction escapes, case aliases and writes through shared Git metadata using host isolation and canonical path checks. A worktree alone provides diff provenance, not OS containment. If the adapter cannot confine writes, decline unattended editing. Retain the existing global and per-account pool caps.

After execution, enumerate tracked modifications, deletions and untracked additions. Validate each against that single task’s scope. Reject unexpected file types, cross-task changes or ambiguous renames before collecting a patch. Read-only workers use a confined baseline view. Discard rejected private changes inside their verified owned temp root. Keep a manifest for crash recovery. Avoid restoring a snapshot over the user’s active checkout.

**Gate:** concurrent disjoint workers pass; colliding directories serialize or are rejected. Exercise spaces, Unicode, rename/delete, untracked files, binary and large files, locked files, nested paths and concurrent user edits. Compare contents and Git index of the user checkout before/after every rejected case. If containment or provenance is uncertain, retain supervised mode.

### S5 · Verify behavior, then promote the accepted patch

Distinguish worker output, host command result, acceptance evidence and final delivery. Add optional delivery evidence to persisted TaskResult (schema version, baseline revision, validated changed paths, acceptance-check IDs and outcomes). The main process owns these fields. Provider output cannot set them. Keep plan acceptanceCriteria for human review. Bind executable acceptance checks to trusted project settings or explicit review. When a requirement is subjective or lacks a reliable independent check, show “Needs human verification” and keep the change staged.

Assemble validated patches in one integration worktree in dependency order. Run the approved commands there and show output tails with redaction. For the two-function fixture, assert both exports and representative boundary behavior from the immutable test harness. Demonstrate that these checks fail on baseline and pass on the integration tree. Allow a genuinely already-satisfied request to finish with explicit evidence that the baseline satisfied every acceptance criterion. An empty patch alone proves nothing.

Before promotion, acquire an exclusive project lease and recheck HEAD, index and affected file hashes. Keep generated patches and a promotion journal until every content change is durable. Record pre/post hashes and progress for each affected path. On interruption distinguish preimage, expected postimage and unexpected user changes; resume only unambiguous writes. Surface a conflict with the staged patch if a user edited a path. Preserve staging state. Clean only artifacts owned by this run after successful promotion or explicit discard.

**Gate:** verify the integrated feature, acceptance failure with an unchanged target, interrupted multi-file promotion, full disk, an externally modified destination and retry after restart. Every final state identifies whether files actually reached the project.

### S6 · Qualify accounts and credential persistence

In accountAuth.ts and accountRegistry.ts separate installation, authentication and role capability. Startup detection of agy may create a discoverable account, but a successful identity/model probe supplies readiness. Refresh should preserve last-known status through a transient timeout and display freshness/error separately. Keep isolated credential directories and OS-encrypted API keys. No credential values in errors, tooltips, fixtures or diagnostics. Distinguish unauthenticated from unavailable keyring, unavailable binary and exhausted quota.

In usageStore.ts expose an awaitable flush covering all previously enqueued writes. Surface disk-write errors; await critical pending writes on orderly shutdown with a bound. Replace the 40 ms timeout in usage.test.ts with the persistence boundary. Exercise simultaneous account updates, reload, failed write and retry. Run that test repeatedly under load alongside the full suite.

Use a synthetic profile for account creation, rename, removal, API-key migration, unavailable encryption and interrupted migration. Verify account IDs, masked hints and child environment boundaries via assertions. Test that only the removed account’s resolved directory is deleted. Keep agent routing in agent-routing.json and verify scope move/delete with separate synthetic global and project directories. Qualify Claude with an authorized test credential before enabling its live adapter in the release matrix.

### S7 · Make the operator’s next decision obvious

In OrchestrateScreen.tsx show run outcome first, then delivery state and command checks. Example for the reported failure: **Feature incomplete · 0 of 2 changes applied**; beneath it, **npm test passed · 2 existing tests**. On blocked runs show the failing role, reason and one available action (choose a capable worker, review staged changes, or retry after quota reset). Terminal runs must never show “Planning...” as their current phase. For direct responses, identify that zero workers ran. Keep run-specific draft overrides and expanded traces keyed by run and task IDs.

Expose exact model, tier and usage by keyboard focus as well as hover. Label cached input as part of input, distinguish unknown usage from zero and avoid claiming healthy quota without evidence. Render queue time separately for a serialized keyring. In AccountScreen.tsx scope the signed-out message to its provider. Preserve chat reload, the project breadcrumb, starter chips and readable role labels.

**GUI acceptance:** wide 1280×800, approximately 960 px native width, 950 px renderer width, keyboard-only, increased text size and reduced motion. Hover/focus both end cards near viewport edges; check full tooltip visibility, scroll and focus return. Switch among three runs plus New Mission; test planning, approval, running, empty, blocked, paused, cancelled and failed states. Verify exact count/dot updates on CHAT and stable Inbox records. Prefer synthetic names for screenshots.

### S8 · Measure cost per delivered task

Instrument queue entry, lease grant, child spawn, first activity, first useful output, completion, verification, promotion and human approval separately. Keep attempt-level input, cached input, output and optional cost. Aggregate once per attempt, including failed work. Use elapsed monotonic times within a process and persisted wall times across restarts. Never add cached input to total input twice. Persist numeric or bounded sanitized telemetry rather than full provider transcripts by default.

Extend orchestrationBenchmark.ts with separate deterministic scheduling and opt-in live comparison modes. Use identical baseline, model, effort, account, goal and acceptance checks. Alternate trial order, record warm/cold cache, quota, retries and user interventions. Include the original tiny feature, a larger disjoint feature, a read-only audit and a dependent synthesis. Report accepted trials/attempted trials, median and range, and tokens per accepted result. A failed trial still contributes cost. The mock benchmark’s fixed sleeps cannot establish production benefit.

Route simple work to a supervised direct path when delegation has no measured benefit. Keep the user’s explicit team choice visible. Supply each worker only its assigned context and accepted predecessor findings. Permit at most one repair attempt for a recoverable, diagnosed failure with new information and remaining budget. Quota, invalid credentials, scope denial and cancellation should stop further spending. Proposed release targets: zero false completions; at least five matched trials per promoted workflow; enable a parallel performance claim only when median wall time improves at equal acceptance and the observed token tradeoff is disclosed. Recalibrate numerical efficiency targets after the first comparable sample.

### S9 · Qualify a release artifact and stage rollout

Run typecheck, ESLint, the complete tests and build from S0. Use npm.cmd run build:unpack for a packaged smoke test and npm.cmd run build:win for an installer candidate. Inspect packaged resources for test fixtures, environment files and secrets. Exercise fresh install, upgrade from a copy of the current profile, relaunch after interruption, uninstall/reinstall and recovery from a failed upgrade on a disposable Windows user. Confirm the packaged renderer has no dev server dependency and provider discovery works with a normal desktop PATH. Audit Electron main/preload IPC sender validation, navigation restrictions, exposed operations and production debug settings before signing.

electron-builder.yml currently contains a generic app ID and example update URL. Preserve installed app/profile identity while deciding distribution identity; changing either requires an upgrade/migration rehearsal. Public installer signing identity, release channel and update ownership require owner decisions **before public distribution**. Validate actual signatures on a clean Windows host, disable placeholder update behavior, and rehearse rollback to a compatible build using synthetic profile backups. Keep macOS/Linux outside the qualified support list until tested independently.

| Promotion | Required evidence | Hold or rollback trigger |
|---|---|---|
| Internal supervised pilot | S0–S3 and S6–S7 green for selected read-only provider roles; accurate delivery labels | Any false completion, account crossover or lost accepted result |
| Supervised editing pilot | S4–S5 complete; two-module feature accepted from real scoped workers; conflict and interruption drills pass | Unowned edit, partial promotion without recoverable journal, or baseline-only false pass |
| Unattended Windows candidate | Every enabled provider/role combination passes end-to-end, deterministic negative cases, cancellation cleanup and packaged upgrade; S8 trial results attached | Disable affected role or editing mode, preserve staged patches and diagnostics |
| Public release | Signed installer, supported provider/version matrix, owner-approved delivery channel, verified recovery instructions | Withdraw that release channel and restore the last qualified binary/profile pair through the rehearsed procedure |

For each gate record revision plus working-tree provenance, OS/CLI versions, fixture digest, exact steps, outcomes, permissions, elapsed times, tokens and redacted diagnostics. Assign the implementation owner to fix failures and a separate release reviewer to reproduce acceptance from a clean packaged install. A flaky pass requires diagnosis. A missing live credential limits the advertised support matrix. Local implementation can start immediately.

### Executor handoff

```text
Work at C:\Users\user\Desktop\PROGRAMMING\MyClaud. Read docs/plans/2026-11-26-mya-production-readiness-implementation-plan.md and the applicable project instructions. Start with S0 against the existing working tree, including untracked orchestration files. Under implementation authorization, follow S1–S9 in dependency order. Use the source anchors, protect existing user changes and maintain the checklist. At each checkpoint record exact results and recovery evidence. If a role fails its confinement or delivery checks, keep it disabled for unattended use. Stop the affected phase if checked-out contracts materially differ or live access/distribution authority is missing. Leave external publishing to the authorized release step. Report changed paths, verified gates, unresolved provider/platform limitations and the next release decision.
```

