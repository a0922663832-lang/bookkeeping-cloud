// scripts/test_closed_through.js
// GET /B/:bookCode/internal/closed-through(唯讀;進貨月結問「關帳到哪天」)的單元測試。
// 不需要 PostgreSQL / express / node_modules:模組換空殼,把 router.get 註冊的處理函式撈出來直接呼叫。
//   node scripts/test_closed_through.js        全過 exit 0,有紅 exit 1

'use strict';

process.env.WEBHOOK_HMAC_SECRET = 'test-secret';
const Module = require('module');
const crypto = require('crypto');

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
}
function eq(actual, expected, name) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), name, { actual, expected });
}

// ── 假的資料庫:books 表 ────────────────────────────────────────────────
const books = [
  { code: 'NEST0001', is_active: true, closed_through: null },
  { code: 'NEST0002', is_active: true, closed_through: new Date(2026, 9, 31) },   // pg 的 DATE = 本地午夜 Date:10/31(月底)
  { code: 'NEST0003', is_active: true, closed_through: new Date(2026, 10, 1) },   // 11/01(月初)
  { code: 'NEST0004', is_active: true, closed_through: '2026-12-31' },            // 字串也要得
  { code: 'NEST0005', is_active: false, closed_through: new Date(2026, 0, 1) },   // 已關閉的帳本
];
const sqlLog = [];
async function fakeQuery(text, params) {
  sqlLog.push(text);
  if (!/^\s*SELECT closed_through FROM books WHERE code = \$1/.test(text)) throw new Error('意外的 SQL: ' + text);
  return { rows: books.filter(b => b.code === params[0] && b.is_active).map(b => ({ closed_through: b.closed_through })) };
}

// ── 載入 reconciliation.js 用的空殼 ─────────────────────────────────────
const routes = {};
const fakeRouter = new Proxy({}, {
  get: (t, k) => (k in t ? t[k] : (p, ...h) => { if (typeof p === 'string') routes[`${String(k).toUpperCase()} ${p}`] = h[h.length - 1]; return fakeRouter; }),
});
const stubs = {
  express: Object.assign(() => ({}), { Router: () => fakeRouter }),
  bcrypt: {}, jsonwebtoken: {}, pg: { Pool: function Pool() {} }, ioredis: function Redis() {}, 'node-cron': { schedule() {} },
};
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  if (/(^|[\/])db(\.js)?$/.test(request)) return { query: fakeQuery, getPool() {}, withTransaction: async () => ({}) };
  if (/(^|[\/])auth(\.js)?$/.test(request)) return { requireAuth: (req, res, next) => next && next() };
  if (/(^|[\/])reconcileCron(\.js)?$/.test(request)) return { RECON_BOOK_CODE: 'NEST0001', runFor: async () => ({}) };
  return realLoad.apply(this, arguments);
};
require('../src/routes/reconciliation');
Module._load = realLoad;
const handler = routes['GET /B/:bookCode/internal/closed-through'];

function sign(ts, url, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret || 'test-secret').update(`${ts}.${url}`).digest('hex');
}
async function call(code, o) {
  const opt = o || {};
  const url = opt.url || `/B/${code}/internal/closed-through`;
  const ts = opt.ts !== undefined ? opt.ts : Date.now();
  const headers = {};
  if (!opt.unsigned) {
    headers['x-timestamp'] = String(ts);
    headers['x-signature'] = opt.sig || sign(ts, opt.signUrl || url, opt.secret);
  }
  const req = { headers, originalUrl: url, params: { bookCode: code }, query: {} };
  const out = { status: 200, body: undefined };
  const res = { status(s) { out.status = s; return res; }, json(b) { out.body = b; return res; } };
  await handler(req, res, (e) => { if (e) throw e; });
  return out;
}

(async () => {
  ok(typeof handler === 'function', '端點有掛上 GET /B/:bookCode/internal/closed-through');

  console.log('[簽章對]');
  eq(await call('NEST0001'), { status: 200, body: { closed_through: null } }, '沒關帳 → 200 { closed_through: null }');
  eq(await call('NEST0002'), { status: 200, body: { closed_through: '2026-10-31' } }, '關帳日在月底 10/31 → 字串不位移');
  eq(await call('NEST0003'), { status: 200, body: { closed_through: '2026-11-01' } }, '關帳日在月初 11/01 → 字串不位移');
  eq(await call('NEST0004'), { status: 200, body: { closed_through: '2026-12-31' } }, '資料庫給字串 → 原樣 YYYY-MM-DD');
  eq(await call('nest0002'), { status: 200, body: { closed_through: '2026-10-31' } }, '帳本代碼小寫也認');

  console.log('[簽章錯 / 過期 → 401]');
  let r = await call('NEST0002', { unsigned: true });
  eq(r.status, 401, '沒簽章標頭 → 401'); ok(typeof r.body.error === 'string', '401 帶 { error }', r.body);
  eq((await call('NEST0002', { secret: 'wrong' })).status, 401, '簽章錯(密鑰不對)→ 401');
  eq((await call('NEST0002', { signUrl: '/B/NEST0001/internal/closed-through' })).status, 401, '簽的網址不是這一個 → 401');
  eq((await call('NEST0002', { ts: Date.now() - 6 * 60 * 1000 })).status, 401, '時間戳過期(6 分鐘前)→ 401');
  eq((await call('NEST0002', { ts: Date.now() + 6 * 60 * 1000 })).status, 401, '時間戳在未來 6 分鐘 → 401');
  eq((await call('NEST0002', { sig: 'sha256=zz' })).status, 401, '簽章不是 hex → 401');
  ok(!('closed_through' in ((await call('NEST0002', { secret: 'wrong' })).body || {})), '401 不洩漏 closed_through');

  console.log('[帳本不存在 → 404]');
  r = await call('NEST9999');
  eq(r.status, 404, '帳本代碼不存在 → 404'); ok(typeof r.body.error === 'string', '404 帶 { error }', r.body);
  eq((await call('NEST0005')).status, 404, '已關閉的帳本 → 404');
  eq((await call('ab')).status, 400, '代碼格式不對 → 400(同其他端點)');
  eq((await call('NEST9999', { unsigned: true })).status, 401, '沒簽章就先 401(不洩漏帳本存不存在)');

  console.log('[唯讀]');
  ok(sqlLog.every(s => /^\s*SELECT/i.test(s)), '只下過 SELECT', sqlLog);

  console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}: PASS=${pass} FAIL=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('腳本例外:', e.stack || e); process.exit(1); });
