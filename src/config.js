const env = process.env;

function required(name) {
  if (!env[name]) throw new Error(`Thiếu biến môi trường ${name} (xem .env.example)`);
  return env[name];
}
const num = (name, def) => (env[name] ? Number(env[name]) : def);

const port = num('PORT', 3000);

export const config = {
  port,
  // URL của FRONTEND (Vercel). Frontend proxy /api và /auth sang backend nên OAuth callback cũng đi qua frontend.
  baseUrl: (env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, ''),
  fbAppId: required('FB_APP_ID'),
  fbAppSecret: required('FB_APP_SECRET'),
  sessionSecret: required('SESSION_SECRET'),
  tokenKey: required('TOKEN_ENCRYPTION_KEY'),
  graphVersion: env.GRAPH_VERSION || 'v23.0',
  scopes: env.FB_SCOPES || 'pages_show_list,pages_read_engagement,read_insights',
  dbPath: env.DB_PATH || './data/reelview.db',
  viewMetric: env.REEL_VIEW_METRIC || 'blue_reels_play_count',
  scanIntervalHours: num('SCAN_INTERVAL_HOURS', 24),
  concurrency: num('SCAN_CONCURRENCY', 3),
  minCallGapMs: num('MIN_CALL_GAP_MS', 300),
  refreshDays: num('REFRESH_DAYS', 7),
  maxReelsPerScan: num('MAX_REELS_PER_SCAN', 100),
  usageThrottlePct: num('USAGE_THROTTLE_PCT', 75),
  manualScanCooldownMin: num('MANUAL_SCAN_COOLDOWN_MIN', 10),
};
