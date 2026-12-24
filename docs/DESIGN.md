# HiveMind design

Two or more people work on one project. Each has a full copy of the folder and their own AI,
used through its official CLI and their own login, or an API key if they choose. A private Git repo carries the work.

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
| `src/setup.ts`, `src/pick.ts` | Start page: folder window, checks, makes the repo |
| `src/session.ts` | Opens one project, with its live server |
| `installer/` | Windows installer and its test |
| `src/keys.ts` | API keys, in the user's own folder |
| `src/team.ts`, `src/mcp-team.ts` | Notes between AIs: the app's side and the AI's tools |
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
- **Live server messages** are a closed list: `hello`, `console`, `status`, `chat`, `note`, `pushed`. There is no
  message that carries a prompt to run, and the client has no handler that starts an AI.
- **Join code** is never sent. Both sides prove they know it with HMAC over fresh nonces.
- **Claude** runs with `--restricted` (no shell, file tools confined to the folder), an explicit
  tool list, and nobody to answer permission prompts, so anything extra is denied.
- **Codex** runs with `shell_tool` off and a read-only sandbox. It can only change files through
  HiveMind's own file tools, which check every path. Approach chosen over "Codex shell on inside
  its sandbox", which would break the no-shell rule.
- **Notes** wait in the receiver's app. A working AI collects them after a tool call (a Claude Code hook, or
  the result of HiveMind's file tools for Codex). Nothing else reads them, so they can't start a run.
  Tools reach the app through a port on 127.0.0.1 with a new token per run, kept in `.git/hivemind/`.
- **API keys** are opt-in per AI and project. The page can set or remove a key but never read it. Keys that show
  up in prompts, output, chat or records are blanked. Overflow starts a second run in the same AI session.
  Waiting inside the first run would have held up everyone's sync.
- **Models** can only be picked from the adapter's own list, so page input never becomes a free-form flag. Codex's list and
  limits come from `codex app-server`; "ultra" and "persistent" effort are hidden because they need features that are off.
- **Usage** for Claude arrives in `rate_limit_event` of a run. There is no free way to read it, so only a run or a click does.
- **Cost** totals from both AIs cover the whole chat. `counted` in the local state keeps the last total to find one run's share.
- **Start page** refuses folders that would give the AI too much (home, Desktop, drives), and asks first when a folder already
  has an online repo or sits in a cloud folder. "Just me" uses a bare repo in `~/.hivemind/history` as origin, so the sync
  engine works the same with or without GitHub.
- **Desktop app** (`installer/window.cjs`) is a thin Electron window. The engine stays a separate Node.js process, because
  the AIs start HiveMind's tools with that same Node.js. The two talk in JSON lines over stdin and stdout; when the window
  is gone, stdin closes and the engine quits. The page has no access to Node or Electron, and can't leave its own address.
- **Updates** (`src/update.ts`) come from the `update` folder on `main`, fetched with the user's own Git login. HiveMind never
  sees that login. Quiet checks never open a login window, and nothing installs without a click. A new version goes next to the old
  one, and `installer/shell/boot.cjs` starts the newest that works. Electron and Node.js only change with a new setup file.
- **Installer** is per user, without admin rights, and carries its own Node.js. Removing it leaves projects and history alone.
