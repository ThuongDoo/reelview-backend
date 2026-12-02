import { config } from './config.js';
import { appSecretProof } from './crypto.js';

const BASE = `https://graph.facebook.com/${config.graphVersion}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mã lỗi giới hạn của Meta: 4 app, 17 user, 32 page, 613 chung, 80001-80014 Business Use Case
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

export class GraphError extends Error {
  constructor(err, status, usage) {
    super(err?.message || `HTTP ${status}`);
    this.code = err?.code;
    this.subcode = err?.error_subcode;
    this.status = status;
    this.usage = usage;
  }
  get isRateLimit() {
    return RATE_LIMIT_CODES.has(this.code) || (this.code >= 80000 && this.code <= 80014);
  }
  get isAppLevelLimit() {
    return this.code === 4;
  }
  get isTokenInvalid() {
    return this.code === 190 || this.code === 102;
  }
}

// Giãn cách các lượt gọi trên toàn server (an toàn khi nhiều page chạy song song)
let nextSlot = 0;
async function pace() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + config.minCallGapMs;
  if (slot > now) await sleep(slot - now);
}

function parseJson(s) {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

/**
 * Đọc header hạn mức Meta trả về.
 * pct: mức dùng cao nhất (%), regainMinutes: số phút Meta báo cần chờ (nếu có)
 */
function readUsage(headers) {
  let pct = 0;
  let regainMinutes = 0;
  for (const name of ['x-app-usage', 'x-page-usage']) {
    const u = parseJson(headers.get(name));
    if (u) pct = Math.max(pct, u.call_count || 0, u.total_time || 0, u.total_cputime || 0);
  }
  const buc = parseJson(headers.get('x-business-use-case-usage'));
  if (buc) {
    for (const entries of Object.values(buc)) {
      for (const e of entries) {
        pct = Math.max(pct, e.call_count || 0, e.total_time || 0, e.total_cputime || 0);
        regainMinutes = Math.max(regainMinutes, e.estimated_time_to_regain_access || 0);
      }
    }
  }
  return { pct, regainMinutes };
}

/** GET tới Graph API. `path` có thể là "/me/accounts" hoặc URL đầy đủ (paging.next). */
export async function graphGet(path, params = {}, token) {
  const url = new URL(path.startsWith('http') ? path : BASE + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  if (token) {
    url.searchParams.set('access_token', token);
    url.searchParams.set('appsecret_proof', appSecretProof(token));
  }
  await pace();
  const res = await fetch(url);
  const usage = readUsage(res.headers);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new GraphError(body.error, res.status, usage);
  return { data: body, usage };
}

/** Lấy tất cả trang kết quả của một edge (vd /me/accounts) */
export async function graphGetAll(path, params, token, maxItems = 5000) {
  const out = [];
  let next = path;
  let p = params;
  while (next && out.length < maxItems) {
    const { data } = await graphGet(next, p, token);
    out.push(...(data.data || []));
    next = data.paging?.next;
    p = {}; // paging.next đã chứa sẵn tham số
  }
  return out;
}

// ===== OAuth =====
export function loginDialogUrl(state) {
  const u = new URL(`https://www.facebook.com/${config.graphVersion}/dialog/oauth`);
  u.searchParams.set('client_id', config.fbAppId);
  u.searchParams.set('redirect_uri', `${config.baseUrl}/auth/callback`);
  u.searchParams.set('state', state);
  u.searchParams.set('scope', config.scopes);
  // Hỏi lại cả những quyền / page người dùng đã bỏ qua ở lần đăng nhập trước
  u.searchParams.set('auth_type', 'rerequest');
  return u.toString();
}

export async function exchangeCodeForLongLivedToken(code) {
  const { data: short } = await graphGet('/oauth/access_token', {
    client_id: config.fbAppId,
    client_secret: config.fbAppSecret,
    redirect_uri: `${config.baseUrl}/auth/callback`,
    code,
  });
  // Đổi sang token dài hạn -> Page Token lấy từ nó sẽ không hết hạn
  const { data: long } = await graphGet('/oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: config.fbAppId,
    client_secret: config.fbAppSecret,
    fb_exchange_token: short.access_token,
  });
  return long.access_token;
}
