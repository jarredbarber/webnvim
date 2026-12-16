---
name: epic-review
description: Perform a holistic end-of-epic audit of main for dead code, bugs, DRY/YAGNI violations, and test gaps, filing follow-up tickets.
---

# Epic Review

Audit `main` holistically once an Epic's tickets are merged.

## Steps

1. Update `main` cleanly and inspect the Epic issue, its closed sub-issues, and the full codebase (`crates/`, `lua/`, `web/`, `scripts/`).
2. Run the full verification suite on `main` (`cargo test --workspace`, WASM build, `web` typecheck/build, `npx playwright test`).
3. Hunt across module boundaries for:
   - **DRY violations**: Logic repeated in two or more places (schemas, path checks, RPC message parsing, coordinate math, CSS/layout tokens, input/touch handlers).
   - **Dead code & YAGNI**: Unused functions, stale feature flags, redundant wrappers, unused dependencies.
   - **Bugs & race conditions**: Unhandled disconnects, memory/process leaks on `nvim` child processes, resize/scroll sync glitches, mobile viewport bugs.
   - **Test gaps**: Missing external-behavior tests across Daemon, WASM, or Playwright seams.
4. For every concrete defect or refactor opportunity found, create a `ready-for-agent` follow-up issue labeled `refactor` or `bug` plus the epic label (`epic:<slug>`), linked as a sub-issue of the Epic.
5. Post a concise holistic audit summary comment on the Epic Review issue (and close the Epic Review issue or mark it ready to close once follow-ups are filed).

## Completion Criterion

Full test suite verified on `main`, holistic audit comment posted on the Epic Review issue, and all discovered issues tracked as `ready-for-agent` tickets.
