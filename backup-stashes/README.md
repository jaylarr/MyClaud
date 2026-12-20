# Backed-Up Local Git Stashes

These two local stashes were archived here on `backup/orchestration-windows-wip` before deleting the local repository copy.
Both stashes were originally created against base commit `0716a7e` (`Merge pull request #1 from Reyal335/step-8-popups`), so they conflicted with `HEAD` when tested via `git merge-tree` and are preserved as patches + exact untracked files instead of overwriting current code.

## Contents

1. **`stash@{0}` — `On feat/codex-gemini-providers: stash` (2026-11-18)**
   - Tracked changes patch: `stash-0-feat-codex-gemini-providers.patch` (18 files, +499 / -51)
   - Untracked files (`0324364`): `stash-0-untracked/`
     - `src/main/cliProviders.ts`
     - `src/main/providerAuth.ts`
     - `src/renderer/src/screens/LoginsScreen.css`
     - `src/renderer/src/screens/LoginsScreen.tsx`

2. **`stash@{1}` — `On main: WIP: codex-gemini-providers` (2026-11-13)**
   - Tracked changes patch: `stash-1-main-wip-codex-gemini-providers.patch` (6 files, +230 / -33)
   - Untracked files (`349fd0e`): `stash-1-untracked/`
     - `src/main/cliProviders.ts`

## Restoring a Stash Later

```bash
git checkout 0716a7e -b restore-stash-0
git apply backup-stashes/stash-0-feat-codex-gemini-providers.patch
# copy files from backup-stashes/stash-0-untracked/ as needed
```
