import pg from 'pg';
import { type Db, HiveServer, type Rows } from './server.ts';

const need = (name: string, why: string): string => {
  const v = process.env[name];
  if (!v) { console.error(`${name} is missing. ${why}`); process.exit(1); }
  return v;
};
const adminCode = process.env.ADMIN_CODE || undefined;
if (adminCode && adminCode.length < 20) { console.error('ADMIN_CODE is too short. Use at least 20 characters.'); process.exit(1); }
const dir = process.env.DATA_DIR ?? need('RAILWAY_VOLUME_MOUNT_PATH', 'Add a volume to this service.');
const megabytes = (name: string): number | undefined => {
  if (!process.env[name]) return undefined;
  const n = Number(process.env[name]);
  if (!(n > 0)) { console.error(`${name} has to be a number.`); process.exit(1); }
  return n * 1024 * 1024;
};
const pool = new pg.Pool({ connectionString: need('DATABASE_URL', 'Add a Postgres database and point this at it.'), max: 10 });
pool.on('error', (e) => console.error('Database:', e.message));

const db: Db = {
  query: async (sql, params) => (await pool.query(sql, params)).rows as Rows,
  tx: async (work) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const result = await work(async (sql, params) => (await c.query(sql, params)).rows as Rows);
      await c.query('COMMIT');
      return result;
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
  },
};

const server = new HiveServer({ db, dir, adminCode, maxGroupBytes: megabytes('MAX_GROUP_MB'), maxTotalBytes: megabytes('MAX_TOTAL_MB') });
const port = await server.listen(Number(process.env.PORT ?? 8080), process.env.HOST);
console.log(`HiveMind server is ready on port ${port}`);
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => void server.close().then(() => pool.end()).then(() => process.exit(0)));
