import pg from 'pg';
import { config } from './config.js';

// Server chỉ lưu tài khoản, danh sách page và Page Token (đã mã hóa).
// Dữ liệu reels nằm trong trình duyệt của người dùng.
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(config.databaseUrl);

let pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: isLocal ? false : { rejectUnauthorized: false }, // Neon/Supabase bắt buộc SSL
  max: 5,
});

/** Dùng cho test: thay pool bằng DB giả lập */
export function setPool(p) {
  pool = p;
}

export const query = (text, params) => pool.query(text, params);

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function migrate() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT,
      created_at BIGINT NOT NULL,
      last_login_at BIGINT NOT NULL
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_sync_at BIGINT NOT NULL DEFAULT 0;
    -- status: ok | token_invalid
    CREATE TABLE IF NOT EXISTS pages (
      id TEXT PRIMARY KEY,
      name TEXT,
      picture TEXT,
      token_enc TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      last_error TEXT,
      throttled_until BIGINT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_pages (
      user_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      PRIMARY KEY (user_id, page_id)
    );
  `);
}
