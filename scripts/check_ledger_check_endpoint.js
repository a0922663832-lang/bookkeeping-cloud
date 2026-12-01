// scripts/check_ledger_check_endpoint.js
// 驗記帳雲新端點 POST /B/NEST0098/internal/ledger-check(開關前檢查,第 4 包):三種「該擋的」請求 + 格式 / 簽章錯誤。
// 只打 NEST0098(帳本代碼不是 NEST0098 就拒跑)。端點本身唯讀,這支腳本也不碰資料庫。
//
// 怎麼跑(在 bookkeeping-cloud-app 容器裡,對 harness 或已部署的正式程式):
//   BK_URL=http://127.0.0.1:3999 node scripts/check_ledger_check_endpoint.js
// 需要環境變數 WEBHOOK_HMAC_SECRET(容器裡本來就有)。
//
// 做法:先「讀回 NEST0098 的真實設定」(4408 / 4198 / 4101 的類別、四個帳戶、幾個事件的入帳方式)原樣印出,
// 再用真實設定組出「該擋的請求」,用跟主系統第 2 包 checkNewLedgerReady 同樣的判斷規則(下面 evaluate)
// 看會不會被擋:
//   1. 4408 不是 t5:問「4101 要 t5」(4101 真的是收入類 t1 → 一定不符)
//   2. 缺帳戶:問一個不存在的帳戶名
//   3. 折抵在待審:用真實設定查 leo_pos.pos_deposit_offset;若 NEST0098 本來就是 auto,這一項改查「沒設定的來源」(落到帳本全域設定);
//      兩者都是 auto 時用「假回應」只驗判斷規則,並明確標示是假的
// 判斷規則(evaluate)照介面 1:subjects[code].parent_type 要等於期待、accounts[name].exists 且 active、posting_modes[key] === 'auto'。
// exit code:全 PASS = 0。

'use strict';
const fs = require('fs'), crypto = require('crypto'), http = require('http'), https = require('https');

const BOOK = process.env.BK_BOOK || 'NEST0098';
if (BOOK !== 'NEST0098') { console.log(`拒跑:帳本代碼是 ${BOOK},這支只准打 NEST0098。`); process.exit(1); }
const BASE = process.env.BK_URL || 'http://127.0.0.1:3999';
let secret = process.env.WEBHOOK_HMAC_SECRET || process.env.BOOKKEEPING_CLOUD_HMAC_SECRET || '';
for (const p of ['/app/.bookkeeping_hmac']) { try { if (!secret && fs.existsSync(p)) secret = fs.readFileSync(p, 'utf8').trim(); } catch (_) { /* ignore */ } }
if (!secret) { console.log('沒有簽章鑰匙(WEBHOOK_HMAC_SECRET),請在記帳雲容器裡跑。'); process.exit(1); }

const PATH = `/B/${BOOK}/internal/ledger-check`;
let pass = 0, fail = 0;
const short = (x) => { try { return (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 400); } catch (_) { return String(x); } };
const ok = (l) => { pass++; console.log('  PASS', l); };
const bad = (l, x) => { fail++; console.log('  FAIL', l, x !== undefined ? '— ' + short(x) : ''); };
const chk = (c, l, x) => (c ? ok(l) : bad(l, x));

function send(obj, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
    const ts = Date.now().toString();
    const u = new URL(BASE + PATH);
    const signPath = o.signPath || u.pathname;
    const sig = crypto.createHmac('sha256', o.badSecret ? secret + 'x' : secret).update('v2.' + ts + '.POST.' + signPath + '.' + body).digest('hex');
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (!o.unsigned) Object.assign(headers, { 'X-Timestamp': ts, 'X-Signature': 'sha256=' + sig, 'X-Signature-Version': '2' });
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(d); } catch (_) { return d; } })() }));
    });
    req.setTimeout(20000, () => req.destroy(new Error('逾時')));
    req.on('error', (e) => resolve({ status: 0, json: e.message }));
    req.write(body); req.end();
  });
}

// 照介面 1 的判斷規則(主系統第 2 包 checkNewLedgerReady 做同一件事)
function evaluate(resp, want) {
  const problems = [];
  for (const [code, type] of Object.entries(want.subjects || {})) {
    const s = resp.subjects && resp.subjects[code];
    if (!s || !s.exists || !s.active) problems.push(`科目 ${code} 不存在或已停用`);
    else if (s.parent_type !== type) problems.push(`科目 ${code} 的類別是 ${s.parent_type},要是 ${type}`);
  }
  for (const n of want.accounts || []) {
    const a = resp.accounts && resp.accounts[n];
    if (!a || !a.exists) problems.push(`帳戶「${n}」不存在`);
    else if (!a.active) problems.push(`帳戶「${n}」已停用`);
  }
  for (const k of want.auto || []) {
    const m = resp.posting_modes && resp.posting_modes[k];
    if (m !== 'auto') problems.push(`${k} 的入帳方式是 ${m},要是 auto`);
  }
  return problems;
}

(async () => {
  console.log(`對 ${BASE}${PATH}`);
  const ACCTS = ['訂金保險箱', '收銀抽屜', '老闆保管現金', '彰化品圓'];
  const MODES = [
    { source: 'leo_pos', event_type: 'pos_deposit_offset' },
    { source: 'leo_pos', event_type: 'pos_deposit_offset_return' },
    { source: 'leo_inline', event_type: 'deposit_paid' },
    { source: 'leo_pos', event_type: 'pos_shift_settled' },
  ];
  console.log('[0 讀回 NEST0098 真實設定]');
  const ghost = `不存在的帳戶_${Date.now()}`;
  const r0 = await send({ subject_codes: ['4408', '4198', '4101', '9999'], account_names: [...ACCTS, ghost], posting_modes: MODES });
  chk(r0.status === 200 && r0.json.book_code === BOOK, '200、book_code = NEST0098', r0);
  if (r0.status !== 200) { console.log(`\nPASS ${pass}  FAIL ${fail}`); process.exit(1); }
  console.log('  真實設定(原樣):', JSON.stringify(r0.json));
  const s9 = r0.json.subjects['9999'];
  chk(s9 && s9.exists === false && s9.active === false && s9.parent_type === null && s9.name === null, '不存在的科目 → {exists:false, active:false, parent_type:null, name:null}', s9);
  const ag = r0.json.accounts[ghost];
  chk(ag && ag.exists === false && ag.active === false, '不存在的帳戶 → {exists:false, active:false}', ag);
  for (const k of MODES.map(m => `${m.source}.${m.event_type}`)) chk(typeof r0.json.posting_modes[k] === 'string', `posting_modes["${k}"] 有值(= ${r0.json.posting_modes[k]})`, r0.json.posting_modes);

  console.log('[1 擋法 1:4408 類別不對]');
  const p0 = evaluate(r0.json, { subjects: { 4408: 't5' } });
  console.log(`  NEST0098 的 4408 真實類別 = ${r0.json.subjects['4408'].parent_type}(預期 t5)→ 判斷結果:${p0.length ? p0.join(';') : '通過'}`);
  chk(r0.json.subjects['4408'].parent_type === 't5' && p0.length === 0, 'NEST0098 的 4408 = t5,通過檢查', p0);
  const pBad = evaluate(r0.json, { subjects: { 4101: 't5' } });
  chk(pBad.length === 1 && /4101/.test(pBad[0]), '問「4101 要 t5」(真實是收入類 t1)→ 被擋', pBad);

  console.log('[2 擋法 2:缺帳戶]');
  const pAcc = evaluate(r0.json, { accounts: [...ACCTS, ghost] });
  const realMissing = ACCTS.filter(n => !(r0.json.accounts[n] && r0.json.accounts[n].exists && r0.json.accounts[n].active));
  console.log(`  NEST0098 四個帳戶缺的:${realMissing.length ? realMissing.join('、') : '(都在)'}`);
  chk(pAcc.length === realMissing.length + 1 && pAcc.some(x => x.includes(ghost)), '多問一個不存在的帳戶 → 被擋(且只多擋這一個)', pAcc);

  console.log('[3 擋法 3:折抵還在待審]');
  const offKey = 'leo_pos.pos_deposit_offset';
  const realMode = r0.json.posting_modes[offKey];
  console.log(`  NEST0098 真實的 ${offKey} = ${realMode}`);
  if (realMode !== 'auto') {
    chk(evaluate(r0.json, { auto: [offKey] }).length === 1, '真實設定不是 auto → 被擋', realMode);
  } else {
    const r3 = await send({ posting_modes: [{ source: 'zz_unconfigured_source', event_type: 'x' }] });
    const gm = r3.status === 200 ? r3.json.posting_modes['zz_unconfigured_source.x'] : null;
    console.log(`  沒設定的來源會落到帳本全域設定 = ${gm}`);
    if (gm && gm !== 'auto') chk(evaluate(r3.json, { auto: ['zz_unconfigured_source.x'] }).length === 1, `沒設定的來源(落到全域 ${gm})→ 被擋(真回應)`, r3.json);
    else console.log('  (NEST0098 全域也是 auto,查不到真的 review;下面改用假回應只驗判斷規則)');
    chk(evaluate({ posting_modes: { [offKey]: 'review' } }, { auto: [offKey] }).length === 1, '【假回應】折抵 = review → 判斷規則會擋', null);
  }

  console.log('[4 格式 / 簽章錯誤]');
  let r = await send({ subject_codes: 'not-an-array' });
  chk(r.status === 400 && r.json && typeof r.json.error === 'string', 'subject_codes 不是清單 → 400 白話', r);
  r = await send({ account_names: Array.from({ length: 51 }, (_, i) => 'a' + i) });
  chk(r.status === 400, '帳戶名稱 51 項 → 400', r);
  r = await send({ subject_codes: [123] });
  chk(r.status === 400, '科目代號不是文字 → 400', r);
  r = await send({ posting_modes: [{ source: 'leo_pos' }] });
  chk(r.status === 400, '入帳方式缺事件類型 → 400', r);
  r = await send({ subject_codes: ['4408'] }, { badSecret: true });
  chk(r.status === 401, '簽章錯 → 401', r);
  r = await send({ subject_codes: ['4408'] }, { unsigned: true });
  chk(r.status === 401, '沒簽章 → 401', r);
  r = await send({ subject_codes: ['4408'] }, { signPath: '/B/NEST0099/internal/ledger-check' });
  chk(r.status === 401, '簽的網址不是這一個(改網址)→ 401', r);
  r = await send({});
  chk(r.status === 200 && Object.keys(r.json.subjects).length === 0, '空請求 → 200、全空', r);

  console.log(`\nPASS ${pass}  FAIL ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('腳本例外:', e.stack || e); process.exit(1); });
