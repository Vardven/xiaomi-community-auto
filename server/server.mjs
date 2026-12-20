// NAS / 服务器版入口：与 Cloudflare Worker 版共用 src/ 全部业务代码，
// 区别只是运行环境：KV 换成本地 JSON 文件、Cron 换成进程内定时器、
// 静态面板由本进程直接提供。请求从部署机器的 IP 发出（家宽 IP 更像正常用户）。
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const port = Number(process.env.PORT) || 8787;
await mkdir(dataDir, { recursive: true });
const dbFile = path.join(dataDir, 'midaily.json');

// ---- 文件版 KV（接口与 Cloudflare KV 的 get/put/delete 对齐）----
let db = {};
if (existsSync(dbFile)) {
  try { db = JSON.parse(await readFile(dbFile, 'utf8')); } catch { db = {}; }
}
let writeChain = Promise.resolve();
function persist() {
  writeChain = writeChain.then(async () => {
    const tmp = `${dbFile}.tmp`;
    await writeFile(tmp, JSON.stringify(db));
    await rename(tmp, dbFile);
  });
  return writeChain;
}
const kv = {
  async get(key) {
    const entry = db[key];
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt < Date.now()) { delete db[key]; await persist(); return null; }
    return entry.value;
  },
  async put(key, value, options = {}) {
    db[key] = { value: String(value), expiresAt: options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : null };
    await persist();
  },
  async delete(key) { delete db[key]; await persist(); },
};

// ---- 静态面板 ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const assets = {
  async fetch(request) {
    const url = new URL(request.url);
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!/^[\w.-]+$/.test(name)) return new Response('not found', { status: 404 });
    try {
      const body = await readFile(path.join(root, 'public', name));
      return new Response(body, { headers: { 'content-type': TYPES[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-cache' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  },
};

const env = {
  MI_KV: kv,
  ASSETS: assets,
  DATA_KEY: process.env.DATA_KEY || '',
  SETUP_TOKEN: process.env.SETUP_TOKEN || '',
  COOKIE_SECURE: process.env.COOKIE_SECURE || 'false',
  PBKDF2_ITERATIONS: process.env.PBKDF2_ITERATIONS || '100000',
  CAPTCHA_PROVIDER: process.env.CAPTCHA_PROVIDER || '2captcha',
  CAPTCHA_API_KEY: process.env.CAPTCHA_API_KEY || '',
  CAPTCHA_API_BASE: process.env.CAPTCHA_API_BASE || '',
  CAPTCHA_TIMEOUT_MS: process.env.CAPTCHA_TIMEOUT_MS || '',
  CAPTCHA_POLL_INTERVAL_MS: process.env.CAPTCHA_POLL_INTERVAL_MS || '',
  CAPTCHA_REQUEST_TIMEOUT_MS: process.env.CAPTCHA_REQUEST_TIMEOUT_MS || '',
  CAPTCHA_DELAY_MIN_MS: process.env.CAPTCHA_DELAY_MIN_MS || '',
  CAPTCHA_DELAY_MAX_MS: process.env.CAPTCHA_DELAY_MAX_MS || '',
  CHECKIN_SOLVER_TIMEOUT_MS: process.env.CHECKIN_SOLVER_TIMEOUT_MS || '',
  CHECKIN_VERIFY_COOKIE: process.env.CHECKIN_VERIFY_COOKIE || '',
};

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const request = new Request(`http://${req.headers.host || 'localhost'}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.writeHead(500); res.end('internal error');
  }
});
server.listen(port, () => console.log(`小米社区任务自动化已启动：http://0.0.0.0:${port}（数据目录 ${dataDir}）`));

// ---- 定时轮询（与 Worker Cron 相同：每 5 分钟挑到点账号）----
async function tick() {
  try { await worker.scheduled({ scheduledTime: Date.now() }, env); } catch (err) { console.error(err); }
}
setInterval(tick, 5 * 60 * 1000);
tick();
