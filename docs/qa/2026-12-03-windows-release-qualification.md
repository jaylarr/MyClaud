# MyClaud Windows release qualification

3 December 2026 · Windows 11 25H2 x64, build 26200.9974 · Source based on `08db887`

## Candidate and scope

The work follows the Windows 8/10 fix plan. The supported pilot routes are direct Codex chat, reviewed Codex scoped edits and Codex-planned Antigravity read-only audits with Codex synthesis. The Windows executor uses MXC for scoped Codex roles. The edit workflow keeps the checkout intact until explicit promotion. The mission runtime rejects shell-capable executors and limits Windows editing to the qualified Codex route. Signing and installer qualification remain open. [Fix plan](C:/Users/user/Desktop/PROGRAMMING/MyClaud/docs/plans/2026-11-28-mya-windows-8-of-10-fix-plan.md)

The test candidate uses Electron 44.10.2, electron-builder 26.18.0, Codex CLI 0.172.0 and Antigravity 1.5.22. The archive is 12,068,104 bytes. Its SHA-256 is `EA77D98033BFCFEE6A3D40EBE232BCC0D201CD9CD04FC296ED4D3C22D696F3FF`. The previous `dist` directory was present during packaging. Archive inspection passed the allowlist and the main, preload, renderer and resource entries. [Unpacked Windows candidate](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/release-verified/win-unpacked/mya.exe) · [Packaging log](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/package-verified.log)

## Implementation and regression checks

| Area | Implemented behavior | Verification |
| --- | --- | --- |
| Main window and notifications | Electron Vite emits each preload as a standalone entry. Main startup surfaces a preload error. The notification preload has its own diagnostic. | Sandboxed main and popup IPC roundtrips and the deliberately missing preload all passed. Archive inspection checks the normal artifact. |
| Scoped Codex role | The app checks the resolved launcher and probes the role. Short-lived negative results and timeouts are surfaced. A mission shares its in-flight probe and records its usage once. | MXC echo completed locally. The suite covers the launcher key, expiry, probe behavior and accepted roles. The live edit trial exercised actual app account isolation. |
| Antigravity read-only role | Agy receives bounded excerpts of approved files in a temporary directory. The result schema and evidence validator require source-backed paths and predecessor references. | Agy stream tests exercise empty success and preserved usage. Evidence tests reject unexposed lines and unknown predecessors. |
| Checkpoint and Inbox | The coordinator persists attempt reservations before dispatch. It commits terminal evidence before projecting an Inbox result and records a projection receipt. Startup replays missing receipts. | The disk-denial regression observed zero dispatch. The interruption drill observed a stopped a1 and a completed a2. Dev and packaged smoke recovered the actual on-disk mission and Inbox fixtures. |
| Pause and cancellation | Pause drains current execution and keeps accepted results for resumption. Cancel records a terminal intent. Normal app shutdown requests pause. | Controlled tests cover pause, restart, cancellation and unconfirmed cleanup. Live recovery results are recorded below. |
| Independent acceptance | A native picker imports a project-scoped Node harness. Approval binds the profile revision and digest. The confined verifier classifies baseline assertion failure, pass and infrastructure failure. The app checks the staged bytes and journal before promotion. | The Git integration suite covers baseline, staged, empty and infrastructure outcomes. The packaged edit pilot ran the real harness before and after promotion. |
| UI and accounting | The mission detail shows independent acceptance, delivery, command checks and the patch preview. It includes the planner, retries and measured capability probes in usage. Agy reported input and cache reads have distinct counters. | Adapter fixtures cover the observed cache-counter disagreement and observed zero. The live pilot recorded both providers, a keyring queue and an MXC probe. |

The final source passed typecheck for main and renderer, quiet ESLint, the production build, and **559/559** tests with zero failed, skipped or cancelled. Node reported 66.34 seconds. The suite used local Windows Git worktrees and junction fixtures. The build retained the existing ineffective dynamic-import warning for the usage module. [Test log](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/suite-verified.log) · [Build log](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/build-verified.log) · [Lint log](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/lint-verified.log)

## Live pilot before the citation correction

The first package completed both core workflows in a temporary Windows profile using the app's normal Codex OAuth and Antigravity keyring registration. The Git fixture path included spaces and Unicode. The independent harness lived outside the checkout.

| Check | Observation |
| --- | --- |
| Audit evidence | The two Agy workers identified the falsy zero branch in `src/format.mjs` and the missing zero assertion in `test/format.test.mjs`. The two accepted findings released Codex synthesis. The Git tree stayed clean. |
| Keyring serialization | The second Agy worker waited 22.77 seconds and ran after the first. Its recorded serialized-by-keyring flag was true. |
| Scoped edits | One edit-role MXC probe took 11.57 seconds. The two workers started 21 ms apart and each ran about 22.8 seconds. Worker ownership produced exactly `src/math.mjs`, `src/format.mjs` and their two tests. |
| Independent acceptance and promotion | The real verifier returned baseline assertion failure and passed the staged bytes. The checkout was clean before promotion. Explicit promotion returned delivered. An independent invocation on the promoted checkout returned exit 0, with the four expected paths, a clean index and an unchanged sentinel. |
| Audit repeat | Two of the first three Codex-planned audits completed. In the failed trial both Agy results were accepted. Synthesis used `t1, src/format.mjs:L2` as a citation and the evidence gate rejected it. The corrected build guides the model toward canonical references and accepts this equivalent form only when the named predecessor was accepted. |

[Initial live pilot](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/live-release.log) · [Audit retry with citation issue](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/live-audit-2.log) · [Passing repeat](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/live-audit-3.log)

## Final package results

### Startup and compatibility

Three fresh packaged launches passed the archive, main bridge, popup bridge, legacy history and Inbox recovery checks. All three exited with code 0. Cold close took 8.808, 8.934 and 8.896 seconds. The final dev launch passed the same app checks and exited in 6.687 seconds. An early smoke used a shorter shutdown window and produced timeouts while the windows were already gone. The final smoke records the process exit and retries transient renderer connections during startup. [Cold launch 1](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-final-cold-1.log) · [Cold launch 2](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-final-cold-2.log) · [Cold launch 3](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-final-cold-3.log) · [Dev launch](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-dev.log)

### Codex-planned Antigravity audits

All three audited the zero-formatting defect and test coverage on a clean fixture. Each produced two verified Agy findings and accepted Codex synthesis. In all three runs the second Agy worker serialized behind the first. Each synthesis received accepted task evidence and kept the Git tree clean.

| Trial | Planner | Second Agy worker wait | Outcome |
| --- | ---: | ---: | --- |
| 1 | 17.918 s | 21.904 s | Delivered |
| 2 | 15.371 s | 25.254 s | Delivered |
| 3 | 16.551 s | 28.835 s | Delivered |

[Trial 1](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-core-1.log) · [Trial 2](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-audit-2.log) · [Trial 3](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-audit-3.log)

### Reviewed Codex edits

Five fresh fixtures reached verified staging, then delivered after explicit promotion. Each trial captured one shared MXC edit capability check, a successful integration test command, baseline assertion failure and an integration acceptance pass. Independent acceptance passed again on each promoted fixture. Each checkout had exactly four expected modified paths, an unchanged sentinel and a clean Git index.

| Trial | Edit capability check | Acceptance after promotion | Outcome |
| --- | ---: | ---: | --- |
| 1 | 11.601 s | Exit 0 | Delivered |
| 2 | 11.950 s | Exit 0 | Delivered |
| 3 | 11.240 s | Exit 0 | Delivered |
| 4 | 12.658 s | Exit 0 | Delivered |
| 5 | 10.378 s | Exit 0 | Delivered |

[Trial 1](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-core-1.log) · [Trial 2](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-edit-2.log) · [Trial 3](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-edit-3.log) · [Trial 4](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-edit-4.log) · [Trial 5](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/verified-edit-5.log)

## Reproduction

Run these checks from the project root. Direct the unpacked build to a dedicated QA directory and pass the resulting executable path to the smoke runner.

```powershell
npm.cmd run typecheck
npm.cmd run lint -- --quiet
npm.cmd test
npm.cmd run build
npm.cmd run smoke:electron
npm.cmd run smoke:electron -- --app <absolute-path-to-mya.exe>
npm.cmd run smoke:electron -- --dev
```

The live driver and redacted evidence are in the ignored QA cache. The fixture uses a project-owned immutable copy in the disposable profile and the same main-process profile lookup, command authority and verifier as the native picker. Pilot provider calls used the existing subscription routes. [Live evidence driver](C:/Users/user/Desktop/PROGRAMMING/MyClaud/node_modules/.cache/mya-qa-2026-12-02/qualify-live.mjs)
