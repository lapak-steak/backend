# Lapak Steak — Backend API (A26-CS033)

Backend REST API untuk proyek capstone **Asah 2026 — Tim A26-CS033**, mitra UMKM **Lapak Steak** (Kota Mataram, NTB).

Status saat ini: **Seluruh 31 path OpenAPI + Migrasi `001`–`005` + Hardening Keamanan & Real PostgreSQL 17 CI aktif di `main`** (`npm run lint` 0/0, `108` unit tests + `9` real PostgreSQL 17 integration tests lulus di CI, *Docker-ready*, `0` kerentanan *high/critical*, serta **0 Security ERROR & 0 Security WARN** pada Supabase Security Advisor).

## Arsitektur 4 Layanan

~~~text
React/Vite (FE) ──► Express 5 API (Backend — 1 Pintu & WRITE DB)
                         ├──► Supabase PostgreSQL (13 tabel ERD v1.3 + 3 view WITA + RLS)
                         ├──► Supabase Storage (bucket publik `menu-images`, maks. 512 KB)
                         ├──► FastAPI AI (`/internal/v1/...`, X-Internal-Api-Key + circuit breaker)
                         └──► Streamlit DS (opsional lokal/offline; `STREAMLIT_DASHBOARD_URL` kosong di produksi)
~~~

- Seluruh akses klien FE masuk lewat Express (`/api/v1/...`); FastAPI tidak pernah dipanggil langsung oleh browser.
- Seluruh operasi `WRITE` database berada satu pintu di Express melalui migrasi resmi `src/database/migrations/`.

## Prasyarat

- **Node.js 24 LTS** (`24.22.3`, lihat `.nvmrc`, syarat `"engines": ">=24 <25"`)
- **npm** (bawaan Node 24)
- **PostgreSQL 15+** (Supabase Free Tier atau PostgreSQL lokal sebagai *offline fallback*)

## Cara Menjalankan Lokal

~~~powershell
Copy-Item .env.example .env
# Lengkapi minimal di .env:
# - DATABASE_URL (Supabase pooler port 6543) & DIRECT_URL (direct/session port 5432)
# - JWT_ACCESS_SECRET & JWT_REFRESH_SECRET (min. 32 karakter, acak kuat)
# - SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, & SUPABASE_MENU_IMAGES_BUCKET=menu-images
# - SEED_OWNER_PASSWORD & SEED_STAFF_PASSWORD (min. 8 karakter, hanya saat menjalankan seed)
npm install
npm run migrate:up
npm run seed
npm run lint
npm test
npm run dev
~~~

- Server default berjalan di `http://localhost:3000` (bind `0.0.0.0`).
- Dokumentasi interaktif **Scalar API Reference** tersedia di **`http://localhost:3000/api/v1/docs`** (`GET /api/v1/openapi.yaml` untuk file YAML mentah) ketika `ENABLE_API_DOCS=true` (aktif otomatis di `development`/`test`, nonaktif secara default di `production`).

## Menjalankan dengan Docker

Image produksi berbasis `node:24-alpine` (*non-root* `USER node`, `npm ci --omit=dev`, dan `HEALTHCHECK` pada `GET /health`):

~~~bash
docker build -t lapak-steak-backend .
docker run --rm --env-file .env -p 3000:3000 lapak-steak-backend
~~~

## Daftar Script

| Script | Fungsi |
|---|---|
| `npm run dev` | Menjalankan server dengan *auto-reload* (`node --watch src/server.js`) |
| `npm start` | Menjalankan server mode standar (`node src/server.js`) |
| `npm run migrate:up` | Menjalankan migrasi skema PostgreSQL ke versi terbaru via `DIRECT_URL` (`5432`) |
| `npm run migrate:down` | Mengembalikan (*rollback*) 1 langkah migrasi terakhir |
| `npm run seed` | Mengisi data awal secara idempoten (`SEED_MODE=demo` [default] atau `SEED_MODE=production` tanpa akun `budi` & batch contoh; wajib `SEED_OWNER_PASSWORD`) |
| `npm run user:reset-password` | *Runbook* CLI admin untuk mereset kata sandi akun (`bcrypt` + set `password_changed_at` + cabut seluruh sesi aktif) |
| `npm run lint` | Audit ESLint (wajib `0 error`, `0 warning`) |
| `npm test` | Menjalankan seluruh suite tes unit CI-safe (`node --test "test/*.test.js"` + `supertest`) |
| `npm run test:integration` | Menjalankan suite tes integrasi pada PostgreSQL lokal terisolasi (wajib `ALLOW_DESTRUCTIVE_TEST_DB=true` + `localhost`) |
| `npm run test:watch` | Menjalankan pengujian otomatis dalam mode *watch* |

## Akun Awal & Akses Demo

| Peran | Username | Pengaturan Kata Sandi | Hak Akses |
|---|---|---|---|
| `owner` (Pemilik Usaha) | `yulia` | Ditetapkan lewat env `SEED_OWNER_PASSWORD` saat seed | Akses penuh seluruh modul (stok, dasbor, kasir, menu/resep, keuangan, AI/XAI, OCR, pengguna) |
| `staff` (Karyawan) | `budi` | Ditetapkan lewat env `SEED_STAFF_PASSWORD` saat seed | Seluruh operasional harian (Kasir, Menu/Resep, Bahan, Stok FIFO, Prediksi/XAI, OCR, Keuangan *append-only*, Panduan); manajemen akun `/api/v1/users` tetap `403 Forbidden` (`LOGIN-02`) |

> Demi keamanan, repositori publik ini tidak mencantumkan kata sandi, API key, atau kredensial rahasia. Untuk keperluan evaluasi/demo Capstone, kredensial akun demo disediakan melalui kanal terbatas kepada asesor. Tidak ada registrasi publik: akun `owner` dibuat via seed dan akun `staff` dikelola oleh `owner`.

### Runbook Pemulihan Kata Sandi (CLI Admin)

- **Staf lupa kata sandi:** Diatur ulang langsung oleh `owner` melalui halaman **Pengguna** (`PATCH /api/v1/users/{id}`); backend otomatis mencabut seluruh refresh token aktif staf tersebut.
- **Pemilik (`owner`) lupa kata sandi (darurat pada deployment gratis):** Admin/pengembang menjalankan skrip resmi berikut dari lingkungan yang memiliki akses `DATABASE_URL` (skrip meminta input sandi tersembunyi, menolak flag `--password` plaintext, menyimpan hash `bcrypt` cost 10, dan mencabut seluruh sesi aktif dalam 1 transaksi atomik):

~~~bash
npm run user:reset-password -- --username=yulia
~~~

Setelah login menggunakan sandi sementara, pemilik segera mengganti kata sandi pribadinya lewat halaman **Pengguna**. Kolom `users.email` (`UNIQUE`) sudah disiapkan di ERD v1.3 untuk integrasi pemulihan lanjutan bila disetujui pada iterasi mendatang.

### Prosedur Rotasi Kata Sandi Akun Demo Sebelum Publikasi & Handover

Jika kata sandi akun demo pernah dipakai selama pengujian atau tercatat di riwayat pengembangan sebelum repositori dibuka menjadi publik, **menghapus baris dokumentasi atau menulis ulang commit saja tidak cukup** — kredensial akun aktif di database wajib dirotasi terlebih dahulu:

1. **Rotasi akun `owner` (`yulia`):** Jalankan `npm run user:reset-password -- --username=yulia` di lingkungan produksi/database target lalu masukkan kata sandi baru yang kuat secara tersembunyi. Skrip menyimpan hash `bcrypt` baru, mengisi `users.password_changed_at = NOW()` (mencabut Access JWT lama seketika dengan `401 TOKEN_REVOKED`), dan mencabut seluruh refresh token aktif dalam satu transaksi atomik.
2. **Rotasi atau nonaktifkan akun `staff` demo (`budi`):** Ubah kata sandi lewat halaman **Pengguna** (`PATCH /api/v1/users/{id}`) untuk keperluan demo terbatas, atau nonaktifkan (`is_active: false`) sebelum serah terima operasional UMKM (`SEED_MODE=production`).
3. **Verifikasi pasca-rotasi:** Pastikan login memakai kata sandi lama ditolak (`401 INVALID_CREDENTIALS`), token lama ditolak (`401 TOKEN_REVOKED`), dan login dengan kata sandi baru berhasil (`201 Created`).
4. **Kredensial layanan internal:** Gunakan nilai `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `INTERNAL_API_KEY`, dan `DS_TOKEN_SECRET` produksi acak 256-bit baru yang terpisah dari lingkungan lokal.

## Ringkasan 31 Path OpenAPI & Dokumen Kontrak

| Domain | Path API |
|---|---|
| **Infrastruktur & Docs** | `GET /health`, `GET /ready` *(+ `GET /api/v1/docs` Scalar UI & `GET /api/v1/openapi.yaml` saat `ENABLE_API_DOCS=true`)* |
| **Autentikasi & Pengguna** | `POST/PUT/DELETE /api/v1/authentications`, `GET /api/v1/users/me`, `GET/POST /api/v1/users`, `PATCH /api/v1/users/{id}` |
| **Master Bahan Baku** | `GET/POST /api/v1/ingredients`, `GET/PUT/DELETE /api/v1/ingredients/{id}` |
| **Stok FIFO & Mutasi** | `GET /api/v1/stocks/batches`, `GET/POST /api/v1/stocks/mutations`, `GET /api/v1/stocks/mutations/{id}` |
| **Dasbor WITA & DS** | `GET /api/v1/dashboard/summary`, `GET /api/v1/dashboard/analytics`, `GET /api/v1/dashboard/ds-token` |
| **AI, XAI, OCR, & Jobs** | `POST /api/v1/ai/predict`, `GET /api/v1/ai/predict/latest`, `POST /api/v1/ai/xai-recap`, `POST /api/v1/ai/xai/finance`, `GET /api/v1/ai/history`, `POST /api/v1/ai/ocr`, `POST /api/v1/ai/ocr/{receipt_id}/confirm`, `GET /api/v1/jobs/{job_id}` |
| **Menu, BOM, & Foto** | `GET/POST /api/v1/menus`, `POST /api/v1/menus/upload-image`, `PUT/DELETE /api/v1/menus/{id}`, `PATCH /api/v1/menus/{id}/availability`, `PUT /api/v1/menus/{id}/recipes` |
| **Kasir & Keuangan** | `GET/POST /api/v1/cashier/transactions`, `GET/POST /api/v1/finances`, `GET /api/v1/finances/summary`, `GET /api/v1/finances/{id}` |

Dokumen kontrak publik di repositori:
- `docs/erd.md` & `docs/erd.drawio` — Spesifikasi & diagram ERD v1.3 + evolusi Migrasi `001`–`005` (13 tabel, 3 views WITA, role `app_backend`, & fungsi `fn_ai_daily_*`).
- `docs/openapi.yaml` — Kontrak REST API publik OpenAPI 3.0.3 (31 path).
- `docs/internal-ai-contract.md` — Kontrak privat `Express <-> FastAPI` (`/internal/v1/...`).

## Konfigurasi Environment & Storage

Lihat `.env.example` untuk seluruh daftar variabel konfigurasi (`PORT`, `BIND_HOST`, `TRUST_PROXY`, `ENABLE_API_DOCS`, `SERVER_KEEP_ALIVE_TIMEOUT_MS`, `SHUTDOWN_TIMEOUT_MS`, `CORS_ORIGINS`, `DATABASE_URL`, `DIRECT_URL`, `DB_SSL_REJECT_UNAUTHORIZED`, `DB_SSL_CA_CERT`, `JWT_*`, `INTERNAL_API_KEY`, `AI_*`, `STREAMLIT_DASHBOARD_URL`, `DS_TOKEN_*`, `SUPABASE_*`, `SEED_MODE`, `SEED_*_PASSWORD`). **Jangan pernah melakukan commit terhadap file `.env`.**

Untuk fitur unggah foto menu (`POST /api/v1/menus/upload-image`):
- Buat bucket **public** bernama `menu-images` di Supabase Storage dengan batas `512 KB` dan MIME `image/jpeg, image/png, image/webp` (tanpa policy `INSERT`/`UPDATE`/`DELETE` untuk `anon`/`authenticated`).
- Server Express mengunggah berkas memakai `SUPABASE_SERVICE_ROLE_KEY` dan mengembalikan URL publik permanen (`<= 255` karakter).

## Aturan Kolaborasi Git

- **Dilarang push langsung ke `main`.** Seluruh perubahan kode maupun migrasi database (`src/database/migrations/`) wajib melalui branch baru (`feat/...`, `fix/...`, `chore/...`) → **Pull Request** → lulus GitHub Actions **Backend CI (`lint-and-test`)** → review PIC Backend sebelum merge.
- Perubahan skema database (tabel/view/role) wajib menjaga **RLS aktif**, `security_invoker = true` pada view, dan **0 Security Advisor ERROR** di Supabase.

## Standar Teknis, Deviasi Scope, & Non-Goals

- **Zona waktu bisnis:** `Asia/Makassar` (WITA, UTC+8); seluruh kolom waktu bertipe `TIMESTAMPTZ`.
- **Presisi angka:** kuantitas `NUMERIC(10,3)` (*milli-units*), uang `NUMERIC(12,2)` (*BigInt cents*), dilarang `FLOAT`.
- **Keamanan & ketahanan:** SQL terparameterisasi, validasi Joi (`body`/`query`/`params`), envelope JSend, `Idempotency-Key` (UUID) pada endpoint mutasi/unggah, dual-token JWT + *refresh rotation* `SHA-256` anti-*reuse*, *circuit breaker* + *statistical fallback* AI, serta validasi *binary magic bytes* pada unggahan gambar.
- **Deviasi resmi — OCR Foto-Only (Issue [#8](https://github.com/lapak-steak/backend/issues/8)):** OCR struk hanya menerima **foto** (`image/jpeg`, `image/png`, `image/webp`, maks. 5 MB); **PDF tidak didukung** (*out of scope* MVP).
- **Deviasi resmi — Rekap XAI 1 Arah:** Asisten AI berbentuk **Rekap XAI (*Explainable AI*) 1 arah** berbasis data nyata dengan *grounding guardrails* (bukan chatbot 2 arah).
- **Non-Goals (Out of Scope):** integrasi otomatis Kasir Pintar/GoFood/ShopeeFood, penggajian karyawan, POS pembayaran pelanggan (tunai/QRIS/kembalian), pemesanan otomatis ke pemasok, dan unggah struk PDF.