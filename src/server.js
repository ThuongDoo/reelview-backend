import express from 'express';
import crypto from 'node:crypto';
import { config } from './config.js';
import { query, withTransaction, migrate } from './db.js';
import { encrypt, sign, unsign } from './crypto.js';
import { graphGet, graphGetAll, loginDialogUrl, exchangeCodeForLongLivedToken, GraphError } from './graph.js';
import { fetchReelsChunk, fetchPageDailyViews, serverStatus, ApiError } from './reels.js';

// Frontend (Vercel) proxy /api và /auth sang đây -> cookie là first-party trên domain frontend
const FRONTEND = config.baseUrl;
const SESSION_DAYS = 30;
const secureCookie = FRONTEND.startsWith('https://');

export const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '10kb' }));

// Cronjob gọi endpoint này mỗi 10 phút để Render free không ngủ
app.get('/healthz', (req, res) => res.json({ ok: true }));

// ===== Cookie / phiên đăng nhập =====
function readCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, maxAgeSec) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secureCookie) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function currentUserId(req) {
  const raw = unsign(readCookies(req).sid);
  if (!raw) return null;
  const [uid, exp] = raw.split(':');
  return Number(exp) > Date.now() ? uid : null;
}

function requireUser(req, res, next) {
  const uid = currentUserId(req);
  if (!uid) return res.status(401).json({ error: 'Chưa đăng nhập' });
  req.userId = uid;
  next();
}

// ===== Đăng nhập Facebook =====
const backWithError = (res, msg) => res.redirect(FRONTEND + '/?error=' + encodeURIComponent(msg));

app.get('/auth/login', (req, res) => {
  if (!config.fbAppId || !config.fbAppSecret) {
    return backWithError(res, 'Máy chủ chưa được cấu hình Facebook App (FB_APP_ID / FB_APP_SECRET)');
  }
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(res, 'oauth_state', state, 600);
  res.redirect(loginDialogUrl(state));
});

const PAGE_FIELDS = { fields: 'id,name,access_token,picture{url}', limit: 100 };

/**
 * Gom mọi page người dùng quản lý, mỗi page kèm Page Token riêng (mỗi page có hạn mức riêng):
 *  - /me/accounts: page được gán quyền trực tiếp cho tài khoản
 *  - /{business}/owned_pages, client_pages: page nằm trong Business Portfolio (cần quyền business_management)
 */
async function collectPages(userToken) {
  const byId = new Map();
  const add = (list) => list.forEach((p) => p.access_token && !byId.has(p.id) && byId.set(p.id, p));

  add(await graphGetAll('/me/accounts', PAGE_FIELDS, userToken));

  let businesses = [];
  try {
    businesses = await graphGetAll('/me/businesses', { fields: 'id,name', limit: 100 }, userToken);
  } catch (e) {
    // Người dùng không cấp business_management hoặc không có Business Portfolio -> bỏ qua
    console.warn('[auth] Không đọc được Business Portfolio:', e.message);
  }
  for (const b of businesses) {
    for (const edge of ['owned_pages', 'client_pages']) {
      try {
        add(await graphGetAll(`/${b.id}/${edge}`, PAGE_FIELDS, userToken));
      } catch (e) {
        console.warn(`[auth] ${b.name} /${edge}:`, e.message);
      }
    }
  }
  console.log(`[auth] ${byId.size} page (từ ${businesses.length} business)`);
  return [...byId.values()];
}

app.get('/auth/callback', async (req, res) => {
  const { code, state, error_description } = req.query;
  if (error_description) return backWithError(res, error_description);
  if (!code || !state || state !== readCookies(req).oauth_state) {
    return backWithError(res, 'Phiên đăng nhập không hợp lệ, vui lòng thử lại');
  }
  try {
    const userToken = await exchangeCodeForLongLivedToken(code);
    const { data: me } = await graphGet('/me', { fields: 'id,name' }, userToken);
    const pages = await collectPages(userToken);

    await withTransaction(async (db) => {
      const t = Date.now();
      await db.query(
        `INSERT INTO users (id, name, created_at, last_login_at) VALUES ($1, $2, $3, $3)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, last_login_at = EXCLUDED.last_login_at`,
        [me.id, me.name, t]);
      await db.query('DELETE FROM user_pages WHERE user_id = $1', [me.id]);
      for (const p of pages) {
        if (!p.access_token) continue;
        await db.query(
          `INSERT INTO pages (id, name, picture, token_enc) VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, picture = EXCLUDED.picture,
             token_enc = EXCLUDED.token_enc, status = 'ok', last_error = NULL`,
          [p.id, p.name, p.picture?.data?.url ?? null, encrypt(p.access_token)]);
        await db.query('INSERT INTO user_pages (user_id, page_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [me.id, p.id]);
      }
    });

    setCookie(res, 'oauth_state', '', 0);
    setCookie(res, 'sid', sign(`${me.id}:${Date.now() + SESSION_DAYS * 86400_000}`), SESSION_DAYS * 86400);
    res.redirect(FRONTEND + '/');
  } catch (e) {
    console.error('[auth]', e);
    backWithError(res, e instanceof GraphError ? `Facebook báo lỗi: ${e.message}` : 'Đăng nhập thất bại');
  }
});

app.post('/auth/logout', (req, res) => {
  setCookie(res, 'sid', '', 0);
  res.json({ ok: true });
});

// ===== API =====
const syncInfo = (lastSyncAt) => ({
  lastSyncAt: lastSyncAt || null,
  nextSyncAt: lastSyncAt ? lastSyncAt + config.syncCooldownMs : null,
  cooldownMs: config.syncCooldownMs,
  dev: config.isDev,
});

app.get('/api/me', requireUser, async (req, res) => {
  const { rows } = await query('SELECT id, name, last_sync_at FROM users WHERE id = $1', [req.userId]);
  if (!rows[0]) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const { last_sync_at, ...user } = rows[0];
  res.json({ user, sync: syncInfo(Number(last_sync_at)), server: serverStatus() });
});

/**
 * Bắt đầu 1 lần đồng bộ. Chỉ cho phép khi lần gần nhất đã cách ít nhất SYNC_COOLDOWN_MIN phút.
 * Dùng 1 câu UPDATE có điều kiện để 2 tab bấm cùng lúc cũng chỉ 1 tab được chạy.
 */
app.post('/api/sync', requireUser, async (req, res) => {
  const now = Date.now();
  const { rows } = await query(
    `UPDATE users SET last_sync_at = $1 WHERE id = $2 AND last_sync_at <= $3 RETURNING last_sync_at`,
    [now, req.userId, now - config.syncCooldownMs]);
  if (!rows[0]) {
    const cur = await query('SELECT last_sync_at FROM users WHERE id = $1', [req.userId]);
    const info = syncInfo(Number(cur.rows[0]?.last_sync_at));
    return res.status(429).json({
      error: `Mỗi lần đồng bộ cần cách nhau ít nhất ${config.syncCooldownMs / 60_000} phút`,
      code: 'sync_cooldown',
      ...info,
    });
  }
  res.json(syncInfo(now));
});

app.get('/api/pages', requireUser, async (req, res) => {
  const { rows } = await query(
    `SELECT p.id, p.name, p.picture, p.status, p.last_error, p.throttled_until
     FROM user_pages up JOIN pages p ON p.id = up.page_id
     WHERE up.user_id = $1 ORDER BY lower(p.name)`, [req.userId]);
  res.json({ pages: rows.map((p) => ({ ...p, throttled_until: Number(p.throttled_until) })) });
});

/**
 * Lấy 1 lô reels (tối đa 25). Body: { after?: string, sinceMs?: number }
 * Trả: { reels, after, throttledUntil }. Trình duyệt lưu reels vào IndexedDB và gọi tiếp với `after`.
 */
/** Page của user + kiểm tra đang trong 1 phiên đồng bộ hợp lệ (đã bấm Đồng bộ qua POST /api/sync) */
async function pageInSync(req, res) {
  const { rows } = await query(
    `SELECT p.* FROM user_pages up JOIN pages p ON p.id = up.page_id
     WHERE up.user_id = $1 AND p.id = $2`, [req.userId, req.params.id]);
  if (!rows[0]) {
    res.status(404).json({ error: 'Không tìm thấy page' });
    return null;
  }
  const u = await query('SELECT last_sync_at FROM users WHERE id = $1', [req.userId]);
  if (Date.now() - Number(u.rows[0]?.last_sync_at || 0) > config.syncWindowMs) {
    res.status(403).json({ error: 'Phiên đồng bộ đã hết hạn, hãy bấm Đồng bộ dữ liệu', code: 'sync_required' });
    return null;
  }
  return rows[0];
}

/** Lượt xem video của page theo ngày (90 ngày gần nhất) */
app.post('/api/pages/:id/daily', requireUser, async (req, res) => {
  const page = await pageInSync(req, res);
  if (page) res.json(await fetchPageDailyViews(page));
});

app.post('/api/pages/:id/reels', requireUser, async (req, res) => {
  const page = await pageInSync(req, res);
  if (!page) return;

  const after = typeof req.body?.after === 'string' ? req.body.after : null;
  const sinceMs = Number.isFinite(req.body?.sinceMs) ? req.body.sinceMs : 0;
  res.json(await fetchReelsChunk(page, { after, sinceMs }));
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Express 5 tự chuyển lỗi của async handler tới đây
app.use((err, req, res, _next) => {
  if (err instanceof ApiError) return res.status(err.status).json(err.body);
  console.error(err);
  res.status(500).json({ error: 'Lỗi máy chủ' });
});

export async function start(port = config.port) {
  await migrate();
  return app.listen(port, () => console.log(`ReelView API chạy ở cổng ${port} (frontend: ${FRONTEND})` +
    (config.isDev ? ' [CHẾ ĐỘ DEV: không giới hạn thời gian chờ đồng bộ]' : '')));
}
