# ReelView – Backend

API thống kê lượt xem, thích, bình luận Reels cho các fanpage người dùng tự quản lý, qua Facebook Graph API. Frontend: repo `reelview-frontend`.

## Kiến trúc

```
Trình duyệt -> reelview.vercel.app ──(rewrite /api, /auth)──> reelview-api.onrender.com -> Graph API
```
Trình duyệt chỉ làm việc với domain Vercel. Vercel proxy `/api/*` và `/auth/*` sang Render, nên cookie đăng nhập là cookie first-party và không bị chặn như cookie bên thứ ba.

## Cách tránh bị giới hạn (limit)

| Vấn đề thường gặp | Cách backend xử lý |
|---|---|
| Gọi API bằng **User Token**, bị trần khoảng 200 lượt/giờ/user | Lấy **Page Token** riêng cho từng page qua `/me/accounts`. Mỗi page có hạn mức riêng |
| Mỗi reel gọi 1 lần | Gộp danh sách reels + view + like + comment trong 1 lượt gọi (25 reels/lượt) |
| Quét dồn một lúc | Hàng đợi chạy nền, rải đều các page trong ngày, mặc định 3 page song song |
| Quét lại toàn bộ | Từ lần 2 chỉ cập nhật reels trong 7 ngày gần nhất |
| Nhiều người cùng quản lý 1 page thì quét trùng | Mỗi page chỉ quét một lần, ai quản lý cũng xem chung kết quả |
| Bị chặn mới biết | Đọc header `X-Business-Use-Case-Usage`. Tới 75% thì tự nghỉ và tự chạy lại sau |

## Chạy ở máy local

```bash
npm install
cp .env.example .env     # điền FB_APP_ID, FB_APP_SECRET, SESSION_SECRET, TOKEN_ENCRYPTION_KEY
npm run dev              # API ở http://localhost:3000
```
Sau đó chạy frontend: `node dev-server.mjs` trong repo frontend, rồi mở http://localhost:5173.

## Deploy lên Render

1. Render Dashboard -> **New -> Blueprint** -> chọn repo này. Render đọc `render.yaml` và tạo:
   - Web service `reelview-api` (gói **Starter**), có ổ đĩa 1GB tại `/var/data` để lưu SQLite.
   - `SESSION_SECRET` và `TOKEN_ENCRYPTION_KEY` được tạo ngẫu nhiên.
2. Điền các biến Render hỏi: `FB_APP_ID`, `FB_APP_SECRET`, `FRONTEND_URL` (URL Vercel, vd `https://reelview.vercel.app`).
3. Kiểm tra: `https://<ten-service>.onrender.com/healthz` trả về `{"ok":true}`.

**Không dùng gói free:** gói free tự ngủ khi không có ai truy cập, nên bộ quét nền dừng theo. Gói free cũng không có ổ đĩa lưu trữ, nên mất toàn bộ dữ liệu mỗi lần deploy hoặc restart.

## Facebook App

- Tạo app loại *Business* tại https://developers.facebook.com/apps, thêm **Facebook Login for Business**.
- *Valid OAuth Redirect URIs*: `<FRONTEND_URL>/auth/callback` (URL **Vercel**, không phải Render). Khi dev thì thêm `http://localhost:5173/auth/callback`.
- Để người ngoài dùng được: **Business Verification**, sau đó **App Review** cho `pages_show_list`, `pages_read_engagement`, `read_insights`, rồi chuyển app sang **Live**. Trước đó chỉ tài khoản trong *App Roles* đăng nhập được.
- Page nằm trong Business Manager không hiện ra: thêm `business_management` vào `FB_SCOPES`. Quyền này cũng cần App Review.

## Lưu ý kỹ thuật

- Lượt xem lấy từ metric `blue_reels_play_count`. Nếu cột lượt xem trống, kiểm tra tài liệu *Video Insights* rồi sửa `REEL_VIEW_METRIC`.
- Nếu Graph API không cho lấy insights kèm danh sách, hệ thống tự chuyển sang gọi riêng từng reel.
- Page Token được mã hóa AES-256-GCM trong DB. **Không được đổi `TOKEN_ENCRYPTION_KEY`** sau khi đã chạy.
- Token mất hiệu lực khi người dùng đổi mật khẩu, gỡ app hoặc mất quyền admin page. Page sẽ báo "Cần đăng nhập lại".
- Dữ liệu nằm trong SQLite (trên Render: `/var/data/reelview.db`). Bảng `reel_snapshots` lưu lịch sử số liệu để vẽ biểu đồ tăng trưởng.

## Cấu trúc

```
src/server.js   Express: đăng nhập FB, API, xuất CSV, /healthz
src/scanner.js  Hàng đợi quét nền, xử lý giới hạn
src/graph.js    Gọi Graph API, đọc header hạn mức, giãn cách lượt gọi
src/db.js       SQLite (users, pages, reels, reel_snapshots)
src/crypto.js   Mã hóa token, ký cookie
render.yaml     Cấu hình deploy Render
```
