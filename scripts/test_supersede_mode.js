// scripts/test_supersede_mode.js
// 第 4 包 F:/internal/supersede 的 replace,新版照「來源 + 事件類型」的入帳方式走。
//   auto → 直接入帳;review / 取不到事件類型 → 進待審;新版入帳失敗(422)→ 整包 ROLLBACK,原單不能被沖掉;
//   同一個 new_external_id 重送不重複;void 不變。
// 不需要 PostgreSQL / express:用一個「記憶體假資料庫」回答 posting.js 實際會下的 SQL(沒對到的 SQL 直接丟錯 → 測試紅),
//   withTransaction 假的會在 fn 丟錯時把整個資料還原成進來時的樣子(= ROLLBACK)。
//   這測的是「route 程式的流程與交易邊界」;真正 PostgreSQL 的 ROLLBACK 與 SQL 語法由遠端 harness 驗(見回報)。
//   node scripts/test_supersede_mode.js        全過 exit 0,有紅 exit 1

'use strict';

const Module = require('module');
const path = require('path');

delete process.env.WEBHOOK_HMAC_SECRET;
delete process.env.SHARED_POSTING_TOKEN;
process.env.HMAC_ALLOW_UNSIGNED = '1';        // 假 req 沒有簽章;只在這支測試的程序裡
delete process.env.NODE_ENV;

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
}

// ── 記憶體假資料庫 ─────────────────────────────────────────────────────
let S;   // state
function freshState() {
  return {
    nextId: 100,
    subjects: { 4408: { id: 1, parent_type: 't5' }, 4101: { id: 2, parent_type: 't1' }, 4198: { id: 3, parent_type: 't1' } },
    accounts: { 訂金保險箱: { id: 10, bal: 0 }, 收銀抽屜: { id: 11, bal: 0 } },
    pending: [],        // { id, external_source, external_id, status, resulting_journal_id }
    journals: [],       // { id, external_source, external_id, type, amount, subject_id, in, out, reversed_by_id, reverses_id, date }
    reverseAudit: 0,
  };
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const norm = (t) => String(t).replace(/\s+/g, ' ').trim();

function mockQuery(text, params) {
  const t = norm(text);
  const rows = (r) => ({ rows: r, rowCount: r.length });
  let m;
  if (/FROM books WHERE id = \$1 FOR SHARE/.test(t)) return rows([{ closed_through: null }]);
  if (/^INSERT INTO webhook_logs_inbound/.test(t)) return rows([{ id: 1 }]);
  if (/^UPDATE webhook_logs_inbound/.test(t)) return rows([]);

  if (/FROM pending_journals WHERE book_id = \$1 AND external_source = \$2 AND external_id = \$3 ORDER BY id DESC LIMIT 1 FOR UPDATE/.test(t)) {
    const r = S.pending.filter(p => p.external_source === params[1] && p.external_id === params[2]).slice(-1);
    return rows(r.map(p => ({ id: p.id, status: p.status })));
  }
  if (/^SELECT id, status FROM pending_journals WHERE book_id = \$1 AND external_source = \$2 AND external_id = \$3$/.test(t)) {
    return rows(S.pending.filter(p => p.external_source === params[1] && p.external_id === params[2]).map(p => ({ id: p.id, status: p.status })));
  }
  if (/^SELECT id FROM journal_logs WHERE book_id = \$1 AND external_source = \$2 AND external_id = \$3$/.test(t)) {
    return rows(S.journals.filter(j => j.external_source === params[1] && j.external_id === params[2]).map(j => ({ id: j.id })));
  }
  if (/^SELECT \* FROM journal_logs WHERE book_id = \$1 AND external_source = \$2 AND external_id = \$3 FOR UPDATE/.test(t)) {
    return rows(S.journals.filter(j => j.external_source === params[1] && j.external_id === params[2]).map(clone));
  }
  if (/^UPDATE pending_journals SET status = 'rejected'/.test(t)) {
    const p = S.pending.find(x => x.id === params[1]); p.status = 'rejected'; return rows([]);
  }
  if (/^INSERT INTO pending_journals/.test(t)) {
    const status = /'auto_posted'/.test(t) ? 'auto_posted' : 'pending';
    const id = S.nextId++;
    S.pending.push({ id, external_source: params[1], external_id: params[2], status, resulting_journal_id: null });
    return rows([{ id }]);
  }
  if (/^UPDATE pending_journals SET resulting_journal_id/.test(t)) {
    const p = S.pending.find(x => x.id === params[1]); p.resulting_journal_id = params[0]; return rows([]);
  }
  if ((m = /^SELECT id, parent_type FROM subjects WHERE book_id = \$1 AND code = \$2 AND is_active = TRUE/.exec(t))) {
    const s = S.subjects[params[1]]; return rows(s ? [{ id: s.id, parent_type: s.parent_type }] : []);
  }
  if (/^SELECT id FROM ag_accounts WHERE book_id = \$1 AND name = \$2 AND is_active = TRUE/.test(t)) {
    const a = S.accounts[params[1]]; return rows(a ? [{ id: a.id }] : []);
  }
  if (/^SELECT id FROM ag_accounts WHERE book_id = \$1 AND name = \$2 AND is_active = FALSE/.test(t)) return rows([]);
  if (/^INSERT INTO journal_logs/.test(t) && /reverses_id/.test(t)) {
    const j = { id: S.nextId++, external_source: null, external_id: null, type: params[2], amount: params[3], subject_id: params[4],
      transfer_out_account_id: params[6], transfer_in_account_id: params[7], reverses_id: params[11], reversed_by_id: null, date: params[1] };
    S.journals.push(j); return rows([clone(j)]);
  }
  if (/^INSERT INTO journal_logs/.test(t)) {   // 單式新單
    const j = { id: S.nextId++, external_source: params[11], external_id: params[12], type: params[2], amount: params[3], subject_id: params[4],
      transfer_out_account_id: params[6], transfer_in_account_id: params[7], reverses_id: null, reversed_by_id: null, date: params[1] };
    S.journals.push(j); return rows([clone(j)]);
  }
  if ((m = /^UPDATE ag_accounts SET current_balance = current_balance ([+-]) \$1/.exec(t))) {
    const a = Object.values(S.accounts).find(x => x.id === params[1]);
    a.bal += (m[1] === '+' ? 1 : -1) * Number(params[0]); return rows([]);
  }
  if (/^UPDATE journal_logs SET reversed_by_id = \$1/.test(t)) {
    S.journals.find(j => j.id === params[1]).reversed_by_id = params[0]; return rows([]);
  }
  if (/^INSERT INTO reverse_audit_log/.test(t)) { S.reverseAudit++; return rows([]); }
  if (/^UPDATE invoices SET is_void/.test(t)) return rows([]);
  if (/^SELECT code, name, parent_type, is_active FROM subjects WHERE book_id = \$1 AND code = ANY/.test(t)) {
    return rows(params[1].filter(c => S.subjects[c]).map(c => ({ code: c, name: S.subjects[c].name || c, parent_type: S.subjects[c].parent_type, is_active: S.subjects[c].active !== false })));
  }
  if (/^SELECT name, is_active FROM ag_accounts WHERE book_id = \$1 AND name = ANY/.test(t)) {
    return rows(params[1].filter(n => S.accounts[n]).map(n => ({ name: n, is_active: S.accounts[n].active !== false })));
  }
  throw new Error('假資料庫沒有對應的 SQL(測試要補):' + t.slice(0, 120));
}

const fakeDb = {
  query: async (text, params) => mockQuery(text, params),
  withTransaction: async (fn) => {
    const snap = clone(S);
    try {
      return await fn({ query: async (text, params) => mockQuery(text, params) });
    } catch (e) {
      S = snap;   // ROLLBACK
      throw e;
    }
  },
};

// ── 載入 posting.js(express.Router 換成「記下 handler」的假的)────────────
const routes = {};
const fakeRouter = { post: (p, ...h) => { routes[p] = h; }, get() {}, use() {} };
const stubs = {
  express: Object.assign(() => ({}), { Router: () => fakeRouter }),
  bcrypt: {}, jsonwebtoken: {}, pg: { Pool: function Pool() {} },
};
const realLoad = Module._load;
Module._load = function (request, parent) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  if (/(^|[\\/])db(\.js)?$/.test(request) && parent && /posting\.js$/.test(parent.filename || '')) return fakeDb;
  if (/(^|[\\/])auth(\.js)?$/.test(request) && parent && /posting\.js$/.test(parent.filename || '')) {
    return { requireAuth: (req, res, next) => next && next() };
  }
  return realLoad.apply(this, arguments);
};
require(path.join('..', 'src', 'routes', 'posting.js'));
Module._load = realLoad;

const supersede = routes['/B/:bookCode/internal/supersede'];
const handler = supersede[supersede.length - 1];

async function callSupersede(cfg, body) {
  const req = {
    book: { id: 1, code: 'NEST0098', posting_mode: 'review', posting_mode_per_source: cfg },
    headers: {}, method: 'POST', path: '/B/NEST0098/internal/supersede', params: { bookCode: 'NEST0098' },
    body, rawBody: JSON.stringify(body), originalUrl: '/B/NEST0098/internal/supersede', ip: '127.0.0.1',
  };
  let status = 0, json = null;
  const res = { status(s) { status = s; return this; }, json(j) { json = j; return this; } };
  let err = null;
  await new Promise((resolve) => handler(req, res, (e) => { err = e; resolve(); }).then(() => resolve()));
  if (err) throw err;
  return { status, json };
}

const incomeJournal = (amount, extra) => ({ date: '2026-11-29', type: 'income', amount, subject_code: '4408', transfer_in_account_ref: '訂金保險箱', summary: '[訂金] test', ...(extra || {}) });
function seedBase() {   // 原單:已入帳的單式 income 1000,保險箱 +1000
  S = freshState();
  S.accounts['訂金保險箱'].bal = 1000;
  S.journals.push({ id: 50, external_source: 'leo_inline', external_id: 'deposit:D1#paid', type: 'income', amount: 1000, subject_id: 1,
    transfer_out_account_id: null, transfer_in_account_id: 10, reverses_id: null, reversed_by_id: null, date: '2026-11-29', is_composite: false });
  S.pending.push({ id: 51, external_source: 'leo_inline', external_id: 'deposit:D1#paid', status: 'auto_posted', resulting_journal_id: 50 });
}
const replaceBody = (over) => ({
  external_source: 'leo_inline', base_external_id: 'deposit:D1#paid', action: 'replace', reason: '訂金改金額',
  event_id: 'deposit.supersede.1.v2', new_external_id: 'deposit:D1#paid@v2', event_type: 'deposit_paid',
  proposed_journal: incomeJournal(2000), payload: { deposit_id: 1 }, ...(over || {}),
});
const AUTO = { leo_inline: { deposit_paid: 'auto' } };
const REVIEW = { leo_inline: { deposit_paid: 'review' } };
const base = () => S.journals.find(j => j.id === 50);

(async () => {
  console.log('[1 auto:新版直接入帳]');
  seedBase();
  let r = await callSupersede(AUTO, replaceBody());
  ok(r.status === 200 && r.json.ok && r.json.new_mode === 'auto', '回 200、new_mode = auto', r);
  ok(!!r.json.new_journal_id && !!r.json.reversed_journal_id, '回報新版分錄與沖銷單', r.json);
  ok(base().reversed_by_id === r.json.reversed_journal_id, '原單已被沖掉');
  ok(S.accounts['訂金保險箱'].bal === 2000, '保險箱 = 1000 − 1000 + 2000 = 2000', S.accounts);
  const np = S.pending.find(p => p.external_id === 'deposit:D1#paid@v2');
  ok(np && np.status === 'auto_posted' && np.resulting_journal_id === r.json.new_journal_id, '待審表留一列 auto_posted(跟直接入帳同款)', np);
  ok(S.journals.find(j => j.id === r.json.new_journal_id).external_id === 'deposit:D1#paid@v2', '新分錄的單據代號 = new_external_id');

  console.log('[2 冪等:同一個 new_external_id 重送]');
  const before = clone(S);
  r = await callSupersede(AUTO, replaceBody());
  ok(r.status === 200 && r.json.idempotent === true, '回 idempotent', r);
  ok(JSON.stringify(S) === JSON.stringify(before), '資料完全沒變(沒重複入帳、沒重複沖)');

  console.log('[2b 拿已被沖掉的舊版當原單送新單號 → 不准直接入帳,進待審]');
  // 接著 [2] 的狀態:v1 已被沖、v2 在帳上。再拿 v1 當原單送 v3
  r = await callSupersede(AUTO, replaceBody({ new_external_id: 'deposit:D1#paid@v3', event_id: 'deposit.supersede.1.v3', proposed_journal: incomeJournal(3000) }));
  ok(r.status === 200 && r.json.new_mode === 'review' && !r.json.new_journal_id, '原單已沖過 → 新版進待審、沒有新分錄', r.json);
  ok(S.accounts['訂金保險箱'].bal === 2000, '保險箱仍是 2000(沒有跟 v2 重複入帳)', S.accounts);

  console.log('[3 review:新版進待審,跟以前一樣]');
  seedBase();
  r = await callSupersede(REVIEW, replaceBody());
  ok(r.status === 200 && r.json.new_mode === 'review' && !r.json.new_journal_id && !!r.json.new_pending_id, '回 200、進待審、沒有新分錄', r);
  ok(base().reversed_by_id && S.accounts['訂金保險箱'].bal === 0, '原單照樣沖掉(保險箱 0)');
  ok(S.pending.find(p => p.external_id === 'deposit:D1#paid@v2').status === 'pending', '新版待審狀態 = pending');

  console.log('[4 取不到事件類型 → 保守進待審(即使來源設成 auto)]');
  seedBase();
  const noEv = replaceBody(); delete noEv.event_type;
  r = await callSupersede(AUTO, noEv);
  ok(r.status === 200 && r.json.new_mode === 'review', '沒帶 event_type → 進待審', r.json);
  seedBase();
  const payEv = replaceBody(); delete payEv.event_type; payEv.payload = { event_type: 'deposit_paid' };
  r = await callSupersede(AUTO, payEv);
  ok(r.status === 200 && r.json.new_mode === 'auto', 'payload.event_type 也認', r.json);

  console.log('[5 來源設成 manual:新版仍進待審(不擋改單)]');
  seedBase();
  r = await callSupersede({ leo_inline: { deposit_paid: 'manual' } }, replaceBody());
  ok(r.status === 200 && r.json.new_mode === 'review', 'manual → 進待審', r.json);

  console.log('[6 新版入帳失敗 → 整包還原,舊的不能被沖掉]');
  for (const [name, pj] of [
    ['科目不存在', incomeJournal(2000, { subject_code: '9999' })],
    ['帳戶不存在', incomeJournal(2000, { transfer_in_account_ref: '不存在的帳戶' })],
    ['複式單不平(4408 +500 / 4101 −300)', { date: '2026-11-29', type: 'composite', summary: 'x', legs: [
      { kind: 'subject', subject_code: '4408', amount: 500 }, { kind: 'subject', subject_code: '4101', amount: -300 }] }],
  ]) {
    seedBase();
    const snap = clone(S);
    r = await callSupersede(AUTO, replaceBody({ proposed_journal: pj }));
    ok(r.status === 422, `${name} → 422`, r);
    ok(JSON.stringify(S) === JSON.stringify(snap), `${name}:資料完全沒動(原單沒被沖、保險箱還是 1000、沒新待審)`);
    ok(!base().reversed_by_id && S.accounts['訂金保險箱'].bal === 1000, `${name}:原單仍有效、保險箱 1000`);
  }

  console.log('[7 auto 新版改收款帳戶(單式)]');
  seedBase();
  r = await callSupersede(AUTO, replaceBody({ proposed_journal: { date: '2026-11-29', type: 'income', amount: 1500, subject_code: '4408', transfer_in_account_ref: '收銀抽屜' } }));
  ok(r.status === 200 && r.json.new_mode === 'auto' && S.accounts['收銀抽屜'].bal === 1500 && S.accounts['訂金保險箱'].bal === 0, '改付款帳戶:保險箱 0、抽屜 1500', S.accounts);

  console.log('[8 void 不變]');
  seedBase();
  r = await callSupersede(AUTO, { external_source: 'leo_inline', base_external_id: 'deposit:D1#paid', action: 'void', reason: '打錯' });
  ok(r.status === 200 && r.json.reversed_journal_id && !r.json.new_pending_id && !r.json.new_journal_id && r.json.new_mode === undefined, 'void:只沖原單', r.json);
  ok(S.accounts['訂金保險箱'].bal === 0 && S.pending.length === 1, '保險箱 0、沒有新待審');

  console.log('[9 找不到原單 → 409(不變)]');
  S = freshState();
  r = await callSupersede(AUTO, replaceBody());
  ok(r.status === 409 && r.json.code === 'base_not_found', '原單還沒送到 → 409', r);

  console.log('[10 ledger-check 端點(唯讀)]');
  const lc = routes['/B/:bookCode/internal/ledger-check'];
  const callLc = async (cfg, body) => {
    const req = { book: { id: 1, code: 'NEST0098', posting_mode: 'review', posting_mode_per_source: cfg }, headers: {}, method: 'POST', path: '/B/NEST0098/internal/ledger-check', body, rawBody: JSON.stringify(body) };
    let status = 0, json = null;
    const res = { status(s) { status = s; return this; }, json(j) { json = j; return this; } };
    let err = null;
    await new Promise((resolve) => lc[lc.length - 1](req, res, (e) => { err = e; resolve(); }).then(() => resolve()));
    if (err) return { status: err.status || 500, json: { error: err.message } };
    return { status, json };
  };
  S = freshState(); S.subjects['4408'].name = '預收訂金'; S.accounts['收銀抽屜'].active = false;
  const snapLc = JSON.stringify(S);
  r = await callLc({ leo_pos: { pos_deposit_offset: 'review' } }, { subject_codes: ['4408', '4101', '9999'], account_names: ['訂金保險箱', '收銀抽屜', '彰化品圓'],
    posting_modes: [{ source: 'leo_pos', event_type: 'pos_deposit_offset' }, { source: 'leo_pos', event_type: 'pos_deposit_offset_return' }, { source: 'x', event_type: 'y' }] });
  ok(r.status === 200 && r.json.book_code === 'NEST0098', '200', r);
  ok(JSON.stringify(r.json.subjects['4408']) === JSON.stringify({ exists: true, active: true, parent_type: 't5', name: '預收訂金' }), '4408 = t5 預收訂金', r.json.subjects);
  ok(JSON.stringify(r.json.subjects['9999']) === JSON.stringify({ exists: false, active: false, parent_type: null, name: null }), '不存在科目的格式', r.json.subjects['9999']);
  ok(r.json.accounts['收銀抽屜'].exists && !r.json.accounts['收銀抽屜'].active, '停用帳戶 exists true / active false', r.json.accounts);
  ok(JSON.stringify(r.json.accounts['彰化品圓']) === JSON.stringify({ exists: false, active: false }), '不存在帳戶的格式', r.json.accounts);
  ok(r.json.posting_modes['leo_pos.pos_deposit_offset'] === 'review' && r.json.posting_modes['leo_pos.pos_deposit_offset_return'] === 'review' && r.json.posting_modes['x.y'] === 'review', '入帳方式照 resolvePostingMode(含反向事件別名、沒設定落到全域)', r.json.posting_modes);
  ok(JSON.stringify(S) === snapLc, '沒有改任何資料');
  r = await callLc({}, { subject_codes: 'x' });
  ok(r.status === 400, '格式不對 → 400', r);
  r = await callLc({}, { account_names: Array.from({ length: 51 }, (_, i) => 'a' + i) });
  ok(r.status === 400, '51 項 → 400', r);

  console.log(`\nPASS ${pass}  FAIL ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('測試例外:', e.stack || e); process.exit(1); });
