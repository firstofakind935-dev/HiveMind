# HiveMind server on Railway

One server carries the changes for all your groups. Your friends don't need GitHub, Railway or the same network.
Everything is locked on your PC before it is sent, so the server can't read your files or your chat.

- New changes wait on the **volume** until everyone in the group has them.
- Then they move to the **Postgres database** for long-term storage. After 30 days they move anyway, and HiveMind gets them from there.

**Cost:** you need Railway's Hobby plan ($5 a month in December 2026, see [prices](https://railway.com/pricing)). The Free plan allows one volume, and this uses two: one for the server and one for Postgres. The trial works too. Set a spending limit under Workspace, Usage.

## Set it up

1. Log in to [railway.com](https://railway.com), click **New Project**, then **GitHub Repository**, and pick `HiveMind`. The first build may fail. That's fine, it isn't set up yet.
2. **Database.** On the canvas click **+ New**, **Database**, **PostgreSQL**. Keep the name `Postgres`.
3. **Folder.** Click the HiveMind service, then **Settings**. Set **Root Directory** to `/server` and **Watch Paths** to `/server/**`.
4. **Volume.** Right-click the canvas, choose **Volume**, pick the HiveMind service, and use `/data` as mount path.
5. **Variables.** In the HiveMind service, open **Variables**, then **RAW Editor**, and paste this. Put your own long random code in the first line: at least 20 letters and numbers.

   ```
   ADMIN_CODE=your-own-long-random-code
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   ```

6. Click **Deploy**. When it is green, the log says `HiveMind server is ready`.
7. **Address.** In **Settings**, under **Networking**, click **Generate Domain**. If it asks for a port, use the one from the log.

## Use it

1. In HiveMind choose **With friends**, then **My HiveMind server**. Paste the address and your admin code, then choose your folder.
2. Press **Copy invite** and send it to your friends. They choose **Join a friend** and paste it.

The invite holds the group's key. Anyone who has it can join and read everything, so send it privately.
To take someone out, open **Settings** in the project and press **Remove**. Everyone else gets a new key by itself, and old invites stop working.

## Good to know

- Never run more than one copy (replica) of this service. Railway doesn't allow that with a volume anyway.
- Lose the server, and nobody loses work: every person has the whole project on their PC.
- Only the PC that made the group can remove people. Keep a backup of `.hivemind/groups` in your user folder, and keep it private.
- A lost key can't be brought back, by anyone.
- One change can be up to 250 MB. Single files over 50 MB don't sync.

## Settings

| Variable | Meaning |
|---|---|
| `ADMIN_CODE` | Needed to start a group. At least 20 characters |
| `DATABASE_URL` | Postgres |
| `DATA_DIR` | Folder for waiting changes. Default: the Railway volume |
| `PORT` | Railway sets this |
