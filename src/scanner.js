import { db } from './db.js';
import { config } from './config.js';
import { decrypt } from './crypto.js';
import { graphGet, GraphError } from './graph.js';

const HOUR = 3600_000;
const now = () => Date.now();

const running = new Set();
let appPausedUntil = 0; // chạm giới hạn cấp app -> dừng toàn bộ
// Nếu Graph API không cho mở rộng video_insights ngay trong danh sách reels,
// tự chuyển sang gọi insights riêng cho từng reel.
let canExpandInsights = true;

class SoftThrottle extends Error {
  constructor(minutes) {
    super('Gần chạm hạn mức, tạm dừng');
    this.minutes = minutes;
  }
}

const q = {
  due: db.prepare(`
    SELECT id FROM pages
    WHERE next_scan_at <= ? AND token_enc IS NOT NULL
      AND status NOT IN ('scanning', 'token_invalid')
    ORDER BY next_scan_at LIMIT ?`),
  get: db.prepare('SELECT * FROM pages WHERE id = ?'),
  setStatus: db.prepare('UPDATE pages SET status = ?, last_error = ?, next_scan_at = ? WHERE id = ?'),
  start: db.prepare(`UPDATE pages SET status = 'scanning' WHERE id = ?`),
  done: db.prepare(`
    UPDATE pages SET status = 'ok', last_error = NULL, last_scanned_at = ?, next_scan_at = ?, full_scanned = 1
    WHERE id = ?`),
  prevReel: db.prepare('SELECT views, likes, comments FROM reels WHERE id = ?'),
  upsertReel: db.prepare(`
    INSERT INTO reels (id, page_id, description, permalink, created_time, length, views, likes, comments, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      description = excluded.description, permalink = excluded.permalink, length = excluded.length,
      views = COALESCE(excluded.views, reels.views),
      likes = COALESCE(excluded.likes, reels.likes),
      comments = COALESCE(excluded.comments, reels.comments),
      updated_at = excluded.updated_at`),
  snapshot: db.prepare('INSERT INTO reel_snapshots (reel_id, ts, views, likes, comments) VALUES (?, ?, ?, ?, ?)'),
};

export function scannerStatus() {
  return { running: running.size, appPausedUntil: appPausedUntil > now() ? appPausedUntil : null };
}

export function startScanner() {
  // Server khởi động lại giữa chừng -> đưa các page đang quét về hàng đợi
  db.prepare(`UPDATE pages SET status = 'queued' WHERE status = 'scanning'`).run();
  setInterval(tick, 2000);
  console.log(`[scanner] ${config.concurrency} luồng song song, quét lại mỗi ${config.scanIntervalHours}h`);
}

function tick() {
  if (now() < appPausedUntil) return;
  const slots = config.concurrency - running.size;
  if (slots <= 0) return;
  for (const { id } of q.due.all(now(), slots)) {
    if (running.has(id)) continue;
    running.add(id);
    scanPage(id)
      .catch((e) => console.error(`[scanner] lỗi không mong muốn ở page ${id}:`, e))
      .finally(() => running.delete(id));
  }
}

function checkUsage(usage) {
  if (usage.pct >= config.usageThrottlePct) throw new SoftThrottle(Math.max(usage.regainMinutes, 30));
}

const metricValue = (insights) =>
  insights?.data?.find((m) => m.name === config.viewMetric)?.values?.[0]?.value ?? null;

const absoluteLink = (link) =>
  !link ? null : link.startsWith('http') ? link : `https://www.facebook.com${link}`;

async function fetchReelViews(reelId, token) {
  const { data, usage } = await graphGet(`/${reelId}/video_insights`, { metric: config.viewMetric }, token);
  checkUsage(usage);
  return metricValue(data);
}

function listParams() {
  const fields = [
    'id', 'description', 'created_time', 'permalink_url', 'length',
    'likes.summary(true).limit(0)', 'comments.summary(true).limit(0)',
    canExpandInsights && `video_insights.metric(${config.viewMetric}){name,values}`,
  ].filter(Boolean).join(',');
  return { fields, limit: 25 };
}

async function scanPage(pageId) {
  const page = q.get.get(pageId);
  if (!page) return;
  q.start.run(pageId);

  try {
    const token = decrypt(page.token_enc);
    // Lần đầu: lấy tối đa MAX_REELS_PER_SCAN reels.
    // Các lần sau: chỉ cập nhật reels đăng trong REFRESH_DAYS ngày gần nhất (reels cũ gần như không đổi).
    const cutoff = page.full_scanned ? now() - config.refreshDays * 24 * HOUR : 0;
    let count = 0;
    let next = null; // null = trang đầu tiên

    for (;;) {
      const expand = canExpandInsights;
      let res;
      try {
        res = next
          ? await graphGet(next, {}, token)
          : await graphGet(`/${pageId}/video_reels`, listParams(), token);
      } catch (e) {
        if (expand && !next && e instanceof GraphError && e.code === 100) {
          console.warn('[scanner] Không mở rộng được video_insights, chuyển sang gọi riêng từng reel');
          canExpandInsights = false;
          continue; // thử lại trang đầu không kèm insights
        }
        throw e;
      }
      checkUsage(res.usage);

      let reachedCutoff = false;
      for (const r of res.data.data || []) {
        const created = Date.parse(r.created_time);
        if (created < cutoff) {
          reachedCutoff = true;
          break;
        }
        const views = expand ? metricValue(r.video_insights) : await fetchReelViews(r.id, token);
        const likes = r.likes?.summary?.total_count ?? null;
        const comments = r.comments?.summary?.total_count ?? null;

        const prev = q.prevReel.get(r.id);
        q.upsertReel.run(r.id, pageId, r.description ?? null, absoluteLink(r.permalink_url),
          created, r.length ?? null, views, likes, comments, now());
        if (!prev || prev.views !== views || prev.likes !== likes || prev.comments !== comments) {
          q.snapshot.run(r.id, now(), views, likes, comments);
        }
        if (++count >= config.maxReelsPerScan) break;
      }
      next = reachedCutoff || count >= config.maxReelsPerScan ? null : res.data.paging?.next ?? null;
      if (!next) break;
    }

    // Cộng thêm 0–10% ngẫu nhiên để các page không dồn vào cùng một giờ
    const interval = config.scanIntervalHours * HOUR;
    q.done.run(now(), now() + interval + Math.random() * interval * 0.1, pageId);
  } catch (e) {
    handleError(pageId, e);
  }
}

function handleError(pageId, e) {
  if (e instanceof SoftThrottle) {
    q.setStatus.run('throttled', `Gần chạm hạn mức Meta, tự chạy lại sau ${e.minutes} phút`,
      now() + e.minutes * 60_000, pageId);
    return;
  }
  if (e instanceof GraphError) {
    if (e.isTokenInvalid) {
      q.setStatus.run('token_invalid', 'Token hết hiệu lực, người quản lý page cần đăng nhập lại', now(), pageId);
      return;
    }
    if (e.isRateLimit) {
      const minutes = Math.max(e.usage?.regainMinutes || 0, 60);
      q.setStatus.run('throttled', `Meta giới hạn (mã ${e.code}), tự chạy lại sau ${minutes} phút`,
        now() + minutes * 60_000, pageId);
      if (e.isAppLevelLimit) {
        appPausedUntil = now() + minutes * 60_000;
        console.warn(`[scanner] Chạm giới hạn cấp app, tạm dừng toàn bộ ${minutes} phút`);
      }
      return;
    }
  }
  console.error(`[scanner] page ${pageId}:`, e.message);
  q.setStatus.run('error', String(e.message).slice(0, 500), now() + HOUR, pageId);
}
