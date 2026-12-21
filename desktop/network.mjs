import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { networkInterfaces } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';

function addresses() {
  return [
    ...new Set(
      Object.values(networkInterfaces())
        .flat()
        .filter(
          (a) =>
            a.family === 'IPv4' &&
            !a.internal &&
            /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
        )
        .map((a) => a.address),
    ),
  ];
}
function certificate(root, ip) {
  const file = join(root, 'lan-' + ip + '.pfx');
  const cert = (p) =>
    new X509Certificate(createSecureContext({ pfx: readFileSync(p) }).context.getCertificate());
  if (!existsSync(file) || Date.parse(cert(file).validTo) < Date.now() + 86400000) {
    const tmp = file + '.' + Date.now();
    execFileSync(join(process.cwd(), 'NovelHarness.exe'), ['--certificate', ip, tmp], {
      timeout: 15000,
      windowsHide: true,
    });
    cert(tmp);
    renameSync(tmp, file);
  }
  return readFileSync(file);
}
function quick(target, onExit) {
  const child = spawn(
    join(process.cwd(), 'cloudflared.exe'),
    ['tunnel', '--no-autoupdate', '--url', target],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        USERPROFILE: process.cwd(),
        HOME: process.cwd(),
      },
    },
  );
  const ready = new Promise((resolve, reject) => {
    let buffer = '',
      address;
    const timer = setTimeout(() => reject(Error('Tunnel timeout')), 30000);
    child.stderr.on('data', (chunk) => {
      buffer = (buffer + chunk).slice(-4096);
      if (/status 429|too many requests/i.test(buffer)) {
        clearTimeout(timer);
        reject(Object.assign(Error('429'), { code: 'LIMIT' }));
        return;
      }
      const url = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s)/);
      if (url) address = url[0];
      if (address && /Registered tunnel connection/.test(buffer)) {
        clearTimeout(timer);
        resolve(address);
      }
    });
    function stopped() {
      clearTimeout(timer);
      reject(Error('Tunnel failed'));
      onExit();
    }
    child.once('error', stopped);
    child.once('exit', stopped);
  });
  return {
    ready,
    close: () => {
      if (child.exitCode === null) child.kill();
    },
  };
}
export function desktopNetwork(root, options = {}) {
  let gateway,
    changing = false,
    warning = '';
  const config = join(root, 'connections.json'),
    active = new Map();
  function local(req) {
    return req.socket.server === gateway;
  }
  function origin(req) {
    if (local(req)) return 'http://127.0.0.1:' + gateway.address().port;
    for (const item of active.values()) if (req.socket.server === item.server) return item.origin;
    return null;
  }
  function close(kind) {
    const item = active.get(kind);
    if (!item) return;
    active.delete(kind);
    item.tunnel?.close();
    item.server.close();
    for (const socket of item.sockets) socket.destroy();
  }
  async function open(kind, value) {
    if (active.has(kind)) throw Error('disable before switching');
    const lan = kind === 'lan';
    let host = '127.0.0.1',
      url;
    if (lan) {
      if (!(options.addresses || addresses)().includes(value)) throw Error('invalid interface');
      host = value;
    } else if (value !== 'quick') {
      const u = new URL(value);
      if (
        u.protocol !== 'https:' ||
        u.origin !== value ||
        !u.hostname.includes('.') ||
        u.hostname.endsWith('.trycloudflare.com')
      )
        throw Error('invalid public origin');
      url = u.origin;
    }
    const tls = lan ? { pfx: (options.certificate || certificate)(root, host), minVersion: 'TLSv1.2' } : null;
    const server = lan ? https(tls) : http();
    const sockets = new Set();
    const item = { server, sockets, value, origin: null };
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    if (lan)
      item.fingerprint = new X509Certificate(
        createSecureContext(tls).context.getCertificate(),
      ).fingerprint256;
    for (const event of ['request', 'upgrade'])
      server.on(event, (req, ...rest) => {
        if (!item.origin || active.get(kind) !== item) return req.socket.destroy();
        if (!lan && value === 'quick') {
          if (![new URL(item.origin).host, '127.0.0.1:' + server.address().port].includes(req.headers.host))
            return req.socket.destroy();
          req.headers.host = new URL(item.origin).host;
        }
        gateway.emit(event, req, ...rest);
      });
    await new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(
        lan ? (options.lanPort ?? 3231) : value === 'quick' ? 0 : (options.proxyPort ?? 3232),
        host,
        ok,
      );
    });
    active.set(kind, item);
    try {
      server.on('error', () => {
        if (active.get(kind) === item) {
          close(kind);
          warning = '监听已停止，请检查端口。';
        }
      });
      if (lan) url = 'https://' + host + ':' + server.address().port;
      if (value === 'quick') {
        item.tunnel = (options.quick || quick)('http://127.0.0.1:' + server.address().port, () => {
          if (active.get(kind) === item) {
            close(kind);
            warning = '临时连接已停止，请重新开启。';
          }
        });
        url = await item.tunnel.ready;
      }
      if (active.get(kind) !== item) throw Error('closed');
      item.origin = url;
    } catch (e) {
      close(kind);
      throw e;
    }
  }
  async function configure({ kind, value }) {
    if (!['lan', 'public'].includes(kind) || typeof value !== 'string' || changing)
      throw Error('Invalid change');
    if (kind === 'public' && value.endsWith('/')) value = value.slice(0, -1);
    changing = true;
    try {
      warning = '';
      if (value) await open(kind, value);
      else close(kind);
      const persisted = Object.fromEntries(
        [...active].filter(([, item]) => item.value !== 'quick').map(([k, v]) => [k, v.value]),
      );
      try {
        writeFileSync(config + '.tmp', JSON.stringify(persisted), { mode: 0o600 });
        renameSync(config + '.tmp', config);
      } catch (e) {
        close(kind);
        throw e;
      }
    } finally {
      changing = false;
    }
  }
  return {
    origin,
    local,
    configure,
    async start(server) {
      gateway = server;
      if (!existsSync(config)) return;
      try {
        const data = JSON.parse(readFileSync(config, 'utf8'));
        for (const kind of ['lan', 'public'])
          if (data[kind] && data[kind] !== 'quick') {
            try {
              await open(kind, data[kind]);
            } catch {
              warning += (kind === 'lan' ? '局域网' : '公网') + '未能恢复，请检查地址与端口。';
            }
          }
      } catch {
        warning = '上次的连接未能恢复，请检查地址与端口。';
      }
    },
    status: () => ({
      interfaces: (options.addresses || addresses)(),
      warning,
      lan: active.get('lan')?.origin,
      fingerprint: active.get('lan')?.fingerprint,
      public: active.get('public')?.origin,
      temporary: active.get('public')?.value === 'quick',
    }),
    close: () => {
      for (const key of [...active.keys()]) close(key);
    },
  };
}
