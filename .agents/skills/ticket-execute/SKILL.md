---
name: ticket-execute
description: Implement a triaged webnvim ticket inside an isolated git worktree using TDD, verify all affected seams, and open a PR.
---

# Ticket Execute

Deliver a complete vertical slice for one GitHub issue inside its assigned git worktree.

## Steps

1. Read `AGENTS.md`, the target issue (`gh issue view <num> --repo jarredbarber/webnvim --comments`), and its Agent Brief comment.
2. Confirm you are working exclusively inside the assigned worktree directory and branch (`git status`, `git branch --show-current`).
3. Inspect existing shared modules first (`webnvim-protocol`, `path_guard`, `web/src/input`, `web/src/net`, `web/src/ui`, `lua/webnvim`) and extend them rather than duplicating schemas, validation, or input/network logic.
4. Write failing tests first (TDD) at the highest relevant testing seams:
   - Rust Daemon integration tests against real `nvim --headless` (using `--clean-nvim` or temp `XDG_CONFIG_HOME`).
   - WASM core unit tests (`cargo test -p webnvim-wasm` / `cargo test --workspace`).
   - Playwright E2E tests in `web/tests/` against real `webnvim-daemon` + real `nvim --headless`.
5. Implement cleanly until all affected builds, typechecks, and tests pass:
   - `cargo test --workspace`
   - `wasm-pack build crates/webnvim-wasm --target web --out-dir ../../web/src/wasm-pkg` (once WASM crate exists)
   - `cd web && npm run typecheck && npm run build && npx playwright test` (once web package exists)
6. Commit focused changes, push the branch (`git push -u origin <branch>`), and open a PR via `gh pr create --repo jarredbarber/webnvim --base main` with `Closes #<num>` in the PR body.

## Completion Criterion

All builds, typechecks, and test suites pass cleanly in the worktree, branch is pushed, and the PR is open with `Closes #<num>`.
