---
name: ticket-review
description: Independently review a webnvim PR diff and test suite for correctness, DRY/YAGNI, dead code, and security.
---

# Ticket Review

Audit an open PR in its worktree before auto-merge into `main`.

## Steps

1. Read the linked issue + Agent Brief (`gh issue view <num> --repo jarredbarber/webnvim --comments`) and the full PR diff (`gh pr diff <pr> --repo jarredbarber/webnvim`).
2. Run verification commands inside the PR worktree (`cargo test --workspace`, WASM build, `web` typecheck/build, `npx playwright test`). Never approve based on diff inspection alone.
3. Audit strictly across five dimensions:
   - **Acceptance criteria**: Every criterion in the issue and Agent Brief is met and tested via external behavior.
   - **Correctness & edge cases**: Concurrency, WebSocket cleanup, resize/reconnect races, error paths, Neovim test isolation.
   - **DRY**: No duplicated schemas, path validation, RPC constants, input encoding, or UI helpers across files or crates.
   - **YAGNI & dead code**: No unused exports, speculative abstractions, or unrequested features.
   - **Security**: Workspace root containment via `path_guard` on `/f/`, `/p/`, and `/api/images`; sandboxed `<iframe>` on the Markdown preview.
4. File separate `ready-for-agent` follow-up issues for any valid out-of-scope improvements discovered during review.
5. Submit the GitHub PR review (`gh pr review <pr> --repo jarredbarber/webnvim --approve -b "..."` or `--request-changes -b "..."` with exact actionable defects).

## Completion Criterion

All verification suites executed in the worktree and a GitHub PR review (`APPROVE` or `REQUEST_CHANGES`) posted.
