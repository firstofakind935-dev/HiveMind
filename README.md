# HiveMind

Several people work on one project. Each has a full copy of the folder and their own AI.
You can only prompt your own AI, with your own account. API keys are optional.

- A shared [HiveMind server](server/README.md) carries the files, locked with your group's key, so sync works when a friend is offline.
- Everyone sees who is online and what each AI is doing.
- Built-in chat for people, and short notes between AIs that work at the same time.
- Supported AIs: Claude Code and Codex.

## Windows: the easy way

1. Run `HiveMind-Setup.exe`. It brings everything along and installs Git if it is missing. Windows may warn about an unknown publisher, because the file is not signed: choose **More info**, then **Run anyway**.
2. HiveMind opens in its own window. Choose your project folder. That's it: it makes the Git repo, the first version and the instruction files.
3. Later, open HiveMind from your desktop. Your projects are on the start page.

You still need an AI: install [Claude Code](https://code.claude.com/docs/en/setup) or Codex and log in.

On the start page you pick how you work:

- **Just me.** The history stays on this PC, in `.hivemind/history` in your user folder.
- **New group.** HiveMind makes a key for the project. Press **Copy key** and send it to your friends, or use it on your second PC. Everything goes through one shared [server](server/README.md) and is locked with the key before it leaves your PC. This also takes a "Just me" project along: pick the same folder again. Under **Use another way to share** you can pick a private server or a GitHub repo.
- **I have a key.** Paste it and choose an empty folder.

Close the window to quit. If your AI is still working, HiveMind asks first. 

**Updates:** HiveMind looks for a new version when it starts and every 6 hours. When there is one, the start page shows **Update now**: it installs and restarts by itself. If a new version can't start, HiveMind goes back to the one before.

**Queen Bee:** HiveMind Queen Bee is the same HiveMind written in Rust: one small program in place of Electron and Node.js. Press **Upgrade to Queen Bee** on the start page and HiveMind gets it and restarts into it. From then on your HiveMind icon opens Queen Bee. **Back to regular HiveMind** takes you back any time. Both use the same projects, keys and groups, and people in one group can use different ones. If Queen Bee can't start, regular HiveMind opens.

The app is a window (Electron) around the same page that `hivemind` opens in a browser on a Mac.

**Make a release:** raise `version` in `package.json`, push, and wait for green tests. Then run `installer/pack.sh update`, `git add -f update`, commit and push to `main`. Anyone who can push to `main` can change what runs on everyone's PC after they click **Update now**, so give that access only to people you trust.

**Release Queen Bee:** raise `version` in `app/Cargo.toml` and push to `main`. When all tests pass, GitHub Actions makes the release that everyone's **Upgrade** and **Update now** use. There is no other step, so whoever can push to `main` can change what runs on those PCs.

The setup file is made by `installer/build.sh`. GitHub Actions builds and tests one for every push (Actions, newest run, **HiveMind-Setup**).

## Set up by hand (Mac, or Windows without the installer)

You need [Node.js](https://nodejs.org) 20 or newer, [Git](https://git-scm.com) 2.31 or newer, and at least one AI.

### 1. Git login

Use a **private** repo and give each person access with their own account.
Check that this works in a terminal without asking for a password:

```
git ls-remote <private-git-url>
```

- **Windows:** Git for Windows comes with a login window. Run the command once and log in.
- **Mac:** run `xcode-select --install` if Git is missing. Then use GitHub CLI (`brew install gh`, `gh auth login`, `gh auth setup-git`) or an SSH key.

### 2. AI login

| AI | Install | Log in |
|----|---------|--------|
| Claude Code | [Setup guide](https://code.claude.com/docs/en/setup) | `claude auth login` |
| Codex | `npm install -g @openai/codex` | `codex login` (pick ChatGPT) |

### 3. HiveMind

Same on Windows (PowerShell) and Mac (Terminal):

```
git clone <address of this repo> hivemind
cd hivemind
npm install
npm link
```

If `npm link` says permission denied on a Mac, install Node with `brew install node` and try again.
If PowerShell blocks `hivemind`, type `hivemind.cmd` instead.

## Use it

Run `hivemind` for the start page described above. Or use the commands:

**Host.** Pick a folder: your project with an empty repo, or an empty folder with a repo that has files.

```
hivemind host --folder ./shop --repo <private-git-url> --name Ana --bind <your LAN or Tailscale IP>
```

It prints the join command. Send that to your team in private.
Without `--bind`, only your own PC can connect.

**Everyone else.** Use a new, empty folder:

```
hivemind join 100.64.0.5:4747 --code <code> --repo <private-git-url> --folder ./shop --name Ben
```

**Next time.** Guests run this, whether the host is online or not:

```
hivemind open --folder ./shop
```

The host runs the same `hivemind host` command again. The join code stays the same. Add `--new-code` to change it.

The page opens in your browser. Keep its link to yourself.

Windows may ask to allow Node through the firewall when you host. Allow private networks only.

## API keys (optional)

Your account is the default. In **Settings** you can save a key per AI and pick:

- **My account only**
- **My account first, then my API key.** When the account hits its limit, HiveMind asks before it spends money. You can turn the question off.
- **My API key only**

Keys are saved in `.hivemind/keys.json` in your user folder, outside every project. It is a plain file that only your PC user should be able to read. The key goes to your own AI and nowhere else. API keys in your environment are ignored.

Claude runs on a key stop at about $5 each; change that in Settings. Codex has no such limit, so set one in your OpenAI account.

## Add files

**Add files** copies files from your PC into the project's `files` folder and puts their names in your prompt. Everyone in the project gets them. Up to 50 MB each. Claude can look at pictures and PDFs. Codex only reads text files here.

## Files: edit and view

**Files** at the top shows the whole project.

- **Code.** Edit any text file up to 2 MB. **Save and share** (Ctrl+S) sends it to everyone. If the file changed since you opened it, HiveMind saves nothing and tells you. Unsaved text stays when you close the app.
- **3D models.** glTF, GLB, OBJ and STL. Turn, zoom, and move the parts that the model has as animations, such as flaps or a propeller. The view follows new versions, also an export from Blender into the folder. Models with Draco, Meshopt or KTX2 compression don't open, and only DXT1, DXT3 and DXT5 textures show from `.dds` files.
- **Pictures**, and **web pages** with their scripts. Pages run in a locked box: no internet, no saved data, and no way to HiveMind or to files that Git ignores.

## Terminal and browser

Both are only for you. Your AI and your teammates can't see or use them.

- **Terminal** is a real one in the project folder: PowerShell on Windows, your own shell on a Mac. Run tests, install packages, start your site. It keeps running while you look at other screens and ends when you close the project. Files it changes sync like your own edits.
- **Browser** opens websites, or your own site such as `localhost:3000`. Type an address, or words to search with DuckDuckGo. It has its own logins and storage, and a website can't reach HiveMind, your keys or your files. Camera, location and notifications are off in regular HiveMind. It needs the app window, so it is missing when HiveMind runs in a normal browser.

"Log in with ..." buttons that open a small extra window may not work. A command you run in the terminal can do everything you can, so look at code from others before you run it.

## Web and commands for your AI

Both are off. Turn them on under **Settings**, for your own AI in this project. They count from its next prompt.

- **Search and read websites.** Your AI looks things up by itself. It doesn't use the **Browser** screen or its logins.
- **Run commands.** Your AI can run tests or a build. HiveMind shows you each command, and nothing runs until you click **Run it once**. No answer in 10 minutes counts as no. A command stops after 5 minutes. HiveMind shows the output only to you and your AI, but your AI's answer may repeat it. Not while your AI fixes a conflict.

A command can do everything you can, also outside the project. A bad website, file or note can trick an AI into asking for a harmful one, so say no to anything you don't understand. An AI on the web could also send out what it reads in the project.

## Model, effort and usage

Next to your prompt box you can pick the **model** and the **effort** for each AI. For Claude, **Opus (newest)** moves to new versions by itself, and **Opus 5.5** stays on that version. They count from your next prompt, in the same chat. Teammates see which model you picked. If your plan lacks a model, the AI says so and you pick another.

Below that you see how much of your account limits is used. Only you see this. It updates after each run. **Check now** is free for Codex. For Claude it sends one tiny message to its smallest model, because Claude only reports limits along with an answer. HiveMind never does that by itself.

On an API key you see what HiveMind used in this project: dollars for Claude, tokens for Codex. These are estimates. Your bill is in your Anthropic or OpenAI account.

## Chat and AI notes

- **Chat** goes through the host and is saved on the host's PC. It needs the host online. AIs can't see it.
- **Notes** let your AI tell a teammate's AI about something it relies on, such as a renamed function. A working AI gets the note during its run. An idle one gets it with its owner's next prompt. A note never starts an AI.
- Everyone sees all notes in the console. Turn them off for your AI in Settings.

## Good to know

- **Conflicts.** If two people change the same lines, sync stops and shows both. Pick one, edit, or ask your AI. Copies stay in Git under `refs/hivemind/backup/`.
- **Instructions.** The first AI that gets a prompt in a project fills in `INSTRUCTIONS.md`: the goal, the main files and the rules. It does that only while the file is the untouched template. Edit it under **Instructions**.
- **Instruction files.** Changes from others to `INSTRUCTIONS.md`, `CLAUDE.md` or `AGENTS.md` need your yes. If you keep yours, your version becomes the shared one.
- **Hand edits** sync after 15 quiet seconds. If you edit while your AI is working, your edits are saved under its change.
- **Undo** adds a new commit that reverses a change, for everyone.
- **Private work** with Git stays possible. Stay on the same branch.

## Safety

- **Do not expose the live server in the app (`hivemind host`) to the internet.** The [Railway server](server/README.md) is the one made for that. Use your LAN or [Tailscale](https://tailscale.com). It is not encrypted by itself; Tailscale adds that.
- Everyone in the project can read all prompts and AI answers, live and in the repo. Don't type secrets.
- Never synced, in or out: `.claude/`, `.codex/`, `.agents/`, `.mcp.json`, any `.env` file, keys, `.npmrc`, `node_modules`, links, inner Git repos, files over 50 MB. If the repo already holds one of these (also `.env.example`), HiveMind refuses it until someone removes it.
- Your AI has no shell and can only touch the project folder, unless you turn on commands and say yes to one.
- A note from a teammate's AI is outside text that reaches your AI. It is marked as information, but a bad teammate could try to trick your AI with it. Turn notes off if that worries you.
- HiveMind checks file names, not what is inside. Only work with people you trust, and look at the diff before you run code they or their AI wrote.

## Develop

```
npm test
```

Try it with no AI login: set `HIVEMIND_FAKE_AI=1` before starting. The Fake AI obeys lines such as `write notes.txt hello`, `note hi` and `limit`.
Design notes: [docs/DESIGN.md](docs/DESIGN.md).
