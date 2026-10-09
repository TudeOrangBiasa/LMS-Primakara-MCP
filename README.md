# BotWA-LMS Primakara

Bot WhatsApp khusus asisten akademik LMS Primakara (Jadwal kuliah, Tugas pending, Auto-update 12 jam, & Auto-ping H-1 deadline).

---

## Fitur Utama

- **Jadwal Kuliah**: `.jadwal` (hari ini), `.jadwal semua` (Senin-Jumat), `.jadwal [hari]`.
- **Informasi Tugas**: `.tugas` (daftar tugas pending & tenggat waktu).
- **Pembatasan 1 Grup**: Hanya aktif merespons di grup khusus yang didaftarkan via `ALLOWED_GROUP_ID`.
- **Command Group ID**: `.groupid` untuk cek ID unik grup WhatsApp.
- **Auto-Update 12 Jam**: Sinkronisasi data otomatis setiap 12 jam.
- **Auto-Ping Tugas Baru**: Otomatis mengirim pesan saat ada tugas baru di portal LMS.
- **Pengingat Deadline Bertahap**: Pengingat otomatis H-3 & H-1 (atur via `REMINDER_STAGES_HOURS`, default `72,24`) untuk tugas yang belum dikumpulkan, lengkap dengan link tugas & sisa waktu. Tiap tahap dikirim sekali per tugas, tugas di tahap yang sama digabung dalam satu pesan.
- **Update Manual**: `.updatelms` (khusus admin).
- **Materi Kuliah (opsional, `MATERI_ENABLED=true`)**: materi/lampiran tugas baru dari LMS otomatis dikirim ke grup ter-ACC sebagai dokumen WA (maks `MATERI_MAX_MB`), link eksternal dikirim sebagai link. Perintah: `.materi`, `.materi <nama matkul>`, `.materi kirim <nomor>`, `.materi sync` (admin). Run pertama hanya membuat baseline (tidak mengirim apa pun).
- **Cari Materi**: `.cari <kata kunci>` mencari materi di semua mata kuliah (nama materi, nama file, nama matkul; semua kata harus cocok, tidak peduli huruf besar/aksen), lalu `.cari kirim <nomor>` untuk menerima file-nya. Butuh `MATERI_ENABLED=true`.

---

## Persiapan & Instalasi Lokal / Server

1. **Clone repository**:
   ```bash
   git clone git@github.com:YogaPradnya/LMS-ping.git
   cd LMS-ping
   ```

2. **Jalankan Skrip Setup VM (jika di Ubuntu/Debian server)**:
   ```bash
   chmod +x setup_vm.sh
   ./setup_vm.sh
   ```

3. **Install dependensi**:
   ```bash
   npm install
   npm run --prefix scraper install
   ```

4. **Konfigurasi Environment**:
   Salin `.env.example` ke `.env`:
   ```bash
   cp .env.example .env
   ```
   Lalu isi kredensial LMS dan nomor WhatsApp admin.

   *Opsional: login per user* (tugas & pengingat pribadi via DM, default nonaktif). Isi
   `MULTI_USER_ENABLED=true`, `USER_TOKEN_KEY` (`openssl rand -base64 32`), dan
   `MULTI_USER_ALLOWED_NUMBERS`. User login sendiri lewat SSO kampus (bot tidak pernah melihat password).
   Detail desain, keamanan, dan alur: [docs/MULTI-USER-AUTH.md](docs/MULTI-USER-AUTH.md).

5. **Build TypeScript**:
   ```bash
   npm run build
   npm run --prefix scraper build
   ```

6. **Jalankan Test (opsional)**:
   ```bash
   npm test
   npm run --prefix scraper test
   ```

7. **Jalankan Bot**:
   - Mode Development:
     ```bash
     npm run dev
     ```
   - Mode Production (PM2 24/7):
     ```bash
     pm2 start dist/index.js --name "bot-wa-lms"
     pm2 save
     pm2 startup
     ```
