import express from 'express';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db } from './db.js';
import { encrypt, sign, unsign } from './crypto.js';
import { graphGet, graphGetAll, loginDialogUrl, exchangeCodeForLongLivedToken, GraphError } from './graph.js';
import { startScanner, scannerStatus } from './scanner.js';

// Frontend (Vercel) proxy /api và /auth sang đây -> cookie là first-party trên domain frontend
const FRONTEND = config.baseUrl;
const app = express();
app.set('trust proxy', true);

app.get('/healthz', (req, res) => res.json({ ok: true }));
const SESSION_DAYS = 30;
const secureCookie = config.baseUrl.startsWith('https://');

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

const ownsPage = db.prepare('SELECT 1 FROM user_pages WHERE user_id = ? AND page_id = ?');
function requirePageAccess(req, res, next) {
  if (!ownsPage.get(req.userId, req.params.id)) return res.status(404).json({ error: 'Không tìm thấy page' });
  next();
}

// ===== Đăng nhập Facebook =====
app.get('/auth/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(res, 'oauth_state', state, 600);
  res.redirect(loginDialogUrl(state));
});

const upsertUser = db.prepare(`
  INSERT INTO users (id, name, created_at, last_login_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_login_at = excluded.last_login_at`);
const upsertPage = db.prepare(`
  INSERT INTO pages (id, name, picture, token_enc, status, next_scan_at) VALUES (?, ?, ?, ?, 'queued', 0)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, picture = excluded.picture, token_enc = excluded.token_enc,
    status = CASE WHEN pages.status = 'token_invalid' THEN 'queued' ELSE pages.status END`);
const clearUserPages = db.prepare('DELETE FROM user_pages WHERE user_id = ?');
const linkUserPage = db.prepare('INSERT OR IGNORE INTO user_pages (user_id, page_id) VALUES (?, ?)');

app.get('/auth/callback', async (req, res) => {
  const { code, state, error_description } = req.query;
  if (error_description) return res.redirect(FRONTEND + '/?error=' + encodeURIComponent(error_description));
  if (!code || !state || state !== readCookies(req).oauth_state) {
    return res.redirect(FRONTEND + '/?error=' + encodeURIComponent('Phiên đăng nhập không hợp lệ, vui lòng thử lại'));
  }
  try {
    const userToken = await exchangeCodeForLongLivedToken(code);
    const { data: me } = await graphGet('/me', { fields: 'id,name' }, userToken);
    // Mỗi page trả về kèm Page Token riêng -> mỗi page có hạn mức riêng, không dồn vào 1 user
    const pages = await graphGetAll('/me/accounts', { fields: 'id,name,access_token,picture{url}', limit: 100 }, userToken);

    db.exec('BEGIN');
    try {
      upsertUser.run(me.id, me.name, Date.now(), Date.now());
      clearUserPages.run(me.id);
      for (const p of pages) {
        if (!p.access_token) continue;
        upsertPage.run(p.id, p.name, p.picture?.data?.url ?? null, encrypt(p.access_token));
        linkUserPage.run(me.id, p.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    setCookie(res, 'oauth_state', '', 0);
    setCookie(res, 'sid', sign(`${me.id}:${Date.now() + SESSION_DAYS * 86400_000}`), SESSION_DAYS * 86400);
    res.redirect(FRONTEND + '/');
  } catch (e) {
    console.error('[auth]', e);
    const msg = e instanceof GraphError ? `Facebook báo lỗi: ${e.message}` : 'Đăng nhập thất bại';
    res.redirect(FRONTEND + '/?error=' + encodeURIComponent(msg));
  }
});

app.post('/auth/logout', (req, res) => {
  setCookie(res, 'sid', '', 0);
  res.json({ ok: true });
});

// ===== API =====
app.get('/api/me', requireUser, (req, res) => {
  const user = db.prepare('SELECT id, name FROM users WHERE id = ?').get(req.userId);
  if (!user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  res.json({ user, scanner: scannerStatus() });
});

app.get('/api/pages', requireUser, (req, res) => {
  const rows = db.prepare(`
    SELECT p.id, p.name, p.picture, p.status, p.last_error, p.last_scanned_at, p.next_scan_at,
           COUNT(r.id) AS reel_count, COALESCE(SUM(r.views), 0) AS total_views,
           COALESCE(SUM(r.likes), 0) AS total_likes, COALESCE(SUM(r.comments), 0) AS total_comments
    FROM user_pages up
    JOIN pages p ON p.id = up.page_id
    LEFT JOIN reels r ON r.page_id = p.id
    WHERE up.user_id = ?
    GROUP BY p.id
    ORDER BY p.name COLLATE NOCASE`).all(req.userId);
  res.json({ pages: rows });
});

const reelsOfPage = db.prepare(`
  SELECT id, description, permalink, created_time, length, views, likes, comments, updated_at
  FROM reels WHERE page_id = ? ORDER BY created_time DESC`);

app.get('/api/pages/:id/reels', requireUser, requirePageAccess, (req, res) => {
  res.json({ reels: reelsOfPage.all(req.params.id) });
});

app.get('/api/pages/:id/reels.csv', requireUser, requirePageAccess, (req, res) => {
  const esc = (v) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`);
  const lines = [['Link', 'Mô tả', 'Ngày đăng', 'Thời lượng (s)', 'Lượt xem', 'Lượt thích', 'Bình luận'].join(',')];
  for (const r of reelsOfPage.all(req.params.id)) {
    lines.push([r.permalink, r.description, r.created_time && new Date(r.created_time).toISOString(),
      r.length, r.views, r.likes, r.comments].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="reels-${req.params.id}.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM để Excel đọc đúng tiếng Việt
});

// Quét ngay: chỉ đưa lên đầu hàng đợi, vẫn tuân theo giới hạn chung của bộ quét
const queueNow = db.prepare(`
  UPDATE pages SET next_scan_at = 0, status = 'queued'
  WHERE id = ? AND status NOT IN ('scanning', 'token_invalid')
    AND (status != 'throttled' OR next_scan_at <= ?)
    AND (last_scanned_at IS NULL OR last_scanned_at < ?)`);

function enqueue(pageId) {
  const cooldown = Date.now() - config.manualScanCooldownMin * 60_000;
  return queueNow.run(pageId, Date.now(), cooldown).changes > 0;
}

app.post('/api/pages/:id/scan', requireUser, requirePageAccess, (req, res) => {
  const queued = enqueue(req.params.id);
  res.json({
    queued,
    message: queued ? 'Đã đưa vào hàng đợi' : `Page đang quét, đang chờ hạn mức, hoặc vừa quét trong ${config.manualScanCooldownMin} phút qua`,
  });
});

app.post('/api/scan-all', requireUser, (req, res) => {
  const ids = db.prepare('SELECT page_id FROM user_pages WHERE user_id = ?').all(req.userId);
  let queued = 0;
  for (const { page_id } of ids) if (enqueue(page_id)) queued++;
  res.json({ queued, total: ids.length });
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(config.port, () => {
  console.log(`ReelView API chạy ở cổng ${config.port} (frontend: ${config.baseUrl})`);
  startScanner();
});
