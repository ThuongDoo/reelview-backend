import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(path.resolve(config.dbPath)), { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT,
  created_at INTEGER,
  last_login_at INTEGER
);

-- Mỗi page chỉ lưu 1 lần dù nhiều user cùng quản lý -> không quét trùng
-- status: queued | scanning | ok | throttled | error | token_invalid
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  name TEXT,
  picture TEXT,
  token_enc TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  last_error TEXT,
  last_scanned_at INTEGER,
  next_scan_at INTEGER NOT NULL DEFAULT 0,
  full_scanned INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pages_next ON pages(next_scan_at);

CREATE TABLE IF NOT EXISTS user_pages (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  PRIMARY KEY (user_id, page_id)
);

CREATE TABLE IF NOT EXISTS reels (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  description TEXT,
  permalink TEXT,
  created_time INTEGER,
  length REAL,
  views INTEGER,
  likes INTEGER,
  comments INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_reels_page ON reels(page_id, created_time DESC);

-- Lịch sử số liệu để xem tăng trưởng theo thời gian
CREATE TABLE IF NOT EXISTS reel_snapshots (
  reel_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  views INTEGER,
  likes INTEGER,
  comments INTEGER
);
CREATE INDEX IF NOT EXISTS idx_snap_reel ON reel_snapshots(reel_id, ts);
`);
