const env = process.env;

function required(name) {
  if (!env[name]) throw new Error(`Thiếu biến môi trường ${name} (xem .env.example)`);
  return env[name];
}
const num = (name, def) => (env[name] ? Number(env[name]) : def);
// APP_ENV=development: chế độ dev (tắt thời gian chờ giữa các lần đồng bộ, tiện test)
const isDev = env.APP_ENV === 'development';

export const config = {
  isDev,
  port: num('PORT', 3000),
  // URL của FRONTEND (Vercel). Frontend proxy /api và /auth sang backend nên OAuth callback cũng đi qua frontend.
  baseUrl: (env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, ''),
  databaseUrl: required('DATABASE_URL'),
  // Có thể để trống lúc mới deploy: server vẫn chạy, chỉ đăng nhập Facebook là chưa dùng được
  fbAppId: env.FB_APP_ID || '',
  fbAppSecret: env.FB_APP_SECRET || '',
  sessionSecret: required('SESSION_SECRET'),
  tokenKey: required('TOKEN_ENCRYPTION_KEY'),
  graphVersion: env.GRAPH_VERSION || 'v23.0',
  scopes: env.FB_SCOPES || 'pages_show_list,pages_read_engagement,read_insights,business_management',
  viewMetric: env.REEL_VIEW_METRIC || 'blue_reels_play_count',
  // Lượt xem theo ngày của page (Page Insights). page_video_views = video + reels;
  // page_media_view = mọi nội dung (khớp "Lượt xem" trong Meta Business Suite)
  pageDailyMetric: env.PAGE_DAILY_METRIC || 'page_video_views',
  minCallGapMs: num('MIN_CALL_GAP_MS', 100),
  usageThrottlePct: num('USAGE_THROTTLE_PCT', 75),
  // Người dùng phải tự bấm Đồng bộ; mỗi lần cách nhau ít nhất N phút (chống spam)
  syncCooldownMs: num('SYNC_COOLDOWN_MIN', isDev ? 0 : 30) * 60_000,
  // Sau khi bấm Đồng bộ, trình duyệt được phép lấy dữ liệu trong N phút
  syncWindowMs: num('SYNC_WINDOW_MIN', 60) * 60_000,
};
