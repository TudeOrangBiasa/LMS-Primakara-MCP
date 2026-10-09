# DESIGN: Login Per-User (Multi-User) untuk LMS-ping

Status: diimplementasikan di branch `feat/multi-user-login` (di belakang `MULTI_USER_ENABLED=false`) · Penulis: Tude · Tanggal: 9 Okt 2026
Repo: `YogaPradnya/LMS-ping` (basis: `main`, sudah termasuk PR #6 `resolveSenderJid`)

## TL;DR

- **LMS Primakara bisa ngasih token Moodle per user.** Mobile web service aktif, dan alur SSO aplikasi Moodle (`admin/tool/mobile/launch.php` + `oauthsso=3`) jalan sampai ke halaman login SSO Primakara. Buktinya ada di §1.
- **OAuth "beneran" (bot jadi OAuth client) nggak bisa** tanpa admin SSO kampus. SSO Primakara itu server OAuth2 sendiri (gaya Laravel Passport), dan client LMS-nya (`client_id=6`) cuma boleh redirect ke `lms.primakara.ac.id`.
- **Rekomendasi: Opsi A, token mobile Moodle lewat SSO launch.** User login sendiri di browser HP. Bot nggak pernah lihat password. User salin link "Klik di sini untuk membuka aplikasi" lalu tempel ke DM bot. Setelah itu bot manggil REST `webservice/rest/server.php?wstoken=...` per user tanpa Puppeteer.
- Yang jadi per-user cuma `.tugas` dan pengingat (lewat DM). `.jadwal`, `.materi`, dan `.cari` tetap shared dari akun admin.
- Estimasi awal: **±4–6 malam** (~15–22 jam). Lihat §6 untuk apa yang sudah diimplementasikan.

---

## 1. Temuan: apa yang tersedia di LMS Primakara

Semua dicek dari luar tanpa login dan tanpa kredensial siapa pun, tanggal 9 Okt 2026 sekitar 18.45 WITA.

| Cek | Hasil (bukti) | Artinya |
|---|---|---|
| `POST /lib/ajax/service-nologin.php` `tool_mobile_get_public_config` | `"enablewebservices":1,"enablemobilewebservice":1,"typeoflogin":1,"launchurl":"https://lms.primakara.ac.id/admin/tool/mobile/launch.php","identityproviders":[{"name":"Login with SSO Primakara","url":".../auth/oauth2/login.php?id=3&..."}],"showloginform":0,"tool_mobile_qrcodetype":2` | Service `moodle_mobile_app` aktif. Login cuma lewat SSO (form username/password Moodle disembunyikan). Issuer OAuth2 di Moodle punya id **3**. QR login aktif. |
| `GET /login/token.php` | `{"error":"A required parameter (username) was missing","errorcode":"missingparam"}` | Endpoint ada. Tapi user SSO (`auth=oauth2`) nggak punya password Moodle, jadi jalur username/password ini praktis nggak kepakai. **Nggak dites pakai kredensial.** |
| `GET /admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=12345&urlscheme=moodlemobile` | `303 → /login/index.php` | Launch flow hidup dan minta login dulu. |
| sama + `&oauthsso=3` | `302 → /auth/oauth2/login.php?id=3&...&wantsurl=.../launch.php?...confirmed`, lalu `303 → https://sso.primakara.ac.id/sso/oauth/authorize?client_id=6&response_type=code&redirect_uri=https://lms.primakara.ac.id/admin/oauth2callback.php&scope=*&prompt=login`, lalu `302 → https://sso.primakara.ac.id/login` (200) | **Jalur SSO untuk aplikasi Moodle jalan.** Setelah login, Moodle bakal ngarahin ke `moodlemobile://token=BASE64`. |
| `GET /webservice/rest/server.php?wsfunction=core_webservice_get_site_info` | `{"errorcode":"invalidtoken"}` | REST web service aktif dan nunggu `wstoken`. |
| `/lib/ajax/service-nomoodlecookie.php` | `File not found.` | Nggak ada di instance ini (Moodle 5.0, dilihat dari link docs `docs.moodle.org/500`). Nggak dibutuhin juga. |
| `sso.primakara.ac.id/oauth/authorize` | `{"error":"unsupported_grant_type",...}`. `/.well-known/openid-configuration` → 404 | SSO kampus itu server OAuth2 sendiri (format error Laravel Passport), bukan Google atau Microsoft, dan nggak punya discovery OIDC publik. |

**Cara kerja `launch.php`** (dicek dari source Moodle 5.0 `admin/tool/mobile/launch.php`): setelah login, Moodle bikin atau ambil token service `moodle_mobile_app`, lalu redirect ke
`{urlscheme}://token=base64(md5(wwwroot+passport) ":::" token [":::" privatetoken])`.
Kalau `confirmed=1`, Moodle **menampilkan halaman** dengan link `id="launchapp"` yang `href`-nya berisi token itu. Itu yang kita manfaatin: user tinggal tekan lama link-nya, salin, lalu tempel ke bot. Tool open source **moodle-dl** (`--sso`) pakai teknik yang sama.

Catatan:
- `urlscheme` cuma bisa berupa skema (`^[a-zA-Z][a-zA-Z0-9-+.]*$`), dan hasilnya selalu `skema://token=...`. Jadi nggak bisa diarahin ke server kita. Token harus disalin manual.
- Masa berlaku token belum bisa diverifikasi dari luar. Default Moodle (`tokenduration`) 12 minggu.
- QR login (`qrcodetype=2`) secara default ngecek **IP yang sama** antara browser user dan klien, sedangkan bot ada di VM. Jadi QR login nggak cocok, kecuali admin mematikan `qrsameipcheck`, dan itu nggak bisa kita cek.

## 2. Kenapa kode multi-user lama dihapus (PR #3)

Commit `3f7f343` → `1ca27ea` → `4386d5e` (11 Sep, 17.00–17.19), lalu dikembalikan ke mode shared di `87e9a1f` (18.02) dan dihapus total di `3b7d6ba`. Masalahnya:

1. **Nyimpan password SSO kampus** (bisa didekripsi, AES-GCM). Password itu biasanya juga dipakai buat SIAKAD dan email, jadi risikonya jauh di atas sekadar akses LMS.
2. **Ada fallback kunci hardcoded** `'botwa-lms-secure-default-key-32b!'`, dipakai untuk enkripsi sekaligus HMAC link. Kalau `ENCRYPTION_KEY` lupa diisi, semuanya bisa didekripsi siapa saja yang baca repo.
3. **Form web pakai HTTP polos di IP LAN** (`getLocalIpAddress()`), dengan `CORS *`. Password dikirim tanpa TLS dan cuma bisa diakses dari Wi-Fi yang sama, padahal bot jalan di VM.
4. **Puppeteer per user.** Satu Chrome plus login SSO (`prompt=login`) untuk tiap user berat di VM dan rawan dianggap bot oleh SSO. `interactive_login.ts` bahkan butuh layar.
5. **Password ikut di argumen proses** (`--username/--password`), jadi kelihatan di `ps`.
6. Data user di-key pakai JID mentah, padahal sekarang pengirim di grup sering berupa `@lid` (lihat PR #6), jadi identitasnya bisa pecah.

Desain baru menghindari keenam masalah ini: **nggak ada password, nggak ada server web, nggak ada Puppeteer per user, kunci wajib diisi, dan identitas dinormalisasi ke nomor HP.**

## 3. Opsi

| | A. Token mobile via SSO launch | B. Password terenkripsi + Puppeteer | C. Tempel cookie sesi | D. OAuth2 asli |
|---|---|---|---|---|
| Bot lihat password? | **Tidak** | Ya | Tidak | Tidak |
| Butuh admin kampus? | Tidak (fitur standar yang sudah aktif) | Tidak | Tidak | **Ya**, harus daftarin client di SSO Primakara |
| Umur kredensial | Lama (~12 minggu, bisa dicabut) | Selamanya sampai password diganti | Pendek (sesi Moodle, beberapa jam sampai hari) | — |
| Beban VM | Ringan (HTTP REST) | Berat (Chrome per user) | Ringan | — |
| UX | Login di browser, salin 1 link, tempel | Isi form | Ribet (DevTools, susah di HP) | Paling mulus |
| Cakupan akses | Semua fungsi service mobile app (setara app Moodle) | Seluruh akun SSO (LMS, SIAKAD, dll.) | Sesi web LMS penuh | Sesuai scope (`*`) |
| Verdict | ✅ **Direkomendasikan** | ❌ Ini yang kemarin dihapus | ❌ Cepat kedaluwarsa, UX buruk | ❌ Nggak bisa sekarang |

**Kenapa D (usulan Angga) nggak bisa:** biar bot bisa jadi OAuth client, admin SSO harus bikin client baru dengan `redirect_uri` milik bot. Client yang ada (`client_id=6`) terkunci ke `lms.primakara.ac.id/admin/oauth2callback.php`, dan secret-nya dipegang Moodle. Moodle sendiri juga bukan OAuth provider buat aplikasi pihak ketiga. Cara resmi Moodle ngasih akses ke aplikasi luar ya lewat **token web service**, yaitu Opsi A. Jadi Opsi A sebenarnya "OAuth versi Moodle": user login sendiri di SSO, bot cuma terima token. Kalau suatu saat kampus mau daftarin client, desain penyimpanan token di bawah tetap bisa dipakai.

## 4. Desain (Opsi A)

### 4.1 Alur user

```mermaid
sequenceDiagram
    autonumber
    actor U as User (HP)
    participant B as Bot WA (VM)
    participant L as lms.primakara.ac.id
    participant S as sso.primakara.ac.id

    U->>B: .login (wajib di chat pribadi)
    B->>B: passport = random 16B, simpan {pnJid, passport, exp 15 menit}
    B-->>U: Teks persetujuan + link launch.php?service=moodle_mobile_app&passport=..&urlscheme=moodlemobile&confirmed=1&oauthsso=3
    U->>L: buka link di browser
    L->>S: redirect OAuth2 (client_id=6)
    U->>S: login SSO (password cuma diketik di situs kampus)
    S->>L: callback ?code=...
    L-->>U: halaman "Confirmed" + link moodlemobile://token=BASE64
    U->>B: tekan lama link → Salin → tempel di DM bot
    B->>B: decode, cek md5(wwwroot+passport)==siteid, buang privatetoken
    B->>L: REST core_webservice_get_site_info (wstoken)
    L-->>B: userid, fullname, username
    B->>B: enkripsi token (AES-256-GCM, kunci dari env), simpan user
    B-->>U: "Terhubung sebagai <nama>. Ketik .tugas / .logout"
    Note over B,L: Sinkron berkala per user (REST, dijeda bergantian)
```

Detail:
- `.login` di grup cuma dibalas "login lewat chat pribadi". Token **nggak pernah** diproses di grup.
- Hanya nomor di `MULTI_USER_ALLOWED_NUMBERS` (plus `ADMIN_NUMBERS`) yang boleh `.login`. Kalau kosong, cuma admin. Ini biar orang luar grup nggak bisa nyambungin akun ke bot Yoga. Kalau ada string `moodlemobile://token=` muncul di grup, bot balas: "Token kamu kebocor di grup. Reset di LMS → Preferences → Security keys, lalu `.login` ulang", dan token itu nggak disimpan.
- Validasi `passport` mengikat token ke permintaan `.login` dari nomor yang sama, jadi token orang lain nggak bisa ditempel buat nomor kita. Passport sekali pakai dan berlaku 15 menit.
- `privatetoken`, kalau ada, langsung dibuang. Bot nggak butuh itu (fungsinya buat autologin browser).
- Kalau HP punya app Moodle resmi, JS di halaman itu bakal coba buka app-nya (app akan nolak karena passport-nya beda). Itu nggak masalah, user cukup balik ke browser dan salin link-nya. Instruksi ini perlu ditulis di pesan bot. Link-nya juga bisa dibuka di laptop: klik kanan lalu Copy link.

### 4.2 Identitas WA

- Kunci user = **JID nomor HP** (`628xx@s.whatsapp.net`), hasil `resolveSenderJid()` dari PR #6 (`participantPn`/`senderPn`).
- Simpan juga `lidJid` kalau pernah terlihat di grup, buat mention. Isi atau perbarui otomatis tiap pesan grup yang punya `participant` (lid) dan `participantPn`.
- Kalau `.login` datang dari `@lid` tanpa PN, tolak dengan pesan: "Nomor kamu belum kebaca, coba kirim dari chat pribadi."

### 4.3 Data model (`storage/users.json`, ditulis atomik via `writeJsonAtomic` + `createSerialQueue`)

```ts
interface LinkedUser {
  pnJid: string;            // kunci
  lidJid?: string;
  moodleUserId: number;
  fullname: string;
  tokenEnc: string;         // v1:iv:tag:ciphertext (base64), AES-256-GCM
  tokenFingerprint: string; // 8 karakter sha256(token), buat log
  linkedAt: string; lastSyncAt?: string; lastManualRefreshAt?: string; lastError?: string;
  status: 'active' | 'expired';
  expiredNotified?: boolean; // DM "login ulang" sudah dikirim
  consentVersion: number;
}
// scraper/storage/users/users.json              daftar user (chmod 600)
// scraper/storage/users/<moodleUserId>/tugas.json   cache per user (tanpa token)
// scraper/storage/users/<moodleUserId>/tracker.json status pengingat per user
// Permintaan .login (passport) cuma disimpan di memori, berlaku 15 menit; restart = .login ulang.
```

- Kunci: `USER_TOKEN_KEY` (32 byte base64) di `.env` dan **wajib diisi**. Kalau kosong, fitur multi-user mati dengan pesan jelas, **tanpa fallback default**.
- Ciphertext diberi prefix versi (`v1:`) biar kunci bisa dirotasi nanti (script rotasi belum dibuat; kalau kunci diganti, user cukup `.login` ulang).
- File di-`chmod 600`, dan folder `storage/` sudah di-ignore.
- JSON dipilih ketimbang SQLite karena usernya cuma 4–6, pola I/O-nya sudah ada di repo, dan nggak perlu dependensi native baru.

### 4.4 Per-user vs shared

| Fitur | Sumber | Catatan |
|---|---|---|
| `.tugas` | **Per user** (token sendiri). Fallback ke shared plus catatan "belum login" | `core_calendar_get_action_events_by_timesort`, yang cuma ngembaliin tugas yang belum dikumpulkan user itu. Parser `moodleEvents.ts` dipakai ulang. Di grup, balasan berisi tugas pengirim (judul pakai namanya), atau dikirim lewat DM kalau `TUGAS_GROUP_MODE=dm`. |
| Pengingat H-3/H-1 | **Per user, DM** | Mode `mention` (tag di grup) belum diimplementasikan. Pengingat grup lama diatur `GROUP_REMINDERS_ENABLED`. |
| `.jadwal`, `.materi`, `.cari`, kiriman materi otomatis | **Shared** (akun admin, Puppeteer seperti sekarang) | Isinya sama untuk satu kelas. Mengurangi beban dan cakupan akses. |
| `.status` | Per user (`.profil` tetap akun bersama) | Nama, waktu sinkron terakhir, status token. Token nggak pernah ditampilkan. |
| `.logout` | Per user | Hapus record, cache, dan tracker, lalu kasih instruksi reset di LMS → Preferences → User account → **Security keys** (`/user/managetoken.php`). |

Catatan `.logout`: bot cuma bisa hapus salinan miliknya. Token itu juga **sama dengan token app Moodle resmi** user (Moodle pakai ulang token yang masih valid per service). Jadi kalau di-reset di Security keys, app Moodle di HP juga ikut ke-logout. Ini perlu dijelasin di pesan.

### 4.5 Kedaluwarsa dan error

- Kalau REST balas `invalidtoken` (juga `invalidtokensession`, `usernotfullysetup`, `suspended`), status jadi `expired`, cache tetap disimpan, dan bot kirim DM sekali: "Sesi LMS kamu habis, ketik `.login` lagi." Setelah itu user nggak dicoba lagi sampai login ulang.
- Error jaringan atau 5xx dicatat di `lastError` dan dicoba lagi di siklus berikutnya atau saat `.tugas`. Cache lama tetap ditampilkan dengan catatan.
- Masa berlaku token default 12 minggu. Peringatan sebelum kedaluwarsa **belum** diimplementasikan; untuk sekarang user dapat DM begitu token ditolak LMS.

### 4.6 Penjadwalan dan rate limit

- Sinkron per user ikut `AUTO_UPDATE_HOURS` (12 jam), dengan **jeda `USER_SYNC_STAGGER_MS` (default 45 detik) antar user** plus jitter sampai 15 detik. Satu user butuh 1–2 request REST, jadi 6 user cuma sekitar 12 request per siklus.
- `.tugas` manual pakai cache kalau umurnya di bawah 10 menit. Selain itu fetch langsung, dengan batas 1 refresh per user per 5 menit.
- Cek pengingat tiap jam tetap baca cache dan nggak manggil LMS.
- DM pengingat dikirim berurutan lewat antrian yang sama dengan notifikasi grup. Satu pesan per tahap per user, jadi volumenya kecil.

### 4.7 Privasi dan persetujuan (dikirim saat `.login`, sebelum link)

> Dengan login, kamu ngasih bot **token akses LMS** (setara login di app Moodle). Bot cuma pakai token ini buat baca daftar tugas dan tenggat kamu. Password nggak pernah dilihat bot. Token disimpan terenkripsi di server Yoga, tapi **secara teknis pemilik server bisa membukanya**. Ketik `.logout` kapan saja, dan reset token di LMS → Preferences → Security keys. Balas `.login setuju` untuk lanjut.

- Log nggak boleh mencatat token. Cukup `tokenFingerprint`. Pesan berisi link token nggak pernah di-log (handler memproses sebelum log perintah).
- Pesan yang ditempel user tetap ada di riwayat chat. Minta user hapus pesan itu (Delete for me) setelah terhubung.

### 4.8 Modul dan file

Baru:
- `src/services/moodleRest.ts` berisi `callWs(token, fn, args)` (POST `webservice/rest/server.php`, `moodlewsrestformat=json`, timeout, mapping error, whitelist fungsi)
- `src/services/moodleEvents.ts` berisi salinan mapping event dari scraper (beda `rootDir`; ada test paritas)
- `src/services/userAuth.ts` berisi passport, `parseLaunchToken()`, `completeLogin()`, whitelist nomor, dan teks persetujuan
- `src/services/userStore.ts` berisi CRUD `users.json` + serial queue + hapus data
- `src/utils/secretBox.ts` berisi AES-256-GCM v1 tanpa fallback kunci
- `src/services/userSync.ts` berisi sinkron per user yang dijeda bergantian, status expired, dan pengingat per user
- `test/secretBox`, `userAuth`, `userSync`, `moodleRest`, `multiUserHandler`, `multiUserDisabled` (`.test.ts`)

Diubah:
- `commands/general/login.ts`, `logout.ts`, `tugas.ts`, `status.ts`/`profil.ts`, `menu.ts`
- `handlers/messageHandler.ts`: deteksi tempelan token di DM atau grup, plus pemetaan lid↔pn
- `services/reminders.ts` dan `notificationService.ts`: target per user (DM/mention), tracker per user
- `services/scheduler.ts`: panggil `userSync`
- `config/index.ts`, `.env.example`: `MULTI_USER_ENABLED`, `USER_TOKEN_KEY`, `MULTI_USER_ALLOWED_NUMBERS`, `TUGAS_GROUP_MODE`, `USER_SYNC_STAGGER_MS`, `GROUP_REMINDERS_ENABLED`, `LMS_OAUTH_ISSUER_ID`

Nggak berubah: scraper Puppeteer untuk akun shared (jadwal, materi).

### 4.9 Migrasi dari akun tunggal

1. Pasang di belakang flag `MULTI_USER_ENABLED=false`. Perilaku sekarang nggak berubah.
2. Yoga dulu yang `.login` (tes di grup tes). Akun shared di `.env` tetap dipakai untuk jadwal dan materi.
3. Nyalakan flag, lalu umumkan `.login` ke 4–6 orang. Yang belum login tetap dapat `.tugas` shared dengan catatan, dan pengingat grup lama tetap jalan untuk mereka.
4. Setelah semua login, set `GROUP_REMINDERS_ENABLED=false` supaya pengingat cuma lewat DM (selama masih `true`, user yang login dapat pengingat di grup **dan** DM). Tracker per user dibuat saat sinkron pertama sebagai baseline: tugas lama nggak dikabarin sebagai "tugas baru", tapi pengingat H-3/H-1 yang jatuh tempo tetap dikirim.

### 4.10 Rencana tes

- Unit: `parseLaunchToken` (base64 valid/rusak, siteid salah, ada atau nggak ada privatetoken), passport kedaluwarsa atau sekali pakai, `secretBox` round-trip, tamper (auth tag), kunci salah, kunci kosong yang harus error.
- Unit: `moodleRest` dengan fixture `invalidtoken`, error JSON, timeout. `userSync` dengan jeda antar user dan transisi ke expired.
- Unit: pemetaan lid↔pn, penolakan `.login` dari grup, deteksi token yang ditempel di grup.
- Reuse fixture `action-events.json` untuk format `.tugas` per user.
- Manual (grup tes): Yoga plus 1 teman login. Cek `.tugas` beda per orang, `.logout` lalu reset di Security keys menghasilkan pesan expired, dan restart bot nggak menghilangkan sesi.

### 4.11 Estimasi

| Bagian | Jam |
|---|---|
| secretBox + userStore + tes | 3–4 |
| userAuth (`.login` / `.logout` / tempel token) + tes | 4–5 |
| moodleRest + userSync + `.tugas` per user | 4–6 |
| Pengingat per user (DM/mention) + migrasi tracker | 3–5 |
| Docs, `.env.example`, tes manual | 1–2 |
| **Total** | **~15–22 jam (4–6 malam)** |

## 5. Risiko

- **ToS kampus.** Pakai token app Moodle dari aplikasi pihak ketiga ada di area abu-abu. Volumenya kecil dan cuma baca, tapi kalau kampus keberatan, matikan `MULTI_USER_ENABLED`. Ini bukan scraping massal.
- **Cakupan token = seluruh fungsi app Moodle** (kumpul tugas, kirim pesan, posting forum), bukan cuma baca. Mitigasinya: bot cuma manggil whitelist fungsi baca di `moodleRest.ts` (`ALLOWED_FUNCTIONS`), dan fungsi lain ditolak di kode.
- **Keamanan VM Yoga.** Kunci enkripsi ada di `.env` di VM yang sama, jadi enkripsi cuma ngelindungi dari bocor lewat backup atau repo, bukan dari VM yang kebobol. Wajib: SSH pakai key, nonaktifkan login password, update rutin, `storage/` nggak ikut ke-commit, dan akses VM cuma Yoga.
- **Admin kampus bisa mematikan** mobile service, mengubah `typeoflogin`, atau memaksa `forcedurlscheme`. Kalau itu terjadi, `.tugas` per user mati dan fallback ke shared tetap jalan.
- **Token bersama app Moodle resmi.** Reset token di Security keys bikin app Moodle user ikut logout, dan sebaliknya.
- **UX salin link** bisa membingungkan, terutama kalau app Moodle terpasang dan otomatis kebuka. Perlu panduan bergambar singkat di pesan `.login`.
- **Asumsi yang belum terverifikasi:** masa berlaku token (12 minggu) dan isi service `moodle_mobile_app` di instance ini (asumsinya standar, termasuk `core_calendar_get_action_events_by_timesort` dan `core_webservice_get_site_info`). Verifikasi saat Yoga login pertama kali dengan `core_webservice_get_site_info` → `functions[]`.

## 6. Status implementasi (branch `feat/multi-user-login`)

Sudah:
- Semua di belakang `MULTI_USER_ENABLED=false`. Kalau mati, alur akun bersama sama persis seperti sebelumnya (`.login`/`.logout` cuma balas info lama).
- Kalau flag nyala tapi `USER_TOKEN_KEY` kosong atau salah format, fitur tetap mati dan error-nya dicatat di log.
- `.login` (persetujuan → `.login setuju` → link) cuma lewat chat pribadi dan cuma untuk nomor yang diizinkan. Link token yang ditempel diproses di DM, sedangkan di grup ditolak dengan peringatan.
- Token disimpan terenkripsi AES-256-GCM, `privatetoken` dibuang, dan file `users.json` di-chmod 600.
- `.logout` hapus record, cache, dan tracker, lalu kasih instruksi reset token di Security keys.
- `.tugas` per user (cache segar 10 menit, refresh manual maksimal 1×/5 menit per user), dengan fallback ke data bersama.
- Sinkron per user tiap `AUTO_UPDATE_HOURS`, satu per satu dengan jeda `USER_SYNC_STAGGER_MS` + jitter, mulai 2 menit setelah bot nyala.
- Pengingat per user lewat DM (cek per jam dari cache, tanpa request ke LMS). Token ditolak → status expired + DM sekali.
- `.status` nampilin status akun pribadi, dan `.menu` nampilin `.login`/`.logout` kalau fitur nyala.
- `.jadwal`, `.materi`, dan `.cari` tetap dari akun admin (Puppeteer).

Belum (sengaja ditunda):
- Mode `mention` di grup, peringatan sebelum token kedaluwarsa, dan script rotasi kunci.
- Belum dites ke LMS asli. Semua test pakai LMS palsu dan token palsu.
