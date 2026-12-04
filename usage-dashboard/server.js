'use strict';

/* Local-only dashboard server. Zero dependencies.
 * Serves the page, stores keys in data/keys.json (mode 600),
 * and runs live provider checks. Binds 127.0.0.1 only. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { PROVIDERS, getProvider, checkProvider } = require('./lib/providers');

const PORT = Number(process.env.PORT || 3457);
const HOST = '127.0.0.1';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const KEYS_FILE = path.join(ROOT, 'data', 'keys.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/* ---------------- key store ---------------- */

function loadKeys() {
  try {
    const raw = fs.readFileSync(KEYS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveKeys(keys) {
  fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
  fs.writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(KEYS_FILE, 0o600);
  } catch {
    /* best effort on odd filesystems */
  }
}

function mask(value) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

function keyStatus() {
  const keys = loadKeys();
  const out = {};
  for (const p of PROVIDERS) {
    const saved = keys[p.id] || {};
    const fields = {};
    for (const f of p.fields) {
      fields[f.name] = saved[f.name] ? mask(saved[f.name]) : '';
    }
    out[p.id] = { hasKey: Boolean(saved.key), fields };
  }
  return out;
}

/* ---------------- http helpers ---------------- */

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res) {
  let rel = reqPath === '/' ? '/index.html' : reqPath;
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC, safe);
  if (!file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) {
    send(res, 403, { error: 'Forbidden' });
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      send(res, 404, { error: 'Not found' });
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length });
    res.end(data);
  });
}

/* ---------------- routes ---------------- */

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/providers') {
    send(res, 200, { providers: PROVIDERS });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/keys') {
    send(res, 200, { keys: keyStatus() });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/keys') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      send(res, 400, { error: 'Invalid JSON body.' });
      return;
    }
    const provider = getProvider(body && body.provider);
    if (!provider) {
      send(res, 400, { error: 'Unknown provider.' });
      return;
    }
    const values = (body && body.values) || {};
    const missing = provider.fields.filter((f) => f.required && !String(values[f.name] || '').trim());
    if (missing.length) {
      send(res, 400, { error: `Missing required field: ${missing[0].label}` });
      return;
    }
    const keys = loadKeys();
    const saved = {};
    for (const f of provider.fields) {
      const v = String(values[f.name] || '').trim();
      if (v) saved[f.name] = v;
    }
    keys[provider.id] = Object.assign({}, keys[provider.id], saved);
    saveKeys(keys);
    send(res, 200, { ok: true, keys: keyStatus() });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/keys/')) {
    const id = pathname.slice('/api/keys/'.length);
    if (!getProvider(id)) {
      send(res, 400, { error: 'Unknown provider.' });
      return;
    }
    const keys = loadKeys();
    delete keys[id];
    saveKeys(keys);
    send(res, 200, { ok: true, keys: keyStatus() });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/check-all') {
    const keys = loadKeys();
    const results = {};
    await Promise.all(
      PROVIDERS.map(async (p) => {
        if (!keys[p.id] || !keys[p.id].key) {
          results[p.id] = { provider: p.id, skipped: true };
          return;
        }
        results[p.id] = await checkProvider(p.id, keys[p.id]);
      })
    );
    send(res, 200, { results });
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/check/')) {
    const id = pathname.slice('/api/check/'.length);
    if (!getProvider(id)) {
      send(res, 400, { error: 'Unknown provider.' });
      return;
    }
    const keys = loadKeys();
    if (!keys[id] || !keys[id].key) {
      send(res, 400, { error: 'No API key saved for this provider.' });
      return;
    }
    send(res, 200, await checkProvider(id, keys[id]));
    return;
  }

  if (req.method === 'GET' && !pathname.startsWith('/api/')) {
    serveStatic(pathname, res);
    return;
  }

  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) send(res, 500, { error: String((e && e.message) || e) });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Provider usage dashboard: http://${HOST}:${PORT}`);
});
