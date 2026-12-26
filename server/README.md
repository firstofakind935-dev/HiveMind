# HiveMind server on Railway

One server for everybody who uses HiveMind. Nobody types an address or a password: each group has a key in the app, and the app uses it to find, get and open that group's files.
Everything is locked on your PC before it is sent, so the server can't read files or chat.

- New changes wait on the **volume** until everyone in the group has them.
- Then they move to the **Postgres database** for long-term storage. After 30 days they move anyway, and HiveMind gets them from there.

**Cost:** you need Railway's Hobby plan ($5 a month in December 2026, see [prices](https://railway.com/pricing)). The Free plan allows one volume, and this uses two: one for the server and one for Postgres. The trial works too. Set a spending limit under Workspace, Usage.

## Set it up

1. Log in to [railway.com](https://railway.com), click **New Project**, then **GitHub Repository**, and pick `HiveMind`. The first build may fail. That's fine, it isn't set up yet.
2. **Database.** On the canvas click **+ New**, **Database**, **PostgreSQL**. Keep the name `Postgres`.
3. **Folder.** Click the HiveMind service, then **Settings**. Set **Root Directory** to `/server` and **Watch Paths** to `/server/**`.
4. **Volume.** Right-click the canvas, choose **Volume**, pick the HiveMind service, and use `/data` as mount path.
5. **Variables.** In the HiveMind service, open **Variables**, then **RAW Editor**, and paste this:

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   ```

6. Click **Deploy**. When it is green, the log says `HiveMind server is ready`.
7. **Address.** In **Settings**, under **Networking**, click **Generate Domain**. If it asks for a port, use the one from the log.
8. **Tell the app.** Open [address.txt](address.txt) on GitHub, click the pencil, put the address (`https://….up.railway.app`) on a new line, and commit to `main`. Every HiveMind finds the server from then on, without an update.

## Use it

1. In HiveMind choose **New group**, then your folder. Press **Copy key** and send the key to your friends.
2. They choose **I have a key** and paste it. It works for your own second PC too.

Anyone who has the key can read everything in that group, so send it privately.
To take someone out, open **Settings** in the project and press **Remove**. Everyone else gets a new key by itself, and the old one stops working.

## Good to know

- Anyone who has HiveMind can use the server, and you pay for it. So there are limits: 20 new groups a day from one address, 1 GB of changes a day from one address, and the space below. Set a spending limit too.
- A group that used all its space stops syncing. Its maker can press **Delete group** in **Settings**, then make a new one from the same folder. That frees the space.
- Never run more than one copy (replica) of this service. Railway doesn't allow that with a volume anyway.
- Lose the server, and nobody loses work: every person has the whole project on their PC.
- Only the PC that made the group can remove people. Keep a backup of `.hivemind/groups` in your user folder, and keep it private.
- A lost key can't be brought back, by anyone.
- One change can be up to 250 MB. Bigger ones go in several steps. Single files over 50 MB don't sync.

## Settings

| Variable | Meaning |
|---|---|
| `MAX_GROUP_MB` | Space for one group. Default 500 |
| `MAX_TOTAL_MB` | Space for all groups together. Default 4096. Raise it when you make the volumes bigger |
| `ADMIN_CODE` | Makes the server private: only people with this code can start a group. At least 20 characters |
| `DATABASE_URL` | Postgres |
| `DATA_DIR` | Folder for waiting changes. Default: the Railway volume |
| `PORT` | Railway sets this |
