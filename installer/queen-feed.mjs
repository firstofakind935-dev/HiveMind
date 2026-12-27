// Writes queen.json for a release: which Queen Bee is the newest, and where to get it. Usage: queen-feed.mjs <folder with the programs>
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const [dir] = process.argv.slice(2);
const version = /^version = "([\d.]+)"/m.exec(readFileSync(new URL('../app/Cargo.toml', import.meta.url), 'utf8'))[1];
const tag = `queen-v${version}`;
if (process.env.GITHUB_REF_NAME !== tag) throw new Error(`The tag is ${process.env.GITHUB_REF_NAME}, but app/Cargo.toml says ${version}`);
const files = {};
for (const name of readdirSync(dir)) {
  const kind = /^HiveMind-Queen-Bee-(\w+-\w+)(\.exe)?$/.exec(name)?.[1];
  if (kind) files[kind] = { url: `https://github.com/firstofakind935-dev/HiveMind/releases/download/${tag}/${name}`, sha256: createHash('sha256').update(readFileSync(`${dir}/${name}`)).digest('hex') };
}
if (!files['win32-x64']) throw new Error('The Windows program is missing');
writeFileSync(`${dir}/queen.json`, JSON.stringify({ version, files }, null, 2));
console.log(files);
