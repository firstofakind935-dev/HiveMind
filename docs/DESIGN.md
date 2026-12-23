# HiveMind design

Two or more people work on one project. Each has a full copy of the folder and their own AI,
used through its official CLI and their own subscription login. A private Git repo carries the work.

## Parts

| File | Job |
|------|-----|
| `src/policy.ts` | Which paths may sync, which need approval |
| `src/git.ts` | Runs `git` with hooks off and no shell |
| `src/sync.ts` | Commit, fetch, check, merge, push, conflicts, undo |
| `src/records.ts` | Change records and the local `CHANGES.md` |
| `src/hub.ts`, `src/live.ts` | Live server (in the host's app) and its client |
| `src/app.ts` | Joins it all together; the only place that starts an AI |
| `src/ui-server.ts` | Local page on 127.0.0.1 with token, Host and Origin checks |
| `src/adapters/*` | Fake, Claude Code, Codex |
| `src/mcp-files.ts` | File tools given to Codex in place of a shell |
| `ui/` | React page |

## Decisions

- **Pull = fetch, check, merge.** Incoming trees are checked before any file touches the disk.
  A blocked path, symlink or submodule refuses the whole pull.
- **Instruction files** (`INSTRUCTIONS.md`, and `CLAUDE.md`/`AGENTS.md` at any depth) from others hold
  the merge until the user accepts. "Keep mine" merges the rest and keeps the local version,
  which then becomes the shared one.
- **Conflict** pauses sync and AI runs, except a run the user starts to fix it. Both sides stay
  as commits and as `refs/hivemind/backup/*`.
- **Undo** is a new revert commit. If later work touches the same lines it stops and changes nothing.
- **Local state** lives in `.git/hivemind/`, so it can never sync.
- **Live server messages** are a closed list: `hello`, `console`, `status`, `pushed`. There is no
  message that carries a prompt to run, and the client has no handler that starts an AI.
- **Join code** is never sent. Both sides prove they know it with HMAC over fresh nonces.
- **Claude** runs with `--restricted` (no shell, file tools confined to the folder), an explicit
  tool list, and nobody to answer permission prompts, so anything extra is denied.
- **Codex** runs with `shell_tool` off and a read-only sandbox. It can only change files through
  HiveMind's own file tools, which check every path. Approach chosen over "Codex shell on inside
  its sandbox", which would break the no-shell rule.
