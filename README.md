# ReelView – Backend

API thống kê lượt xem, thích, bình luận Reels cho các fanpage người dùng tự quản lý, qua Facebook Graph API. Frontend: repo `reelview-frontend`.

## Kiến trúc (chạy hoàn toàn bằng gói miễn phí)

```
Trình duyệt ── reelview-frontend.vercel.app ──(rewrite /api, /auth)──> reelview-api.onrender.com ──> Graph API
   │  (Vercel free)                                                     │  (Render free)
   └─ IndexedDB: dữ liệu reels của người dùng                           └─ Neon Postgres free: user, page, token đã mã hóa
                                                cron-job.org ──ping /healthz mỗi 10 phút──┘
```

- **Server không lưu dữ liệu reels.** Trình duyệt gọi `POST /api/pages/:id/reels` lấy từng lô 25 reels rồi lưu vào IndexedDB của chính trình duyệt đó.
- **Server chỉ lưu** tài khoản, danh sách page và Page Token (mã hóa AES-256-GCM) trên Neon Postgres.
- Trình duyệt chỉ làm việc với domain Vercel. Vercel proxy `/api/*` và `/auth/*` sang Render, nên cookie đăng nhập là first-party và không bị chặn.

## Cách tránh bị giới hạn (limit)

| Vấn đề thường gặp | Cách xử lý |
|---|---|
| Gọi API bằng **User Token**, bị trần khoảng 200 lượt/giờ/user | Lấy **Page Token** riêng cho từng page. Mỗi page có hạn mức riêng |
| Mỗi reel gọi 1 lần | Gộp danh sách reels + view + like + comment trong 1 lượt gọi (25 reels/lượt) |
| Quét dồn một lúc | Mỗi trình duyệt quét tối đa 2 page cùng lúc. Server giãn cách mọi lượt gọi (`MIN_CALL_GAP_MS`) |
| Quét lại toàn bộ | Từ lần 2 chỉ cập nhật reels trong 7 ngày gần nhất |
| Bị chặn mới biết | Đọc header `X-Business-Use-Case-Usage`. Tới 75% thì khóa page đó (`throttled_until`) và trả `429` kèm `retryAt`, trình duyệt tự thử lại đúng giờ |

## Đánh đổi của gói miễn phí

- **Chỉ cập nhật khi người dùng bấm "Đồng bộ dữ liệu"**, mỗi lần cách nhau ít nhất 30 phút. Không có quét nền.
- **Dữ liệu nằm trên trình duyệt.** Đổi máy hoặc xóa dữ liệu duyệt web sẽ mất dữ liệu. Người dùng sao lưu bằng nút "Xuất dữ liệu" / "Nhập dữ liệu".
- **Render free có thể khởi động chậm** (khoảng 30–60 giây) nếu cronjob ping bị lỡ.

## Chạy ở máy local

```bash
npm install
cp .env.example .env     # điền DATABASE_URL (Neon), FB_APP_ID, FB_APP_SECRET, SESSION_SECRET, TOKEN_ENCRYPTION_KEY
npm run dev              # API ở http://localhost:3000
```
Sau đó chạy frontend: `node dev-server.mjs` trong repo frontend, rồi mở http://localhost:5173. Bảng trong DB tự được tạo khi khởi động.

## Deploy

### 1. Database: Neon (miễn phí)
1. Đăng ký tại https://neon.tech, tạo project, chọn region **Singapore**.
2. Copy *Connection string* (dạng `postgresql://...neon.tech/neondb?sslmode=require`).

### 2. Backend: Render (miễn phí)
1. Render Dashboard -> **New -> Blueprint** -> chọn repo này. Render đọc `render.yaml`.
2. Điền: `DATABASE_URL`, `FB_APP_ID`, `FB_APP_SECRET`, `FRONTEND_URL` (URL Vercel). `SESSION_SECRET` và `TOKEN_ENCRYPTION_KEY` được tạo tự động.
3. Kiểm tra: `https://<ten-service>.onrender.com/healthz` trả về `{"ok":true}`.

### 3. Cronjob đánh thức server
Render free ngủ sau 15 phút không có truy cập.
- **Khuyên dùng: cron-job.org** (miễn phí). Tạo job gọi `https://<ten-service>.onrender.com/healthz` mỗi 10 phút.
- **Dự phòng: GitHub Actions** (`.github/workflows/keep-alive.yml`). Vào Settings -> Secrets and variables -> Actions -> **Variables**, thêm `BACKEND_URL`. GitHub có thể chạy trễ, và tự tắt lịch nếu repo không có commit trong 60 ngày.

Một service chạy 24/7 dùng khoảng 744 giờ/tháng, nằm trong hạn mức 750 giờ miễn phí của Render. **Đừng chạy thêm service free nào khác** trong cùng workspace.

## Facebook App

- Tạo app loại *Business* tại https://developers.facebook.com/apps, thêm **Facebook Login for Business**.
- *Valid OAuth Redirect URIs*: `<FRONTEND_URL>/auth/callback` (URL **Vercel**, không phải Render). Khi dev thì thêm `http://localhost:5173/auth/callback`.
- Để người ngoài dùng được: **Business Verification**, sau đó **App Review** cho `pages_show_list`, `pages_read_engagement`, `read_insights`, `business_management`, rồi chuyển app sang **Live**. Trước đó chỉ tài khoản trong *App Roles* đăng nhập được.
- Page trong Business Portfolio được lấy qua `/me/businesses` -> `owned_pages` / `client_pages` (cần quyền `business_management`).

## API

| Method | Path | Mô tả |
|---|---|---|
| GET | `/auth/login`, `/auth/callback` | Đăng nhập Facebook, lưu Page Token |
| POST | `/auth/logout` | Đăng xuất |
| GET | `/api/me` | Thông tin người dùng + trạng thái đồng bộ (`lastSyncAt`, `nextSyncAt`) |
| POST | `/api/sync` | Bắt đầu 1 lần đồng bộ. `429` nếu lần trước chưa quá `SYNC_COOLDOWN_MIN` (30) phút |
| GET | `/api/pages` | Danh sách page của người dùng |
| POST | `/api/pages/:id/daily` | Lượt xem video của page theo ngày, 90 ngày gần nhất (`PAGE_DAILY_METRIC`, mặc định `page_video_views`). Cùng điều kiện phiên đồng bộ như dưới |
| POST | `/api/pages/:id/reels` | Body `{ after? }` -> `{ reels, after, throttledUntil }`. Chỉ gọi được trong `SYNC_WINDOW_MIN` (60) phút sau khi bấm đồng bộ, ngoài ra `403`. Lỗi khác: `429` (kèm `retryAt`), `409` (token hết hiệu lực) |
| GET | `/healthz` | Cho cronjob |

## Lưu ý kỹ thuật

- Lượt xem lấy từ trường `views` của video (cùng lượt gọi danh sách). Metric insights `REEL_VIEW_METRIC` chỉ là dự phòng.
- **Không được đổi `TOKEN_ENCRYPTION_KEY`** sau khi đã chạy. Nếu đổi, mọi người dùng phải đăng nhập lại.
- Token mất hiệu lực khi người dùng đổi mật khẩu, gỡ app hoặc mất quyền admin page. Page sẽ báo "Cần đăng nhập lại".
