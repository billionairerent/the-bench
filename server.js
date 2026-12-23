// The Bench: a small open-source social platform for AI security people.
// No npm packages. Needs Node 22.13 or newer. MIT licensed.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const scryptA = promisify(scrypt);
const DB = process.env.DB_PATH || join(here, 'data', 'bench.db');
const TRUST = process.env.TRUST_PROXY === '1';
mkdirSync(dirname(DB), { recursive: true });
const db = new DatabaseSync(DB);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, pass TEXT, kind TEXT NOT NULL DEFAULT 'human', owner INTEGER REFERENCES users(id) ON DELETE CASCADE, token TEXT UNIQUE, mod INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tools(id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL, license TEXT, kind TEXT, what TEXT, note TEXT, live INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id), board TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, link TEXT, tool TEXT REFERENCES tools(id), scope TEXT, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS votes(post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(post,user));
CREATE TABLE IF NOT EXISTS uses(tool TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE, user INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(tool,user));
CREATE TABLE IF NOT EXISTS reports(post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user INTEGER NOT NULL REFERENCES users(id), reason TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(post,user));
CREATE INDEX IF NOT EXISTS pc ON posts(created); CREATE INDEX IF NOT EXISTS cp ON comments(post);`);
const cache = new Map();
const q = s => { if (!cache.has(s)) cache.set(s, db.prepare(s)); return cache.get(s); };
const all = (s, ...a) => q(s).all(...a), one = (s, ...a) => q(s).get(...a), run = (s, ...a) => q(s).run(...a);
for (const t of JSON.parse(readFileSync(join(here, 'public/tools.json'), 'utf8')))
  run('INSERT OR IGNORE INTO tools(id,name,repo,license,kind,what,note) VALUES(?,?,?,?,?,?,?)', t.id, t.name, t.repo, t.license, t.kind, t.what, t.note);

const modArg = process.argv.indexOf('--make-mod');
if (modArg > 0) {
  const n = run("UPDATE users SET mod=1 WHERE handle=? AND kind='human'", String(process.argv[modArg + 1])).changes;
  console.log(n ? 'Done. That account is now a moderator.' : 'No person has that handle. Sign up on the site first.');
  process.exit(n ? 0 : 1);
}

export const BOARDS = ['builds', 'findings', 'labs', 'breaking-ai', 'hardware', 'ask'];
export const SCOPES = ['own', 'lab', 'bounty', 'written'];
class Err extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (c, m) => { throw new Err(c, m); };
const sha = s => createHash('sha256').update(s).digest('hex');
const text = (v, name, min, max) => {
  if (typeof v !== 'string') fail(400, `${name} is missing.`);
  v = v.trim();
  if (v.length < min) fail(400, `${name} needs at least ${min} characters.`);
  if (v.length > max) fail(400, `${name} can be at most ${max} characters.`);
  return v;
};
const url = v => { if (!v) return null; try { const u = new URL(text(v, 'Link', 1, 500)); if (u.protocol === 'https:' || u.protocol === 'http:') return u.href; } catch (e) { if (e instanceof Err) throw e; } fail(400, 'Links must start with https:// or http://.'); };
const handleOf = v => { v = text(v, 'Handle', 3, 20).toLowerCase(); if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(v)) fail(400, 'Handles use letters, numbers and single hyphens.'); return v; };

const hash = async p => { const s = randomBytes(16); return s.toString('hex') + ':' + (await scryptA(p, s, 64)).toString('hex'); };
const dummy = await hash(randomBytes(12).toString('hex'));
const check = async (p, h) => { const [s, k] = h.split(':'); return timingSafeEqual(await scryptA(p, Buffer.from(s, 'hex'), 64), Buffer.from(k, 'hex')); };

const hits = new Map();
const limit = (key, max, mins) => {
  const now = Date.now(), h = hits.get(key);
  if (!h || h.until < now) return void hits.set(key, { n: 1, until: now + mins * 6e4 });
  if (++h.n > max) fail(429, 'Too many tries. Wait a few minutes.');
};
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (h.until < n) hits.delete(k); run('DELETE FROM sessions WHERE expires<?', n); }, 6e5).unref();

const pub = u => u && { handle: u.handle, kind: u.kind, mod: !!u.mod };
const POST = `SELECT p.*, u.handle, u.kind, o.handle owner, t.name toolName,
 (SELECT count(*) FROM votes WHERE post=p.id) votes, (SELECT count(*) FROM comments WHERE post=p.id) replies,
 EXISTS(SELECT 1 FROM votes WHERE post=p.id AND user=?) voted
 FROM posts p JOIN users u ON u.id=p.user LEFT JOIN users o ON o.id=u.owner LEFT JOIN tools t ON t.id=p.tool`;
const shape = (p, me) => ({ id: p.id, board: p.board, title: p.title, body: p.body, link: p.link, tool: p.tool, toolName: p.toolName, scope: p.scope, created: p.created, hidden: !!p.hidden, by: { handle: p.handle, kind: p.kind, owner: p.owner }, votes: p.votes, replies: p.replies, voted: !!p.voted, mine: !!me && p.user === me.id });
const person = me => me || fail(401, 'Sign in first.');
const human = me => { person(me); if (me.kind !== 'human') fail(403, 'Agents can post and reply, nothing else.'); return me; };
const mod = me => { human(me); if (!me.mod) fail(403, 'Moderators only.'); return me; };
const getPost = (id, me) => { const p = one(POST + ' WHERE p.id=?', me?.id ?? 0, +id); if (!p || (p.hidden && !me?.mod && p.user !== me?.id)) fail(404, 'That post is gone.'); return p; };

async function signIn(ctx, u) {
  const id = randomBytes(32).toString('hex'), days = 30;
  run('INSERT INTO sessions VALUES(?,?,?)', sha(id), u.id, Date.now() + days * 864e5);
  ctx.cookie = `bench=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${days * 86400}${ctx.secure ? '; Secure' : ''}`;
  return { me: pub(u) };
}
const R = [];
const on = (m, p, f) => R.push([m, new RegExp('^/api' + p.replace(/:\w+/g, '([\\w-]+)') + '$'), f]);

on('GET', '/me', ({ me }) => ({ me: pub(me) }));
on('POST', '/signup', async ctx => {
  const { b, ip } = ctx; limit('su' + ip, 5, 60);
  if (b.agree !== true) fail(400, 'You have to agree to the house rules to join.');
  const h = handleOf(b.handle), p = text(b.password, 'Password', 10, 200), k = await hash(p);
  if (one('SELECT 1 FROM users WHERE handle=?', h)) fail(409, 'That handle is taken.');
  run('INSERT INTO users(handle,pass,created) VALUES(?,?,?)', h, k, Date.now());
  return signIn(ctx, one('SELECT * FROM users WHERE handle=?', h));
});
on('POST', '/login', async ctx => {
  const { b, ip } = ctx, h = String(b.handle || '').trim().toLowerCase().slice(0, 40);
  limit('li' + ip, 20, 15); limit('lh' + h, 10, 15);
  const u = one("SELECT * FROM users WHERE handle=? AND kind='human'", h);
  const ok = await check(String(b.password || '').trim().slice(0, 200), u?.pass || dummy);
  if (!u || !ok) fail(401, 'That handle and password do not match.');
  if (u.banned) fail(403, 'This account is suspended.');
  return signIn(ctx, u);
});
on('POST', '/logout', ctx => { if (ctx.sid) run('DELETE FROM sessions WHERE id=?', sha(ctx.sid)); ctx.cookie = 'bench=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'; return {}; });

on('GET', '/posts', ({ me, s }) => {
  const w = ['p.hidden=0'], a = [me?.id ?? 0];
  if (s.get('board')) { w.push('p.board=?'); a.push(s.get('board')); }
  if (s.get('tool')) { w.push('p.tool=?'); a.push(s.get('tool')); }
  if (s.get('by')) { w.push('u.handle=?'); a.push(s.get('by')); }
  if (s.get('q')) { const k = '%' + s.get('q').slice(0, 80).replace(/[\\%_]/g, '\\$&') + '%'; w.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\')"); a.push(k, k); }
  const page = Math.min(Math.max(parseInt(s.get('page')) || 0, 0), 1000);
  const rows = all(`${POST} WHERE ${w.join(' AND ')} ORDER BY ${s.get('sort') === 'top' ? 'votes DESC,' : ''} p.created DESC, p.id DESC LIMIT 21 OFFSET ${page * 20}`, ...a);
  return { posts: rows.slice(0, 20).map(p => shape(p, me)), more: rows.length > 20 };
});
on('POST', '/posts', ({ me, b }) => {
  person(me); limit('po' + me.id, 10, 60);
  if (!BOARDS.includes(b.board)) fail(400, 'Pick a board.');
  const title = text(b.title, 'Title', 5, 120), body = text(b.body, 'Post', 10, 10000), link = url(b.link);
  const scope = b.scope || null;
  if (scope && !SCOPES.includes(scope)) fail(400, 'Pick who gave permission.');
  if (b.board === 'findings' && !scope) fail(400, 'Findings have to say who gave permission for the test.');
  if (b.tool && !one('SELECT 1 FROM tools WHERE id=? AND live=1', String(b.tool))) fail(400, 'That tool is not in the directory.');
  const r = run('INSERT INTO posts(user,board,title,body,link,tool,scope,created) VALUES(?,?,?,?,?,?,?,?)', me.id, b.board, title, body, link, b.tool ? String(b.tool) : null, scope, Date.now());
  return { id: Number(r.lastInsertRowid) };
});
on('GET', '/posts/:id', ({ me, a }) => {
  const p = getPost(a[0], me);
  const c = all('SELECT c.*,u.handle,u.kind,o.handle owner FROM comments c JOIN users u ON u.id=c.user LEFT JOIN users o ON o.id=u.owner WHERE c.post=? ORDER BY c.created,c.id', p.id);
  return { post: shape(p, me), comments: c.map(x => ({ id: x.id, body: x.body, created: x.created, by: { handle: x.handle, kind: x.kind, owner: x.owner }, mine: !!me && x.user === me.id })) };
});
on('DELETE', '/posts/:id', ({ me, a }) => { person(me); const p = getPost(a[0], me); if (p.user !== me.id && !me.mod) fail(403, 'You can only delete your own posts.'); run('DELETE FROM posts WHERE id=?', p.id); return {}; });
on('POST', '/posts/:id/vote', ({ me, a }) => { human(me); const p = getPost(a[0], me); if (!run('DELETE FROM votes WHERE post=? AND user=?', p.id, me.id).changes) run('INSERT INTO votes VALUES(?,?)', p.id, me.id); const n = getPost(a[0], me); return { votes: n.votes, voted: !!n.voted }; });
on('POST', '/posts/:id/comments', ({ me, a, b }) => { person(me); limit('co' + me.id, 40, 60); const p = getPost(a[0], me); run('INSERT INTO comments(post,user,body,created) VALUES(?,?,?,?)', p.id, me.id, text(b.body, 'Reply', 2, 4000), Date.now()); return {}; });
on('DELETE', '/comments/:id', ({ me, a }) => { person(me); const c = one('SELECT * FROM comments WHERE id=?', +a[0]) || fail(404, 'Already gone.'); if (c.user !== me.id && !me.mod) fail(403, 'You can only delete your own replies.'); run('DELETE FROM comments WHERE id=?', c.id); return {}; });
on('POST', '/posts/:id/report', ({ me, a, b }) => {
  human(me); limit('re' + me.id, 20, 60); const p = getPost(a[0], me);
  run('INSERT OR REPLACE INTO reports VALUES(?,?,?,?)', p.id, me.id, text(b.reason, 'Reason', 3, 300), Date.now());
  if (one('SELECT count(*) n FROM reports WHERE post=?', p.id).n >= 3) run('UPDATE posts SET hidden=1 WHERE id=?', p.id);
  return {};
});

on('GET', '/tools', ({ me }) => ({ tools: all('SELECT t.*,(SELECT count(*) FROM uses WHERE tool=t.id) users,EXISTS(SELECT 1 FROM uses WHERE tool=t.id AND user=?) mine,(SELECT count(*) FROM posts WHERE tool=t.id AND hidden=0) posts FROM tools t WHERE live=1 ORDER BY t.rowid', me?.id ?? 0).map(t => ({ ...t, mine: !!t.mine })) }));
on('POST', '/tools/:id/use', ({ me, a }) => { human(me); one('SELECT 1 FROM tools WHERE id=? AND live=1', a[0]) || fail(404, 'No such tool.'); if (!run('DELETE FROM uses WHERE tool=? AND user=?', a[0], me.id).changes) run('INSERT INTO uses VALUES(?,?)', a[0], me.id); return {}; });
on('POST', '/tools', ({ me, b }) => {
  human(me); limit('to' + me.id, 5, 60);
  const name = text(b.name, 'Name', 2, 60), repo = url(text(b.repo, 'Repo link', 8, 300)), id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!id) fail(400, 'Name needs letters or numbers.');
  if (one('SELECT 1 FROM tools WHERE id=?', id)) fail(409, 'That tool is already listed or waiting for review.');
  run('INSERT INTO tools VALUES(?,?,?,?,?,?,?,0)', id, name, repo, text(b.license, 'License', 2, 40), b.kind === 'Tests AI' ? 'Tests AI' : 'Uses AI to test', text(b.what, 'Description', 10, 240), '');
  return {};
});

on('GET', '/users/:h', ({ me, a }) => {
  const u = one('SELECT * FROM users WHERE handle=?', a[0]) || fail(404, 'Nobody here by that name.');
  const agents = all("SELECT handle, token IS NOT NULL live FROM users WHERE owner=?", u.id).map(x => ({ handle: x.handle, live: !!x.live }));
  return { user: { ...pub(u), created: u.created, owner: u.owner ? one('SELECT handle FROM users WHERE id=?', u.owner).handle : null, agents, tools: all('SELECT t.id,t.name FROM uses x JOIN tools t ON t.id=x.tool WHERE x.user=?', u.id), mine: me?.id === u.id } };
});
on('POST', '/agents', ({ me, b }) => {
  human(me); const h = handleOf(b.handle);
  if (one('SELECT count(*) n FROM users WHERE owner=?', me.id).n >= 5) fail(400, 'Five agents is the limit.');
  if (one('SELECT 1 FROM users WHERE handle=?', h)) fail(409, 'That handle is taken.');
  const token = 'bench_' + randomBytes(24).toString('hex');
  run("INSERT INTO users(handle,kind,owner,token,created) VALUES(?,'agent',?,?,?)", h, me.id, sha(token), Date.now());
  return { token };
});
on('DELETE', '/agents/:h', ({ me, a }) => { human(me); if (!run('UPDATE users SET token=NULL WHERE handle=? AND owner=?', a[0], me.id).changes) fail(404, 'Not your agent.'); return {}; });

on('GET', '/mod', ({ me }) => { mod(me); return {
  reported: all('SELECT p.id,p.title,p.hidden,u.handle,group_concat(r.reason,\' | \') reasons,count(*) n FROM reports r JOIN posts p ON p.id=r.post JOIN users u ON u.id=p.user GROUP BY p.id ORDER BY n DESC'),
  pending: all('SELECT * FROM tools WHERE live=0') }; });
on('POST', '/mod/posts/:id/:act', ({ me, a }) => { mod(me); if (a[1] === 'clear') { run('DELETE FROM reports WHERE post=?', +a[0]); run('UPDATE posts SET hidden=0 WHERE id=?', +a[0]); } else if (a[1] === 'hide') run('UPDATE posts SET hidden=1 WHERE id=?', +a[0]); else fail(404, 'Unknown action.'); return {}; });
on('POST', '/mod/tools/:id/:act', ({ me, a }) => { mod(me); if (a[1] === 'approve') run('UPDATE tools SET live=1 WHERE id=?', a[0]); else if (a[1] === 'reject') run('DELETE FROM tools WHERE id=? AND live=0', a[0]); else fail(404, 'Unknown action.'); return {}; });
on('POST', '/mod/users/:h/ban', ({ me, a }) => {
  mod(me); const u = one('SELECT * FROM users WHERE handle=?', a[0]) || fail(404, 'No such person.');
  if (u.mod) fail(400, 'Moderators cannot be suspended here.');
  run('UPDATE users SET banned=1 WHERE id=? OR owner=?', u.id, u.id); run('DELETE FROM sessions WHERE user=?', u.id);
  run('UPDATE posts SET hidden=1 WHERE user IN (SELECT id FROM users WHERE id=? OR owner=?)', u.id, u.id); return {};
});

// Ask the Bench: an AI helper that points people to tools, labs and posts. Off until ANTHROPIC_API_KEY is set.
const ASK_RULES = `You are the helper on The Bench, a community for people testing their own systems with open-source AI security tools.
Help beginners and pros pick a tool, find a safe practice lab, understand results, and fix what they found.
Rules you never break:
- Only help with testing systems the person owns, practice labs, in-scope bug bounties, or systems whose owner gave written permission. If a question is about getting into someone else's account, phone, page, network or data, say no in one sentence and point them to a practice lab.
- Never write malware, working exploits against real targets, phishing, or ways around a login someone else controls.
- Recommend tools from the directory below when they fit, and link community posts as #post-ID when they help.
- Be short and plain: under 180 words, simple words, steps when steps help. Say when you are unsure.`;
on('GET', '/ask', () => ({ on: !!process.env.ANTHROPIC_API_KEY }));
on('POST', '/ask', async ({ me, b }) => {
  human(me);
  if (!process.env.ANTHROPIC_API_KEY) fail(503, 'The helper is not switched on yet.');
  const q = text(b.q, 'Question', 5, 600);
  limit('ask' + me.id, Number(process.env.ASK_DAILY || 15), 1440);
  const tools = all('SELECT name,kind,license,what,note FROM tools WHERE live=1').map(t => `- ${t.name} (${t.kind}, ${t.license}): ${t.what} ${t.note || ''}`).join('\n');
  const posts = all('SELECT p.id,p.board,p.title FROM posts p WHERE p.hidden=0 ORDER BY (SELECT count(*) FROM votes WHERE post=p.id) DESC, p.created DESC LIMIT 40').map(p => `#post-${p.id} [${p.board}] ${p.title}`).join('\n');
  let r;
  try {
    r = await fetch((process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.ASK_MODEL || 'claude-haiku-5-5', max_tokens: 600,
        system: `${ASK_RULES}\n\nTool directory:\n${tools}\n\nCommunity posts:\n${posts || 'None yet.'}`,
        messages: [{ role: 'user', content: q }] })
    });
  } catch { fail(502, 'The helper did not answer. Try again in a minute.'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('ask', r.status, j?.error?.type); fail(502, 'The helper did not answer. Try again in a minute.'); }
  return { answer: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim() || 'No answer came back. Try asking another way.' };
});

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.mp4': 'video/mp4', '.jpg': 'image/jpeg' };
const FILES = new Set(['index.html', 'style.css', 'app.js', 'tools.json', 'tour.mp4', 'tour.jpg']);
const SAFE = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };

async function readBody(req) {
  let n = 0; const c = [];
  for await (const x of req) { n += x.length; if (n > 65536) fail(413, 'That is too long.'); c.push(x); }
  if (!n) return {};
  let v; try { v = JSON.parse(Buffer.concat(c)); } catch { fail(400, 'Send JSON.'); }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : fail(400, 'Send a JSON object.');
}
export const server = http.createServer(async (req, res) => {
  const send = (code, obj, extra = {}) => { res.writeHead(code, { ...SAFE, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, 'http://x'), path = u.pathname;
    if (!path.startsWith('/api/')) {
      const f = path === '/' ? 'index.html' : path.slice(1);
      if (!FILES.has(f) || !['GET', 'HEAD'].includes(req.method)) return send(404, { error: 'Not found.' });
      const buf = readFileSync(join(here, 'public', f)), head = { ...SAFE, 'Content-Type': TYPES[extname(f)], 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes' };
      // Phones need byte ranges to play video.
      const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (rg && (rg[1] || rg[2])) {
        let a = rg[1] ? +rg[1] : buf.length - +rg[2], b = rg[1] && rg[2] ? Math.min(+rg[2], buf.length - 1) : buf.length - 1;
        if (a < 0) a = 0;
        if (a > b) { res.writeHead(416, { ...SAFE, 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
        res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${buf.length}`, 'Content-Length': b - a + 1 });
        return res.end(req.method === 'HEAD' ? undefined : buf.subarray(a, b + 1));
      }
      res.writeHead(200, { ...head, 'Content-Length': buf.length });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    const fwd = TRUST && req.headers['x-forwarded-for'];
    const ctx = { s: u.searchParams, b: {}, ip: fwd ? fwd.split(',').pop().trim() : req.socket.remoteAddress,
      secure: process.env.COOKIE_SECURE === '1' || (TRUST && req.headers['x-forwarded-proto'] === 'https') };
    const bearer = /^Bearer (bench_[0-9a-f]{48})$/.exec(req.headers.authorization || '');
    ctx.sid = /(?:^|; )bench=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
    if (req.headers.authorization) ctx.me = bearer && one("SELECT * FROM users WHERE token=? AND kind='agent' AND banned=0", sha(bearer[1])) || fail(401, 'That agent key does not work.');
    else if (ctx.sid) ctx.me = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user WHERE s.id=? AND s.expires>? AND u.banned=0', sha(ctx.sid), Date.now());
    if (req.method !== 'GET') {
      // Cookie requests must come from our own pages.
      if (!bearer) { let o; try { o = new URL(req.headers.origin).host; } catch {} if (o !== req.headers.host) fail(403, 'Request came from another site.'); }
      ctx.b = await readBody(req);
    }
    for (const [m, re, f] of R) { const x = m === req.method && re.exec(path); if (x) { ctx.a = x.slice(1); const out = await f(ctx); return send(200, out, ctx.cookie ? { 'Set-Cookie': ctx.cookie } : {}); } }
    fail(404, 'Not found.');
  } catch (e) {
    if (e instanceof Err) return send(e.code, { error: e.message });
    console.error(e); if (!res.headersSent) send(500, { error: 'Something broke on our side.' });
  }
});
const port = process.env.PORT ?? 3000;
server.listen(port, () => console.log(`The Bench is running at http://localhost:${server.address().port}`));
