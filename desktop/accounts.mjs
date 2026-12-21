import Database from 'better-sqlite3';
import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const derive = promisify(scrypt);
const digest = (v) => createHash('sha256').update(v).digest('hex');
const random = () => randomBytes(32).toString('hex');
const lifetime = 7 * 86400;
const hash = (password, salt) =>
  derive(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 });
const loginPage = readFileSync(new URL('./login.html', import.meta.url), 'utf8');
function json(res, status, data) {
  res
    .writeHead(status, { 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' })
    .end(JSON.stringify(data));
}
async function input(req) {
  let body = '',
    bytes = 0;
  req.setEncoding('utf8');
  for await (const part of req) {
    bytes += Buffer.byteLength(part);
    if (bytes > 4096) throw Error('size');
    body += part;
  }
  const obj = JSON.parse(body);
  if (!obj || Array.isArray(obj) || typeof obj !== 'object') throw Error('json');
  return obj;
}
export function createAccounts(root, network, desktopProof) {
  const db = new Database(join(root, 'accounts.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  if (db.pragma('user_version', { simple: true }) > 1) throw Error('请升级客户端');
  db.transaction(() => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, login TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, password BLOB NOT NULL, owner INTEGER NOT NULL CHECK(owner IN (0,1)), created INTEGER NOT NULL) STRICT;' +
        'CREATE UNIQUE INDEX IF NOT EXISTS single_owner ON accounts(owner) WHERE owner=1;' +
        'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires INTEGER NOT NULL) STRICT;' +
        'CREATE INDEX IF NOT EXISTS by_expiry ON sessions(expires); CREATE INDEX IF NOT EXISTS by_account ON sessions(account); PRAGMA user_version=1;',
    );
  })();
  const find = db.prepare(
    'SELECT login,id,owner,expires FROM sessions JOIN accounts ON account=id WHERE token=? AND expires>?',
  );
  const byName = db.prepare('SELECT id,password,salt FROM accounts WHERE login=?');
  const empty = () => !db.prepare('SELECT 1 FROM accounts LIMIT 1').get();
  const sockets = new Map(),
    attempts = new Map();
  let deriving = 0;
  const cookieName = (origin) =>
    origin.startsWith('https:') ? '__Host-nh_desktop' : 'nh_local_' + new URL(origin).port;
  function token(req, origin) {
    const entries = (req.headers.cookie || '')
      .split(';')
      .map((v) => v.trim())
      .filter((v) => v.startsWith(cookieName(origin) + '='));
    if (entries.length !== 1) return;
    const raw = entries[0].split('=')[1];
    if (/^[a-f0-9]{64}$/.test(raw)) return digest(raw);
  }
  function identify(req, origin) {
    const key = token(req, origin);
    if (!key) return;
    const row = find.get(key, Date.now());
    if (!row) return;
    const socket = req.socket;
    if (!sockets.has(socket)) {
      const timeout = setTimeout(() => socket.destroy(), row.expires - Date.now()).unref();
      sockets.set(socket, key);
      socket.once('close', () => {
        sockets.delete(socket);
        clearTimeout(timeout);
      });
    } else sockets.set(socket, key);
    return row;
  }
  function revoke(key, except) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(key);
    for (const [s, k] of sockets) if (k === key && s !== except) s.destroy();
  }
  function setCookie(res, origin, value) {
    res.setHeader(
      'Set-Cookie',
      cookieName(origin) +
        '=' +
        value +
        '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
        (value ? lifetime : 0) +
        (origin.startsWith('https:') ? '; Secure' : ''),
    );
  }
  async function handle(req, res, origin, user) {
    const path = req.url.split('?')[0],
      local = network.local(req);
    const managed = local && user?.owner === 1;
    if (!path.startsWith('/_account/')) {
      if (user) return false;
      if (
        req.method === 'GET' &&
        (path === '/' || path === '/login/' || req.headers['sec-fetch-dest'] === 'document')
      ) {
        res
          .writeHead(200, {
            'cache-control': 'no-store',
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy':
              "default-src 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
          })
          .end(loginPage);
      } else json(res, 401, { error: '请先登录' });
      return true;
    }
    const reply = (status, value) => {
      json(res, status, value);
      return true;
    };
    if (req.method === 'GET' && path === '/_account/status')
      return reply(
        200,
        user
          ? { login: user.login, manage: managed, ...(managed ? network.status() : {}) }
          : { setup: local && empty() },
      );
    if (
      req.method !== 'POST' ||
      req.headers.origin !== origin ||
      req.headers['content-type'] !== 'application/json'
    )
      return reply(403, { error: '请从工作台操作' });
    let body;
    try {
      body = await input(req);
    } catch {
      return reply(400, { error: '请求无效' });
    }
    if (path === '/_account/logout' && user) {
      revoke(token(req, origin), req.socket);
      setCookie(res, origin, '');
      res.setHeader('Connection', 'close');
      res.setHeader('Clear-Site-Data', '"storage", "cache"');
      return reply(200, { ok: true });
    }
    if (path === '/_account/network' && managed) {
      try {
        await network.configure(body);
        return reply(200, network.status());
      } catch (e) {
        return reply(409, {
          error:
            e.code === 'LIMIT'
              ? 'Cloudflare 暂时限制申请临时地址（429），请稍后再试。'
              : body.value === 'quick'
                ? '临时隧道未能连接，请检查网络后重试。'
                : '无法应用连接设置，请检查地址、端口占用和证书。',
        });
      }
    }
    const setup =
      path === '/_account/setup' &&
      local &&
      empty() &&
      desktopProof &&
      req.headers['x-nh-desktop'] === desktopProof;
    const create = path === '/_account/create' && managed;
    if (!setup && !create && (path !== '/_account/login' || user))
      return reply(403, { error: '请在本机桌面端用管理员账号操作。' });
    const login = typeof body.login === 'string' ? body.login.normalize('NFKC').trim().toLowerCase() : '';
    const password = body.password;
    if (
      !/^[\p{L}\p{N}_.-]{2,40}$/u.test(login) ||
      typeof password !== 'string' ||
      password.length < 12 ||
      password.length > 128
    )
      return reply(400, { error: '账号为 2–40 个中英文字、数字或 ._-，密码为 12–128 个字符。' });
    const now = Date.now();
    for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
    const source = req.socket.remoteAddress + '|' + login;
    if (deriving >= 2 || attempts.size >= 512 || attempts.get(source)?.count >= 8)
      return reply(429, { error: '操作过于频繁，请稍后重试。' });
    const count = attempts.get(source) || { count: 0, until: now + 60000 };
    count.count++;
    attempts.set(source, count);
    deriving++;
    try {
      const row = byName.get(login),
        salt = row?.salt || random(),
        derived = await hash(password, salt);
      let id = row?.id;
      if (create || setup) {
        if (row || byName.get(login) || (setup && !empty())) return reply(409, { error: '账号已存在。' });
        if (create && !find.get(token(req, origin), Date.now())) return reply(403, { error: '请重新登录' });
        id = random();
        db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?)').run(
          id,
          login,
          salt,
          derived,
          setup ? 1 : 0,
          now,
        );
        if (create) return reply(201, { ok: true });
      } else if (!row || !timingSafeEqual(row.password, derived))
        return reply(401, { error: '账号或密码错误。' });
      attempts.delete(source);
      const raw = random();
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now);
      db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(raw), id, now + lifetime * 1000);
      // A previous login may have expired without explicitly signing out.
      res.setHeader('Clear-Site-Data', '"storage", "cache"');
      setCookie(res, origin, raw);
      return reply(200, { ok: true });
    } finally {
      deriving--;
    }
  }
  return {
    identify,
    handle,
    origin: network.origin,
    start: network.start,
    close: async () => {
      await network.close();
      db.close();
    },
  };
}
