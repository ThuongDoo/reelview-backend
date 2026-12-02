const env = process.env;

function required(name) {
  if (!env[name]) throw new Error(`Thiếu biến môi trường ${name} (xem .env.example)`);
  return env[name];
}
const num = (name, def) => (env[name] ? Number(env[name]) : def);

export const config = {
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
  minCallGapMs: num('MIN_CALL_GAP_MS', 300),
  usageThrottlePct: num('USAGE_THROTTLE_PCT', 75),
};
