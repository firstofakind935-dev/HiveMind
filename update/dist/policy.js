/**
 * Which paths may move between computers. Used on commit, push and pull, and by the file tools.
 * Comparisons ignore case and invisible characters, because Windows and macOS do.
 */
const BLOCKED_DIRS = new Set(['.claude', '.codex', '.agents', '.git', '.ssh', '.aws', '.gnupg', 'node_modules']);
const BLOCKED_NAMES = new Set([
    '.mcp.json', '.claude.json', 'claude.local.md', 'agents.override.md', '.gitmodules', '.lfsconfig',
    '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials',
    'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
]);
const BLOCKED_KEY_FILE = /\.(pem|key|p12|pfx|ppk|jks|keystore|kdbx)$/;
const BLOCKED_ENV = /^\.env($|[^a-z0-9]|rc$)|\.env$/;
/** Windows short names such as CLAUDE~1 can point at a blocked folder. */
const SHORT_NAME = /^[^~]{1,6}~\d+(\.|$)/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/;
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]/g;
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f\\:<>"|?*\ufffd]/;
export const RECORD_DIR = '.hivemind/changes';
export const RECORD_NAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+Z-[a-z0-9-]{1,40}-[a-f0-9]{8,32}\.json$/;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export function foldSegment(segment) {
    return segment.normalize('NFKC').replace(INVISIBLE, '').toLowerCase().normalize('NFKC').replace(/[. ]+$/, '');
}
export function foldPath(path) {
    return path.split('/').map(foldSegment).join('/');
}
/** Returns why a project-relative, forward-slash path may not sync, or null when it may. */
export function blockedReason(path) {
    if (!path || path.startsWith('/') || path.length > 1000)
        return 'path is outside the folder';
    const segments = path.split('/');
    for (const raw of segments) {
        if (raw === '' || raw === '.' || raw === '..')
            return 'path is outside the folder';
        if (BAD_CHARS.test(raw) || /[. ]$/.test(raw))
            return 'name does not work on every computer';
        const s = foldSegment(raw);
        if (!s || WINDOWS_RESERVED.test(s))
            return 'name does not work on every computer';
        if (SHORT_NAME.test(s))
            return 'Windows short names can hide a blocked folder';
        if (BLOCKED_DIRS.has(s))
            return s === 'node_modules' ? 'node_modules never syncs' : 'private settings never sync';
        if (BLOCKED_NAMES.has(s))
            return 'private settings and keys never sync';
        if (BLOCKED_ENV.test(s))
            return '.env files never sync';
        if (BLOCKED_KEY_FILE.test(s))
            return 'key files never sync';
    }
    const folded = foldPath(path);
    if (folded === 'changes.md')
        return 'CHANGES.md is built on each computer';
    if (folded === '.hivemind' || folded.startsWith('.hivemind/')) {
        const name = path.slice(RECORD_DIR.length + 1);
        if (!path.startsWith(RECORD_DIR + '/') || !RECORD_NAME.test(name))
            return 'only change records belong in .hivemind';
    }
    return null;
}
/** Files that steer an AI. Changes from other people need a yes first. */
export function isProtected(path) {
    const folded = foldPath(path);
    if (folded === 'instructions.md')
        return true;
    const name = folded.split('/').pop();
    return name === 'claude.md' || name === 'agents.md';
}
/** Read rules for Claude Code, so secrets on this PC don't end up in the shared console. */
export const PRIVATE_READ_GLOBS = [
    '**/.env', '**/.env.*', '**/.envrc', '**/*.env', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.ppk', '**/*.jks',
    '**/*.keystore', '**/*.kdbx', '**/id_rsa', '**/id_dsa', '**/id_ecdsa', '**/id_ed25519', '**/.npmrc', '**/.netrc',
    '**/.pypirc', '**/.git-credentials', '**/.mcp.json', '**/.claude/**', '**/.codex/**', '**/.ssh/**', '**/.aws/**', '**/.git/**',
];
