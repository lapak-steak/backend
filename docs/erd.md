# Spesifikasi ERD v1.3 — Lapak Steak (Tim A26-CS033)

> **Status:** Baseline v1.3 + Hardening Migrasi `001`–`005` (13 tabel ERD v1.3 + `users.password_changed_at` + 3 semantic views WITA `security_invoker = true` + 4 indeks performa + role *least-privilege* `app_backend` + 3 fungsi agregat `SECURITY DEFINER` `fn_ai_daily_*` untuk `lapak_ai_readonly`).
> **Visual Diagram:** [erd.drawio](./erd.drawio) (buka di https://app.diagrams.net atau ekstensi Draw.io VS Code).
> **Acuan Teknis:** Project Plan Tim A26-CS033 (Lapak Steak).

---

## 1. Standar Global & Tata Kelola Skema

| Aspek | Standar Wajib |
|---|---|
| **DBMS** | PostgreSQL 15+ — **Supabase Free Tier** (PostgreSQL lokal `5432` sebagai *offline fallback*) |
| **Konvensi Penamaan** | Bahasa Inggris `snake_case` untuk seluruh tabel, kolom, index, dan key JSON API |
| **Primary Key** | `UUID DEFAULT gen_random_uuid()` (kecuali *composite PK* `idempotency_keys`) |
| **Presisi Kuantitas** | `NUMERIC(10, 3)` (dilarang keras `FLOAT` / `REAL` / `DOUBLE PRECISION`; `1 kg = 1000 g`) |
| **Presisi Uang / Harga** | `NUMERIC(12, 2)` (Rupiah; dilarang keras `FLOAT`) |
| **Zona Waktu Bisnis** | `TIMESTAMPTZ` untuk seluruh kolom waktu; batas hari dihitung pada **`Asia/Makassar` (WITA, UTC+8)** via `(col AT TIME ZONE 'Asia/Makassar')::date` |
| **Soft Delete** | `is_active BOOLEAN NOT NULL DEFAULT true` pada tabel master (`users`, `ingredients`, `menus`) |
| **Audit Trail** | Kolom `created_by`, `updated_by`, `uploaded_by` adalah Foreign Key ke `users(id)` (`ON DELETE RESTRICT`) |
| **Tata Kelola Skema (Anti *Schema Drift*)** | **Satu pintu lewat migrasi `backend/src/database/migrations/`** (`node-pg-migrate up/down`, koneksi direct `5432`). Seluruh perubahan/penambahan kolom dari FE/DS/Gen AI diusulkan lewat dokumen ERD/PR lalu dieksekusi via migrasi — **jangan mengubah struktur tabel manual langsung di Table Editor dashboard Supabase**. |
| **Keamanan Tabel (RLS)** | Seluruh 13 tabel aplikasi + `pgmigrations` mengaktifkan `ENABLE ROW LEVEL SECURITY` (*deny-by-default* tanpa policy publik untuk role `anon`/`authenticated`); akses Express melalui `pg.Pool` berjalan normal. |

> **Catatan Implementasi Enum:** Spesifikasi menggunakan `VARCHAR(...) + CHECK (...)` (bukan `CREATE TYPE ... AS ENUM`) agar rollback migrasi `down` di `node-pg-migrate` bersih dan penambahan nilai pasca-MVP lebih aman.

---

## 2. Ringkasan 13 Tabel

### A. 7 Tabel Wajib MVP (Syarat Kelulusan)
| # | Tabel | Modul / Fase | Fungsi Utama |
|---|---|---|---|
| 1 | `users` | Auth & RBAC (Fase F) | Akun pengguna (`owner` & `staff`); tanpa registrasi publik |
| 2 | `authentications` | Auth & RBAC (Fase F) | Penyimpanan `SHA-256` refresh token, *rotation*, dan deteksi *token reuse* (`family_id`) |
| 3 | `idempotency_keys` | Keamanan Mutasi (Fase F/G/I) | Pencegah *double-submit* pada seluruh endpoint `POST` mutasi (retensi 24 jam) |
| 4 | `ingredients` | Stok & FIFO (Fase G) | Master bahan baku (`ayam`, `kentang`, `buncis`, `wortel`, `tomat`, dll.), satuan dasar, usia simpan, & info tampilan UI |
| 5 | `stock_batches` | Stok & FIFO (Fase G) | Batch penerimaan stok per tanggal kedatangan & tanggal kedaluwarsa (`expired_at`) untuk antrean FIFO |
| 6 | `stock_mutations` | Stok & FIFO (Fase G) | Buku besar mutasi stok (`in`, `used`, `wasted`) per batch beserta sumber & audit |
| 7 | `ai_recommendations_history` | Layanan AI (Fase H) | Riwayat prediksi ML, Rekap XAI 1 arah (*Explainable AI* + guardrails), status job asinkron (`job_id`), dan *smart cache* |

### B. 6 Tabel Opsional (Fase I — Bukan Syarat Kelulusan MVP)
| # | Tabel | Modul / Fase | Fungsi Utama |
|---|---|---|---|
| 8 | `menus` | Display Kasir (Fase I) | Master menu jual Lapak Steak (nama, kategori, harga, foto) |
| 9 | `menu_recipes` | Display Kasir (Fase I) | Takaran resep per porsi (*Bill of Materials* / BOM) penghubung `menus` ↔ `ingredients` |
| 10 | `cashier_transactions` | Display Kasir (Fase I) | Header konfirmasi pesanan kasir (pemicu pemotongan FIFO + pemasukan keuangan atomik) |
| 11 | `cashier_transaction_items` | Display Kasir (Fase I) | Rincian item menu, jumlah porsi, snapshot harga, dan opsi saus/karbo per pesanan |
| 12 | `financial_records` | Keuangan (Fase I) | Pencatatan pemasukan (`income`) & pengeluaran (`expense`) dari manual, kasir, atau OCR |
| 13 | `receipt_uploads` | OCR Foto Struk (Fase I) | Metadata unggahan **foto** struk (`image/jpeg|png|webp`, maks 5 MB; **PDF out of scope**) + anti-duplikasi `receipt_hash` |

> **Catatan Aktivitas Terbaru:** Tidak dibutuhkan tabel terpisah `activity_logs` pada MVP — linimasa aktivitas diturunkan langsung dari kolom `created_by` & `created_at` pada `stock_mutations`, `cashier_transactions`, dan `financial_records`.

---

## 3. Spesifikasi Detail Tabel (SQL PostgreSQL)

### 3.1 `users` (Wajib — Fase F)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID pengguna |
| `username` | `VARCHAR(50)` | `NOT NULL` | Login utama; **unique penuh** `LOWER(username)` (bukan partial) |
| `email` | `VARCHAR(120)` | `NULL` | Email opsional khusus `owner` (persiapan reset sandi OTP email di Fase I/v2; `staff` dibiarkan `NULL`; login tetap memakai `username`) |
| `password_hash` | `VARCHAR(255)` | `NOT NULL` | Hash `bcrypt` (minimal 10 salt rounds) |
| `full_name` | `VARCHAR(100)` | `NOT NULL` | Nama lengkap tampilan |
| `role` | `VARCHAR(20)` | `NOT NULL DEFAULT 'staff' CHECK (role IN ('owner', 'staff'))` | Peran RBAC |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | Soft delete (akun nonaktif tidak boleh login) |
| `password_changed_at` | `TIMESTAMPTZ` | `NULL` | *(Migrasi 004 / AUD-42)* Waktu terakhir kata sandi diubah/direset; mencabut Access JWT lama seketika (`401 TOKEN_REVOKED`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dibuat |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu diubah terakhir |
| `updated_by` | `UUID` | `NULL FK -> users(id) ON DELETE RESTRICT` | Audit pengubah (`NULL` untuk akun `owner` awal dari seed) |

**Index & Keputusan Penting:**
- `CREATE UNIQUE INDEX uq_users_username_lower ON users (LOWER(username));` — **sengaja bukan partial unique** agar username mantan staf yang di-*soft delete* tidak pernah dipakai ulang oleh orang baru (menjaga kejelasan audit).
- `CREATE UNIQUE INDEX uq_users_email_lower ON users (LOWER(email)) WHERE email IS NOT NULL;` — memastikan email `owner` unik bila diisi, tanpa memaksa `staff` memiliki email.
- Perubahan password atau penonaktifan akun wajib mencabut seluruh refresh token pengguna terkait di `authentications`.

---

### 3.2 `authentications` (Wajib — Fase F)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID sesi refresh token |
| `user_id` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Pemilik sesi |
| `token_hash` | `VARCHAR(64)` | `NOT NULL UNIQUE` | Hash `SHA-256` hex dari refresh token acak (≥ 32 byte) |
| `family_id` | `UUID` | `NOT NULL` | Pengelompokan rantai *token rotation* untuk deteksi *reuse* |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL CHECK (expires_at > created_at)` | Masa berlaku (7–30 hari) |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Diisi saat rotasi/logout/pencabutan; jika token bertanda `revoked_at` dipakai lagi → cabut seluruh `family_id` / `user_id` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu diterbitkan |

**Index:**
- `UNIQUE (token_hash)`
- `CREATE INDEX idx_authentications_user_id ON authentications (user_id);`
- `CREATE INDEX idx_authentications_family_id ON authentications (family_id);`
- `CREATE INDEX idx_authentications_expires_at ON authentications (expires_at);`

---

### 3.3 `idempotency_keys` (Wajib — Fase F/G/I)

Menggantikan kolom `idempotency_key` yang tersebar di banyak tabel sehingga seluruh endpoint `POST` mutasi (mutasi stok, kasir, keuangan, OCR) memakai satu mekanisme idempotensi seragam.

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `user_id` | `UUID` | `PK (1/2), NOT NULL FK -> users(id) ON DELETE RESTRICT` | Isolasi kunci per pengguna di level database |
| `key` | `UUID` | `PK (2/2), NOT NULL` | Nilai header HTTP `Idempotency-Key` (UUID v4) |
| `endpoint` | `VARCHAR(120)` | `NOT NULL` | Target endpoint (mis. `POST /api/v1/stocks/mutations`) |
| `request_hash` | `VARCHAR(64)` | `NOT NULL` | `SHA-256` body request (kunci sama + payload berbeda → `409 Conflict`) |
| `status` | `VARCHAR(20)` | `NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed'))` | Jika masih `processing` saat retry → `409 Conflict` |
| `response_status` | `INTEGER` | `NULL` | HTTP status code hasil awal (mis. `201`, `202`) |
| `response_body` | `JSONB` | `NULL` | Snapshot respons JSON untuk dikembalikan saat retry aman |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu kunci dibuat |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL` | Kedaluwarsa setelah 24 jam (untuk pembersihan berkala) |

**Index:**
- `PRIMARY KEY (user_id, key)`
- `CREATE INDEX idx_idempotency_keys_expires_at ON idempotency_keys (expires_at);`

---

### 3.4 `ingredients` (Wajib — Fase G) *(v1.3: +`default_unit_cost`)*

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID bahan baku |
| `name` | `VARCHAR(100)` | `NOT NULL` | Nama bahan (mis. `Kentang`, `Buncis`, `Ayam Fillet`) |
| `category` | `VARCHAR(50)` | `NULL` | *(v1.2 UI)* Kategori tampilan (mis. `Sayuran`, `Ayam`, `Saus`, `Pelengkap`) |
| `base_unit` | `VARCHAR(20)` | `NOT NULL DEFAULT 'kg'` | Satuan dasar (`kg`, `liter`, `pack`, `pcs`); input gram dinormalisasi ke `kg` |
| `shelf_life_days` | `INTEGER` | `NOT NULL CHECK (shelf_life_days > 0)` | Masa simpan standar (hari) untuk menghitung `expired_at` batch |
| `min_stock_threshold` | `NUMERIC(10,3)` | `NOT NULL DEFAULT 0 CHECK (min_stock_threshold >= 0)` | Ambang batas stok menipis di dasbor |
| `default_unit_cost` | `NUMERIC(12,2)` | `NULL CHECK (default_unit_cost >= 0)` | *(v1.3 UI)* Harga beli acuan per satuan dasar untuk form bahan & estimasi anggaran prediksi (**khusus diakses peran `owner`**) |
| `storage_location` | `VARCHAR(50)` | `NULL` | *(v1.2 UI)* Lokasi penyimpanan (`Freezer`, `Chiller`, `Gudang`) |
| `default_supplier` | `VARCHAR(100)` | `NULL` | *(v1.2 UI)* Pemasok utama (**khusus diakses peran `owner`**) |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | Soft delete |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dibuat |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu diubah terakhir |
| `updated_by` | `UUID` | `NULL FK -> users(id) ON DELETE RESTRICT` | Audit pengubah |

**Index:**
- `CREATE UNIQUE INDEX uq_ingredients_active_name ON ingredients (LOWER(name)) WHERE is_active = true;` *(bahan yang di-*soft delete* tidak memblokir pembuatan nama yang sama di kemudian hari).*
- `CREATE INDEX idx_ingredients_updated_by ON ingredients (updated_by) WHERE updated_by IS NOT NULL;`

---

### 3.5 `stock_batches` (Wajib — Fase G)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID batch stok |
| `ingredient_id` | `UUID` | `NOT NULL FK -> ingredients(id) ON DELETE RESTRICT` | Bahan baku pemilik batch |
| `initial_qty` | `NUMERIC(10,3)` | `NOT NULL CHECK (initial_qty > 0)` | Jumlah awal saat batch masuk |
| `remaining_qty` | `NUMERIC(10,3)` | `NOT NULL CHECK (remaining_qty >= 0 AND remaining_qty <= initial_qty)` | Sisa aktif batch saat ini |
| `unit_cost` | `NUMERIC(12,2)` | `NULL CHECK (unit_cost >= 0)` | Harga beli per satuan dasar (**khusus diakses peran `owner`**) |
| `received_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Tanggal/jam barang diterima (acuan urutan FIFO) |
| `expired_at` | `TIMESTAMPTZ` | `NOT NULL CHECK (expired_at > received_at)` | Batas masa simpan (`received_at + shelf_life_days * INTERVAL '1 day'`) |
| `created_by` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Audit pembuat batch |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dibuat |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Diperbarui setiap kali `remaining_qty` terpotong FIFO |

**Constraint & Index:**
- `CONSTRAINT uq_stock_batches_id_ingredient UNIQUE (id, ingredient_id)` *(wajib untuk composite FK dari `stock_mutations`)*.
- `CREATE INDEX idx_stock_batches_ingredient_id ON stock_batches (ingredient_id);`
- `CREATE INDEX idx_stock_batches_fifo ON stock_batches (ingredient_id, received_at ASC, id ASC) WHERE remaining_qty > 0;` *(mendukung query `SELECT ... FOR UPDATE` tanpa full scan).*
- `CREATE INDEX idx_stock_batches_expired ON stock_batches (expired_at) WHERE remaining_qty > 0;`
- `CREATE INDEX idx_stock_batches_created_by ON stock_batches (created_by);`

**Aturan Bisnis FIFO & Usia Simpan:**
- Pemotongan (`used` / kasir) wajib mengunci batch non-expired (`expired_at > NOW()` dan `remaining_qty > 0`) dengan `ORDER BY received_at ASC, id ASC FOR UPDATE`.
- Untuk transaksi multi-bahan (kasir), kunci baris batch dalam **urutan `ingredient_id` menaik** guna mencegah *deadlock*.
- Batch `EXPIRED` (`NOW() >= expired_at`) **dilarang** dipotong untuk `used`/kasir — hanya boleh dicatat sebagai `wasted`. Jika stok layak pakai kurang → `409 Conflict` (`INSUFFICIENT_STOCK`).
- Status dasbor: `EXPIRED` (`NOW() >= expired_at`), `WARNING` (sisa ≤ 2 hari **atau** usia terpakai ≥ 70% dari `shelf_life_days`), selain itu `SAFE`.

---

### 3.6 `stock_mutations` (Wajib — Fase G)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID mutasi |
| `ingredient_id` | `UUID` | `NOT NULL FK -> ingredients(id) ON DELETE RESTRICT` | Bahan baku terdampak |
| `batch_id` | `UUID` | `NOT NULL` | Batch terdampak (terikat *composite FK*) |
| `type` | `VARCHAR(20)` | `NOT NULL CHECK (type IN ('in', 'used', 'wasted'))` | Jenis mutasi MVP (`adjustment` ditahan ke v2) |
| `qty` | `NUMERIC(10,3)` | `NOT NULL CHECK (qty > 0)` | Kuantitas positif dalam satuan dasar |
| `source` | `VARCHAR(20)` | `NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'cashier', 'ocr'))` | Sumber pemicu mutasi |
| `reference_type` | `VARCHAR(50)` | `NULL` | Mis. `'cashier_transaction'` atau `'receipt_upload'` |
| `reference_id` | `UUID` | `NULL` | ID transaksi sumber terkait |
| `notes` | `TEXT` | `NULL` | Catatan opsional (alasan rusak, catatan shift, pemasok batch) |
| `created_by` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Audit pelaku mutasi |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu mutasi tercatat |

**Constraint & Index:**
- `CONSTRAINT fk_stock_mutations_batch_ingredient FOREIGN KEY (batch_id, ingredient_id) REFERENCES stock_batches (id, ingredient_id) ON DELETE RESTRICT` *(mencegah `batch_id` milik bahan A masuk ke mutasi bahan B di level PostgreSQL).*
- `CREATE INDEX idx_stock_mutations_ing_created ON stock_mutations (ingredient_id, created_at DESC);`
- `CREATE INDEX idx_stock_mutations_created ON stock_mutations (created_at DESC);`
- `CREATE INDEX idx_stock_mutations_batch ON stock_mutations (batch_id, ingredient_id);`
- `CREATE INDEX idx_stock_mutations_created_by ON stock_mutations (created_by);`
- `CREATE INDEX idx_stock_mutations_ref ON stock_mutations (reference_type, reference_id) WHERE reference_id IS NOT NULL;`

---

### 3.7 `ai_recommendations_history` (Wajib — Fase H)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID riwayat sekaligus `job_id` untuk `GET /api/v1/jobs/:job_id` |
| `user_id` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Pengguna `owner` pemanggil AI |
| `request_type` | `VARCHAR(20)` | `NOT NULL CHECK (request_type IN ('prediction', 'xai_recap', 'ocr'))` | Jenis layanan AI |
| `input_payload` | `JSONB` | `NOT NULL` | Snapshot input/konteks stok yang dikirim |
| `response_data` | `JSONB` | `NULL` | Hasil prediksi / Rekap XAI (faktor & narasi 1 arah) / hasil ekstraksi OCR |
| `source` | `VARCHAR(30)` | `NULL CHECK (source IN ('ai_model', 'statistical_fallback'))` | Sumber jawaban (`ai_model` vs fallback statistik Express) |
| `model_name` | `VARCHAR(100)` | `NULL` | Nama model ML/LLM (mis. `xgboost-v1`, `gemini-2.5-flash`) |
| `provider` | `VARCHAR(50)` | `NULL` | Provider AI (mis. `google`, `openai`, `local-ml`) |
| `prompt_version` | `VARCHAR(30)` | `NULL` | Versi *system prompt* + guardrails |
| `model_version` | `VARCHAR(50)` | `NULL` | Versi artefak model prediksi |
| `latency_ms` | `INTEGER` | `NULL CHECK (latency_ms >= 0)` | Waktu proses dalam milidetik |
| `guardrail_triggered` | `BOOLEAN` | `NOT NULL DEFAULT false` | `true` jika *grounding/context guard* menahan output di luar fakta stok atau anomali input |
| `status` | `VARCHAR(20)` | `NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'succeeded', 'failed'))` | Status pemrosesan sinkron/asinkron |
| `error_code` | `VARCHAR(64)` | `NULL` | Kode error stabil jika `status = 'failed'` |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | Waktu job selesai |
| `is_valid` | `BOOLEAN` | `NOT NULL DEFAULT true` | Flag **Smart Cache**; di-set `false` saat terjadi mutasi stok relevan |
| `invalidated_at` | `TIMESTAMPTZ` | `NULL` | Waktu cache diinvalidasi |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu permintaan dibuat |

**Index:**
- `CREATE INDEX idx_ai_history_user_created ON ai_recommendations_history (user_id, created_at DESC);`
- `CREATE INDEX idx_ai_history_type_created ON ai_recommendations_history (request_type, created_at DESC);`
- `CREATE INDEX idx_ai_history_status_created ON ai_recommendations_history (status, created_at DESC);`
- `CREATE INDEX idx_ai_history_smart_cache ON ai_recommendations_history (request_type, created_at DESC) WHERE is_valid = true AND status = 'succeeded';`

---

### 3.8 `menus` (Opsional — Fase I) *(v1.3: +`options` JSONB)*

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID menu |
| `name` | `VARCHAR(100)` | `NOT NULL` | Nama menu (mis. `Chicken Steak Single`) |
| `category` | `VARCHAR(50)` | `NULL` | *(v1.2 UI)* Kategori tampilan kasir (`Makanan`, `Minuman`, `Add-ons`) |
| `price` | `NUMERIC(12,2)` | `NOT NULL CHECK (price >= 0)` | Harga jual per porsi (Rupiah) |
| `image_url` | `VARCHAR(255)` | `NULL` | *(v1.2 UI)* Path/URL gambar kartu menu kasir |
| `options` | `JSONB` | `NULL` | *(v1.3 UI)* Daftar pilihan varian menu (mis. `[{"key":"sauce","name":"Saus","values":["Blackpepper","BBQ Original"]}]`) |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | Soft delete |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dibuat |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu diubah terakhir |
| `updated_by` | `UUID` | `NULL FK -> users(id) ON DELETE RESTRICT` | Audit pengubah |

**Index:**
- `CREATE UNIQUE INDEX uq_menus_active_name ON menus (LOWER(name)) WHERE is_active = true;`
- `CREATE INDEX idx_menus_updated_by ON menus (updated_by) WHERE updated_by IS NOT NULL;`

---

### 3.9 `menu_recipes` (Opsional — Fase I)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID baris resep |
| `menu_id` | `UUID` | `NOT NULL FK -> menus(id) ON DELETE RESTRICT` | Menu jual |
| `ingredient_id` | `UUID` | `NOT NULL FK -> ingredients(id) ON DELETE RESTRICT` | Bahan baku penyusun |
| `qty_per_portion` | `NUMERIC(10,3)` | `NOT NULL CHECK (qty_per_portion > 0)` | Takaran per 1 porsi dalam satuan dasar bahan (mis. `0.100 kg`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dibuat |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu diubah terakhir |

**Constraint & Index:**
- `CONSTRAINT uq_menu_recipes_pair UNIQUE (menu_id, ingredient_id)`
- `CREATE INDEX idx_menu_recipes_ingredient_id ON menu_recipes (ingredient_id);`

---

### 3.10 `cashier_transactions` (Opsional — Fase I) *(v1.3: +pemesan, meja, & konfirmasi diterima)*

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID transaksi kasir |
| `service_type` | `VARCHAR(20)` | `NOT NULL DEFAULT 'dine_in' CHECK (service_type IN ('dine_in', 'takeaway'))` | *(v1.2 UI)* Jenis layanan (Makan di tempat / Bungkus) |
| `customer_name` | `VARCHAR(100)` | `NULL` | *(v1.3 UI)* Nama pemesan opsional |
| `table_label` | `VARCHAR(40)` | `NULL` | *(v1.3 UI)* Label meja untuk `dine_in` (mis. `Meja 03`) |
| `table_released_at` | `TIMESTAMPTZ` | `NULL` | *(v1.3 UI)* Waktu meja dikosongkan (`NULL` = masih terisi) |
| `received_at` | `TIMESTAMPTZ` | `NULL` | *(v1.3 UI)* Waktu pesanan ditandai sudah diterima pembeli |
| `received_by` | `UUID` | `NULL FK -> users(id) ON DELETE RESTRICT` | *(v1.3 UI)* Audit kasir/staf yang menandai pesanan diterima |
| `total_amount` | `NUMERIC(12,2)` | `NOT NULL CHECK (total_amount > 0)` | Total penjualan (diisi otomatis dari jumlah `subtotal` item) |
| `notes` | `TEXT` | `NULL` | Opsional: catatan dapur / pesanan |
| `created_by` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Audit kasir (`owner` atau `staff`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu konfirmasi pesanan |

**Index:**
- `CREATE INDEX idx_cashier_tx_created ON cashier_transactions (created_at DESC);`
- `CREATE INDEX idx_cashier_tx_user_created ON cashier_transactions (created_by, created_at DESC);`
- `CREATE INDEX idx_cashier_tx_received_by ON cashier_transactions (received_by) WHERE received_by IS NOT NULL;`
- `CREATE INDEX idx_cashier_tx_active_tables ON cashier_transactions (table_label) WHERE service_type = 'dine_in' AND table_label IS NOT NULL AND table_released_at IS NULL;`

---

### 3.11 `cashier_transaction_items` (Opsional — Fase I) *(v1.2: +1 kolom `selected_options`)*

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID baris item |
| `transaction_id` | `UUID` | `NOT NULL FK -> cashier_transactions(id) ON DELETE CASCADE` | Header transaksi kasir |
| `menu_id` | `UUID` | `NOT NULL FK -> menus(id) ON DELETE RESTRICT` | Menu yang dipesan |
| `portions` | `INTEGER` | `NOT NULL CHECK (portions > 0)` | Jumlah porsi terjual |
| `unit_price` | `NUMERIC(12,2)` | `NOT NULL CHECK (unit_price >= 0)` | Snapshot harga menu saat transaksi (tidak berubah jika harga menu diedit nanti) |
| `subtotal` | `NUMERIC(12,2)` | `NOT NULL CHECK (subtotal = portions * unit_price)` | Total baris item |
| `selected_options` | `JSONB` | `NULL` | *(v1.2 UI)* Pilihan saus/karbo (mis. `{"sauce": "Blackpepper", "carb": "Kentang"}`) |

**Index:**
- `CREATE INDEX idx_cashier_items_tx ON cashier_transaction_items (transaction_id);`
- `CREATE INDEX idx_cashier_items_menu ON cashier_transaction_items (menu_id);`

---

### 3.12 `financial_records` (Opsional — Fase I) *(v1.3: +`payment_method` & `counterparty`)*

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID catatan keuangan |
| `type` | `VARCHAR(20)` | `NOT NULL CHECK (type IN ('income', 'expense'))` | Pemasukan atau pengeluaran |
| `category` | `VARCHAR(50)` | `NOT NULL` | Kategori (mis. `Penjualan`, `Bahan baku`, `Operasional`) |
| `amount` | `NUMERIC(12,2)` | `NOT NULL CHECK (amount > 0)` | Nominal transaksi (Rupiah) |
| `description` | `TEXT` | `NOT NULL` | Uraian singkat transaksi |
| `payment_method` | `VARCHAR(30)` | `NULL` | *(v1.3 UI)* Metode penerimaan/pembayaran (`Tunai`, `Transfer bank`, `QRIS`, `Lainnya`) |
| `counterparty` | `VARCHAR(120)` | `NULL` | *(v1.3 UI)* Sumber/tujuan dana (`Diterima dari` / `Dibayarkan ke`) |
| `source` | `VARCHAR(20)` | `NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'cashier', 'ocr'))` | Sumber pencatatan |
| `reference_type` | `VARCHAR(50)` | `NULL` | Mis. `'cashier_transaction'` atau `'receipt_upload'` |
| `reference_id` | `UUID` | `NULL` | ID transaksi sumber terkait |
| `recorded_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Tanggal efektif transaksi (rekap periode dihitung berbasis `Asia/Makassar`) |
| `created_by` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Audit pencatat |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu dicatat ke sistem |

**Index:**
- `CREATE INDEX idx_financial_records_recorded ON financial_records (recorded_at DESC);`
- `CREATE INDEX idx_financial_records_type_recorded ON financial_records (type, recorded_at DESC);`
- `CREATE INDEX idx_financial_records_created_by ON financial_records (created_by);`
- `CREATE INDEX idx_financial_records_ref ON financial_records (reference_type, reference_id) WHERE reference_id IS NOT NULL;`

---

### 3.13 `receipt_uploads` (Opsional — Fase I, Foto-Only)

| Kolom | Tipe | Constraint & Aturan | Keterangan |
|---|---|---|---|
| `id` | `UUID` | `PK DEFAULT gen_random_uuid()` | ID unggahan struk |
| `job_id` | `UUID` | `NULL UNIQUE FK -> ai_recommendations_history(id) ON DELETE SET NULL` | Relasi **1:1** ke job OCR asinkron |
| `receipt_hash` | `VARCHAR(64)` | `NOT NULL` | `SHA-256` isi berkas foto untuk pencegahan unggah ganda (`OCR-03`) |
| `storage_path` | `VARCHAR(255)` | `NOT NULL` | Path di Supabase Private Storage (nama file UUID acak) |
| `mime_type` | `VARCHAR(30)` | `NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp'))` | **Hanya foto; PDF out of scope (`OCR-02 = N/A`)** |
| `file_size_bytes` | `INTEGER` | `NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 5242880)` | Ukuran file (maksimal 5 MB) |
| `status` | `VARCHAR(20)` | `NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'succeeded', 'failed'))` | Seragam dengan `ai_recommendations_history.status`, diperbarui dalam 1 transaksi |
| `uploaded_by` | `UUID` | `NOT NULL FK -> users(id) ON DELETE RESTRICT` | Audit pengunggah (`owner`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Waktu unggah (retensi foto 30–90 hari) |

**Index:**
- `CREATE UNIQUE INDEX uq_receipt_uploads_hash_non_failed ON receipt_uploads (receipt_hash) WHERE status <> 'failed';` *(foto yang gagal OCR tetap bisa di-retry; foto yang sedang diproses atau sudah sukses diblokir `409 Conflict` `DUPLICATE_RECEIPT`).*
- `CREATE INDEX idx_receipt_uploads_user_created ON receipt_uploads (uploaded_by, created_at DESC);`

---

## 4. Peta Relasi & Pemicu Transaksi Atomik

### A. Relasi Foreign Key Langsung (11 Relasi Bisnis Utama + Audit `users.id`)
1. `users (1)` ── `(N) authentications` (`user_id`)
2. `users (1)` ── `(N) idempotency_keys` (`user_id`)
3. `users (1)` ── `(N) ai_recommendations_history` (`user_id`)
4. `ai_recommendations_history (1)` ── `(1) receipt_uploads` (`job_id` `UNIQUE NULL`)
5. `ingredients (1)` ── `(N) stock_batches` (`ingredient_id`)
6. `ingredients (1)` ── `(N) stock_mutations` (`ingredient_id`)
7. `stock_batches (1)` ── `(N) stock_mutations` (**Composite FK** `(batch_id, ingredient_id)`)
8. `ingredients (1)` ── `(N) menu_recipes` (`ingredient_id`)
9. `menus (1)` ── `(N) menu_recipes` (`menu_id`)
10. `menus (1)` ── `(N) cashier_transaction_items` (`menu_id`)
11. `cashier_transactions (1)` ── `(N) cashier_transaction_items` (`transaction_id`)

### B. Alur Transaksi Atomik (`BEGIN ... COMMIT / ROLLBACK`)
- **Konfirmasi Pesanan Kasir (`POST /api/v1/cashier/transactions`):**
  1. Validasi `Idempotency-Key` di `idempotency_keys` (insert status `processing`).
  2. Hitung kebutuhan total tiap `ingredient_id` dari `menu_recipes` × `portions`, lalu urutkan `ingredient_id ASC`.
  3. Kunci `stock_batches` non-expired per bahan (`FOR UPDATE`), potong FIFO (`remaining_qty`), dan catat baris `stock_mutations` (`type = 'used'`, `source = 'cashier'`, `reference_type = 'cashier_transaction'`, `reference_id = tx.id`).
  4. Simpan `cashier_transactions` & `cashier_transaction_items`.
  5. Catat otomatis pemasukan ke `financial_records` (`type = 'income'`, `source = 'cashier'`, `reference_type = 'cashier_transaction'`, `reference_id = tx.id`).
  6. Invalidasi *smart cache* prediksi di `ai_recommendations_history` (`is_valid = false`, `invalidated_at = NOW()`).
  7. Tandai `idempotency_keys` menjadi `completed` dan simpan snapshot respons.
- **Konfirmasi Hasil OCR Foto Struk (`POST /api/v1/ai/ocr/confirm`):**
  1. Pastikan `receipt_uploads.status = 'succeeded'` dan belum pernah dikonfirmasi.
  2. Buat `stock_batches` baru per item bahan + catat `stock_mutations` (`type = 'in'`, `source = 'ocr'`, `reference_type = 'receipt_upload'`, `reference_id = receipt.id`).
  3. Catat total belanja sebagai pengeluaran di `financial_records` (`type = 'expense'`, `source = 'ocr'`, `reference_type = 'receipt_upload'`, `reference_id = receipt.id`).
  4. Invalidasi *smart cache* prediksi di `ai_recommendations_history`.

---

## 5. Rencana Pasca-MVP (v2 — Sengaja Ditahan Agar Tidak *Scope Creep*)
- Mutasi `adjustment` (stok opname berkala) pada `stock_mutations.type`.
- Pembatalan (`void`) transaksi kasir beserta logika *reverse FIFO* atomik.
- Tabel daftar belanja manual terpisah (`shopping_plans`) apabila nanti dibutuhkan di luar hasil prediksi AI.

---

## 6. Poin Review Lintas Peran (Sebelum *Contract Freeze*)
1. **Tim Front-End:**
   - Konfirmasi apakah kolom tambahan v1.2 (`ingredients.category/storage_location/default_supplier`, `menus.category/image_url`, `cashier_transactions.service_type`, `cashier_transaction_items.selected_options`) sudah mencukupi seluruh kebutuhan UI.
   - Login memakai `username` + `password`; kolom `users.email` bersifat opsional (`NULL`, khusus `owner` sebagai persiapan reset sandi OTP email di Fase I/v2).
   - Aturan RBAC final MVP/demo: `owner` akses penuh; `staff` hanya Display Menu Kasir (input pesanan & toggle status menu habis via `PATCH /api/v1/menus/{id}/availability`) dan halaman Panduan — seluruh endpoint stok, keuangan, AI/XAI, DS, & pengguna tetap `403 Forbidden` (`LOGIN-02`).
2. **Tim Gen AI:**
   - Konfirmasi kelengkapan kolom `ai_recommendations_history` & `receipt_uploads` untuk kebutuhan FastAPI (`/internal/v1/predict`, `/internal/v1/xai-recap`, `/internal/v1/ocr`).
   - Konfirmasi prinsip **1 pintu `WRITE` DB & migrasi di Express** (FastAPI menerima payload JSON dari Express atau maksimal `READ-ONLY` DB, tanpa mengubah struktur tabel manual di dashboard Supabase).
3. **Tim Data Science:**
   - Konfirmasi apakah kolom histori di `stock_mutations`, `stock_batches`, `ingredients`, dan `cashier_transaction_items` sudah mencukupi untuk *feature engineering*, pelatihan model prediksi, dan dasbor Streamlit (`owner`-only).
   - Konfirmasi daftar bahan awal, takaran resep (BOM), dan saldo awal untuk skrip *seeder* Fase E.

---

## 7. Ringkasan Evolusi Migrasi `002`–`005` (Hardening & Analitik WITA)

| Migrasi | Ringkasan Perubahan |
|---|---|
| `002_xai_analytics_views_and_role` | Perluas `ai_recommendations_history.request_type` (`xai_finance`, `xai_timeseries`), tambah 3 semantic views harian WITA (`v_daily_financial_summary`, `v_daily_stock_flow`, `v_daily_menu_sales`), & role `lapak_ai_readonly`. |
| `003_harden_xai_views_and_sync_kunyit` | Terapkan `security_invoker = true` pada 3 semantic views (0 peringatan Supabase Advisor) & sinkronisasi satuan `B39 Kunyit` (`pcs -> kg`). |
| `004_hardening_indexes_password_changed_and_least_privilege` | Tambah `users.password_changed_at`, 4 indeks performa (`idx_stock_batches_ing_expired_active`, `idx_stock_mutations_type_created`, `idx_ai_history_cleanup_finished`, `idx_receipt_uploads_status_created`), serta role NOLOGIN `app_backend` (DML-only pada 13 tabel + 13 kebijakan RLS `p_app_backend_all` + SELECT 3 views, tanpa `CREATE` skema). |
| `005_restrict_ai_readonly_raw_table_grants` | Cabut seluruh `SELECT` & 7 policy tabel mentah dari `lapak_ai_readonly` (`AUD-11`); sediakan 3 fungsi agregat harian `SECURITY DEFINER` (`fn_ai_daily_financial_summary`, `fn_ai_daily_stock_flow`, `fn_ai_daily_menu_sales`) dengan `search_path = public, pg_temp`. |
