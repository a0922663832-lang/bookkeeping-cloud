// scripts/harness_posting_server.js
// 「不部署也能跑新程式」的測試用小伺服器(第 4 包)。
// 只掛 posting 路由(/internal/posting、/internal/supersede、/internal/ledger-check、待審相關)在指定 port,
// 用正式 DATABASE_URL 連資料庫。**不跑 migration、不啟動任何 cron、不連 Redis、不掛登入與其他路由。**
// 只拿來對測試帳本 NEST0098 驗證;用完就停(kill),不留著。
//
// 怎麼起:見 docs / 回報(tar 進 bookkeeping-cloud-app 容器的 /tmp/bk-harness 後):
//   cd /tmp/bk-harness && NODE_PATH=/app/node_modules PORT=3999 node scripts/harness_posting_server.js
// 需要的環境變數(容器裡本來就有):DATABASE_URL、WEBHOOK_HMAC_SECRET。PORT 預設 3999。
//
// 保險:只接受帳本 NEST0098 的請求(別的帳本代碼一律 403,不進 posting 路由)。

'use strict';

const express = require('express');

const PORT = parseInt(process.env.PORT || process.argv[2] || '3999', 10);
const ONLY_BOOK = 'NEST0098';

if (!process.env.DATABASE_URL) { console.error('沒有 DATABASE_URL,拒絕啟動'); process.exit(1); }
if (!process.env.WEBHOOK_HMAC_SECRET) { console.error('沒有 WEBHOOK_HMAC_SECRET,拒絕啟動'); process.exit(1); }
if (PORT === 3001) { console.error('3999 以外請避開 3001(正式記帳雲的埠)'); process.exit(1); }

const postingRoutes = require('../src/routes/posting');

const app = express();
// 跟 src/server.js 一樣:保留原始 body 給簽章驗證用
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); },
}));

app.get('/health', (req, res) => res.json({ status: 'ok', harness: true, only_book: ONLY_BOOK }));

// 只准 NEST0098
app.use('/B/:bookCode', (req, res, next) => {
  if (String(req.params.bookCode || '').toUpperCase() !== ONLY_BOOK) {
    return res.status(403).json({ error: `測試用伺服器只接 ${ONLY_BOOK}` });
  }
  next();
});
app.use('/', postingRoutes);

app.use((req, res) => res.status(404).json({ error: '測試用伺服器沒有這個功能', path: req.path }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[harness error]', err.stack || err);
  if (res.headersSent) return;
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, ...(err.errCode ? { code: err.errCode } : {}) });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '送來的資料格式不對' });
  res.status(500).json({ error: '系統發生錯誤,已記錄' });
});

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[harness] posting-only server listening on 127.0.0.1:${PORT}(只接 ${ONLY_BOOK};沒跑 migration、沒有 cron)`);
});
const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
