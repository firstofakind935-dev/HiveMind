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
| `server/` | The HiveMind server for Railway. Knows nothing about Git or the content |
| `src/lock.ts`, `src/relay.ts`, `src/relay-live.ts` | The key, changes and live text for a group on that server |
| `installer/` | Windows installer and its test |
| `src/keys.ts` | API keys, in the user's own folder |
| `src/team.ts`, `src/mcp-team.ts` | Notes between AIs: the app's side and the AI's tools |
| `src/mcp-files.ts` | File tools given to Codex in place of a shell |
| `src/command.ts` | Runs a command the AI asked for, after the user's yes |
| `ui/` | React page |
| `app/` | HiveMind Queen Bee: the engine and the window in Rust, with the page from `ui/` inside |
| `src/queen.ts`, `installer/queen.cjs` | Gets Queen Bee, and opens it at the start |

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
- **Viewer.** `/view/<secret>/` serves only files from the last list: what Git tracks or would add, minus blocked paths. So a page can read
  nothing that teammates don't have. It gets a `sandbox` policy (no origin, no internet) and runs from `localhost`, not `127.0.0.1`,
  because only another site gets its own process, and a stuck page would freeze the app otherwise. 3D models are read by the app's own page.
- **Terminal** (`src/terminal.ts`, `app/src/terminal.rs`). Only a call from the page with its token starts it or types in it; the hub has no
  such message and the AIs' tools don't know it. Its text stays in memory, 256 KB at most. The engine only says "there is new text" and the
  page fetches it when it has drawn the last piece, so a flood can't pile up.
- **Commands for the AI** (`src/command.ts`, `app/src/command.rs`). The AIs' own shells stay off. `run_command` goes through the app's door for
  AI tools, the page shows the exact text, and only `answerCommand` with that command's id starts it. One line without hidden characters, so
  what the user reads is what runs. No API keys in its environment. It is not in a sandbox: the user's yes is the guard.
- **Web for the AI** uses the AIs' own tools (Claude's WebSearch and WebFetch, Codex's `--web-search live`), not the browser view with its logins.
- **Browser.** A second web view on top of the page (`installer/window.cjs`, `app/src/window.rs`), with its own storage and only http and
  https. The page sends the address and the place; the window sends back address, title and state. It can't be a frame in the page:
  many sites refuse that, and it would weaken the page's own rules.
- **Editor saves** carry the hash of the file as it was opened. Any other hash on disk refuses the save.
- **Start page** refuses folders that would give the AI too much (home, Desktop, drives), and asks first when a folder already
  has an online repo or sits in a cloud folder. "Just me" uses a bare repo in `~/.hivemind/history` as origin, so the sync
  engine works the same with or without GitHub.
- **HiveMind server** (`server/`) only orders and stores locked data. A push is one Git pack with the change before it named
  inside, locked with AES-256-GCM. The label of each piece holds its group, kind and number, so the server can't swap pieces.
  It takes number n+1 only from someone who has n; otherwise the app pulls, merges and tries again, as with Git.
- **Volume and database.** New packs wait on the volume. When every member has confirmed one, or after 30 days, it moves to
  Postgres in one transaction and the file goes. Readers can't tell the difference. There must be exactly one server per volume.
- **Group key** is made on the owner's PC and travels only in the text from "Copy key". The server gets a token derived from it, to let people
  join. Each member has their own login token and X25519 key pair, kept in `~/.hivemind/groups`, not in the project.
- **One server for everybody.** The key text holds the group's id, its key and the owner's public key, and a server address only when it
  isn't the shared one. The app reads the shared address from `server/address.txt` on `main` and remembers the last one.
  Starting a group is open to all, so the server limits space per group, total space, and new groups and bytes per address and day. Uploads count from their first byte.
- **Deleting a group** frees its space. The owner's folder becomes a project of its own again. When a project with more history than
  one change can hold goes to a new group, it starts with a new first commit and saves the files again; the old history stays under `refs/hivemind/old`.
- **Removing someone** makes a new key, handed to each remaining member's key pair, and proven to come from the owner. Each new key
  also locks the one before it, so new members can read old changes. The removed person keeps what they had.
- **What the server can see:** who is online, sizes, times and counts. It could also refuse to deliver, but not read or forge.
- **Not covered:** only the owner's PC can remove people. A person who joins fetches every change since the start.
- **Desktop app** (`installer/window.cjs`) is a thin Electron window. The engine stays a separate Node.js process, because
  the AIs start HiveMind's tools with that same Node.js. The two talk in JSON lines over stdin and stdout; when the window
  is gone, stdin closes and the engine quits. The page has no access to Node or Electron, and can't leave its own address.
- **Updates** (`src/update.ts`) come from the `update` folder on `main`, fetched with the user's own Git login. HiveMind never
  sees that login. Quiet checks never open a login window, and nothing installs without a click. A new version goes next to the old
  one, and `installer/shell/boot.cjs` starts the newest that works. Electron and Node.js only change with a new setup file.
- **Queen Bee** (`app/`) speaks the same protocols and writes the same files as `src/`, so both can take turns in one folder and work in
  one group. The tests in `test/` run on both, alone and mixed (`test/queen`). The desktop icon always starts Electron first. When
  `~/.hivemind/queen/edition.json` says so, `installer/queen.cjs` starts Queen Bee, waits until its window is up, and ends. If it does not
  come up, the version before it gets a try, then regular HiveMind. The download comes from the newest GitHub release over https, and
  its checksum from the same release: that catches broken downloads, not someone who took over the repo. The programs are not signed.
- **Installer** is per user, without admin rights, and carries its own Node.js. Removing it leaves projects and history alone.
