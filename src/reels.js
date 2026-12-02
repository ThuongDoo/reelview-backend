import { config } from './config.js';
import { query } from './db.js';
import { decrypt } from './crypto.js';
import { graphGet, GraphError } from './graph.js';

const MINUTE = 60_000;
const now = () => Date.now();

let appPausedUntil = 0; // chạm giới hạn cấp app -> từ chối mọi page tới khi hết hạn

/** Lỗi trả thẳng về client: status HTTP + body JSON */
export class ApiError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

const throttledError = (retryAt, reason) =>
  new ApiError(429, { error: reason || 'Đang chờ hạn mức của Meta', code: 'throttled', retryAt });

async function setThrottle(pageId, minutes) {
  const until = now() + minutes * MINUTE;
  await query('UPDATE pages SET throttled_until = $1 WHERE id = $2', [until, pageId]);
  return until;
}

const metricValue = (insights) =>
  insights?.data?.find((m) => m.name === config.viewMetric)?.values?.[0]?.value ?? null;

const absoluteLink = (link) =>
  !link ? null : link.startsWith('http') ? link : `https://www.facebook.com${link}`;

// `views` là lượt xem công khai của video, lấy luôn trong lượt gọi danh sách (không tốn thêm lượt gọi).
// Các metric insights của Reels (vd blue_reels_play_count) thường trả rỗng nên chỉ dùng làm dự phòng.
const LIST_FIELDS = [
  'id', 'description', 'created_time', 'permalink_url', 'length', 'views',
  'likes.summary(true).limit(0)', 'comments.summary(true).limit(0)',
].join(',');

const listParams = (after) => ({ fields: LIST_FIELDS, limit: 25, ...(after ? { after } : {}) });

/**
 * Lấy MỘT trang (tối đa 25) reels của page. Trình duyệt gọi lặp lại với `after` để lấy tiếp.
 * Chia nhỏ như vậy để mỗi request ngắn, và client dừng được ngay khi gặp giới hạn.
 *
 * @returns {{ reels: object[], after: string|null, throttledUntil: number|null }}
 *   after = null: đã hết (hoặc đã chạm mốc `sinceMs`).
 *   throttledUntil: dữ liệu vẫn hợp lệ nhưng client nên tạm dừng page này tới thời điểm đó.
 */
function assertPageUsable(page) {
  if (now() < appPausedUntil) throw throttledError(appPausedUntil, 'Ứng dụng đang chạm giới hạn của Meta');
  if (page.status === 'token_invalid') {
    throw new ApiError(409, { error: 'Token hết hiệu lực, cần đăng nhập lại', code: 'token_invalid' });
  }
  if (Number(page.throttled_until) > now()) throw throttledError(Number(page.throttled_until));
}

/**
 * Lượt xem video của page theo từng ngày (Page Insights, metric PAGE_DAILY_METRIC), tối đa 90 ngày gần nhất.
 * Facebook có sẵn lịch sử nên không cần chờ tích lũy. 1 lượt gọi / page.
 * @returns {{ metric: string, days: { date: string, views: number }[], throttledUntil: number|null }}
 *   date = 'YYYY-MM-DD' (ngày theo giờ Facebook, Pacific).
 */
export async function fetchPageDailyViews(page, { days = 90 } = {}) {
  assertPageUsable(page);
  try {
    const token = decrypt(page.token_enc);
    const until = Math.floor(now() / 1000);
    const since = until - Math.min(days, 90) * 86400; // Facebook giới hạn 93 ngày mỗi lượt gọi
    const res = await graphGet(`/${page.id}/insights`,
      { metric: config.pageDailyMetric, period: 'day', since, until }, token);
    let throttledUntil = null;
    if (res.usage.pct >= config.usageThrottlePct) {
      throttledUntil = await setThrottle(page.id, Math.max(res.usage.regainMinutes, 30));
    }
    const values = res.data.data?.find((m) => m.name === config.pageDailyMetric)?.values ?? [];
    return {
      metric: config.pageDailyMetric,
      // end_time là thời điểm KẾT THÚC ngày -> lùi 1 ngày để ra ngày của số liệu
      days: values.map((v) => ({
        date: new Date(Date.parse(v.end_time) - 86400_000).toISOString().slice(0, 10),
        views: typeof v.value === 'number' ? v.value : 0,
      })),
      throttledUntil,
    };
  } catch (e) {
    throw await toApiError(page.id, e);
  }
}

export async function fetchReelsChunk(page, { after = null, sinceMs = 0 } = {}) {
  assertPageUsable(page);

  try {
    const token = decrypt(page.token_enc);
    const res = await graphGet(`/${page.id}/video_reels`, listParams(after), token);

    let throttledUntil = null;
    const softThrottle = async (usage) => {
      if (throttledUntil || usage.pct < config.usageThrottlePct) return;
      throttledUntil = await setThrottle(page.id, Math.max(usage.regainMinutes, 30));
    };
    await softThrottle(res.usage);

    const reels = [];
    let reachedCutoff = false;
    for (const r of res.data.data || []) {
      const created = Date.parse(r.created_time);
      if (created < sinceMs) {
        reachedCutoff = true;
        break;
      }
      let views = r.views ?? null;
      if (r.views === undefined && !throttledUntil) {
        const ins = await graphGet(`/${r.id}/video_insights`, { metric: config.viewMetric }, token);
        views = metricValue(ins.data);
        await softThrottle(ins.usage);
      }
      reels.push({
        id: r.id,
        description: r.description ?? null,
        permalink: absoluteLink(r.permalink_url),
        created_time: created,
        length: r.length ?? null,
        views,
        likes: r.likes?.summary?.total_count ?? null,
        comments: r.comments?.summary?.total_count ?? null,
      });
    }

    const next = res.data.paging?.next;
    // Chỉ trả con trỏ `after`, KHÔNG trả paging.next vì URL đó chứa access token
    const nextAfter = reachedCutoff || !next ? null : new URL(next).searchParams.get('after');
    return { reels, after: nextAfter, throttledUntil };
  } catch (e) {
    throw await toApiError(page.id, e);
  }
}

async function toApiError(pageId, e) {
  if (e instanceof ApiError) return e;
  if (e instanceof GraphError) {
    if (e.isTokenInvalid) {
      await query(`UPDATE pages SET status = 'token_invalid', last_error = $1 WHERE id = $2`, [e.message, pageId]);
      return new ApiError(409, { error: 'Token hết hiệu lực, cần đăng nhập lại', code: 'token_invalid' });
    }
    if (e.isRateLimit) {
      const minutes = Math.max(e.usage?.regainMinutes || 0, 60);
      const until = await setThrottle(pageId, minutes);
      if (e.isAppLevelLimit) {
        appPausedUntil = until;
        console.warn(`[reels] Chạm giới hạn cấp app, tạm dừng ${minutes} phút`);
      }
      return throttledError(until, `Meta giới hạn (mã ${e.code}), thử lại sau ${minutes} phút`);
    }
    return new ApiError(502, { error: `Facebook báo lỗi: ${e.message}`, code: 'graph_error' });
  }
  console.error(`[reels] page ${pageId}:`, e);
  return new ApiError(500, { error: 'Lỗi máy chủ', code: 'internal' });
}

export const serverStatus = () => ({ appPausedUntil: appPausedUntil > now() ? appPausedUntil : null });
