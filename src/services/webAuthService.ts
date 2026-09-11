import http from 'http';
import os from 'os';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { logger } from '../utils/logger.js';
import { getUserPaths, saveUserCredentials } from './userStore.js';

interface LoginToken {
  jid: string;
  expiresAt: number;
}

const TOKEN_TTL_MS = 30 * 60 * 1000; // 30 menit
let serverInstance: http.Server | null = null;

function getAuthSecret(): string {
  return process.env.ENCRYPTION_KEY || 'botwa-lms-secure-default-key-32b!';
}

/**
 * Deteksi IP lokal jaringan (misal 192.168.x.x) agar bisa diakses dari HP di Wi-Fi yang sama
 */
export function getLocalIpAddress(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

/**
 * Buat HMAC Signed Token stateless (aman & tahan restart server)
 */
export function generateAuthToken(jid: string): string {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ j: jid, e: expiresAt })).toString('base64url');
  const signature = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

/**
 * Verifikasi HMAC Signed Token
 */
export function verifyAuthToken(token: string): { jid: string; valid: boolean; expired: boolean } {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) {
      return { jid: '', valid: false, expired: false };
    }

    const [payloadBase64, signature] = parts;
    const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(payloadBase64).digest('base64url');

    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
      return { jid: '', valid: false, expired: false };
    }

    const data = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf-8'));
    if (!data.j || !data.e) {
      return { jid: '', valid: false, expired: false };
    }

    if (Date.now() > data.e) {
      return { jid: data.j, valid: false, expired: true };
    }

    return { jid: data.j, valid: true, expired: false };
  } catch {
    return { jid: '', valid: false, expired: false };
  }
}

/**
 * Ambil URL login web untuk user WhatsApp
 */
export function getWebAuthUrl(jid: string): string {
  const port = process.env.WEB_AUTH_PORT || '3456';
  const host = process.env.WEB_AUTH_HOST || `${getLocalIpAddress()}:${port}`;
  const token = generateAuthToken(jid);

  const protocol = host.startsWith('http') ? '' : 'http://';
  return `${protocol}${host}/auth?token=${token}`;
}

/**
 * Halaman HTML untuk mobile browser
 */
function renderHtmlPage(token: string, jid: string): string {
  const maskedJid = jid.split('@')[0];
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Login LMS Primakara - Bot WA</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #f0f2f5; color: #1c1e21; display: flex; justify-content: center; align-items: center; min-height: 100vh; padding: 16px; }
    .card { background: #ffffff; border-radius: 12px; box-shadow: 0 4px 16px rgba(0,0,0,0.08); width: 100%; max-width: 440px; padding: 24px; }
    .header { text-align: center; margin-bottom: 20px; }
    .badge { display: inline-block; background: #e7f3ff; color: #1877f2; padding: 4px 12px; border-radius: 20px; font-size: 13px; font-weight: 600; margin-bottom: 8px; }
    h1 { font-size: 20px; font-weight: 700; color: #1a1a1a; }
    p { font-size: 14px; color: #65676b; margin-top: 6px; line-height: 1.5; }
    .user-info { background: #f8f9fa; border-left: 4px solid #1877f2; padding: 12px; border-radius: 4px; margin: 16px 0; font-size: 14px; }
    .btn { display: block; width: 100%; padding: 12px; text-align: center; border-radius: 8px; font-size: 15px; font-weight: 600; text-decoration: none; cursor: pointer; border: none; transition: 0.2s; }
    .btn-primary { background: #1877f2; color: #ffffff; margin-bottom: 12px; }
    .btn-outline { background: #ffffff; color: #1877f2; border: 1px solid #1877f2; }
    .divider { text-align: center; margin: 20px 0; position: relative; color: #8a8d91; font-size: 13px; }
    .divider::before, .divider::after { content: ""; position: absolute; top: 50%; width: 42%; height: 1px; background: #dddfe2; }
    .divider::before { left: 0; }
    .divider::after { right: 0; }
    .form-group { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; color: #4b4f56; margin-bottom: 6px; }
    input { width: 100%; padding: 10px 12px; border: 1px solid #ccd0d5; border-radius: 6px; font-size: 14px; }
    .footer { text-align: center; font-size: 12px; color: #8a8d91; margin-top: 20px; }
    .status-msg { display: none; padding: 10px; border-radius: 6px; margin-top: 14px; font-size: 14px; text-align: center; }
    .status-success { background: #e6f4ea; color: #137333; }
    .status-error { background: #fce8e6; color: #c5221f; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <span class="badge">PRIMAKARA LMS BOT</span>
      <h1>Hubungkan Akun LMS</h1>
      <p>Sinkronkan akun LMS Primakara Anda ke nomor WhatsApp secara aman.</p>
    </div>

    <div class="user-info">
      Nomor WhatsApp: <strong>+${maskedJid}</strong>
    </div>

    <!-- Opsi 1: Buka Portal SSO Primakara -->
    <a href="https://sso.primakara.ac.id/login" target="_blank" class="btn btn-primary">
      Buka Portal SSO Primakara
    </a>

    <div class="divider">ATAU INPUT KREDENSIAL</div>

    <form id="authForm">
      <div class="form-group">
        <label for="username">NIM atau Email Primakara</label>
        <input type="text" id="username" placeholder="Contoh: 2401020019 atau email@primakara.ac.id" required>
      </div>
      <div class="form-group">
        <label for="password">Password Portal SSO</label>
        <input type="password" id="password" placeholder="Masukkan password Anda" required>
      </div>
      <button type="submit" id="submitBtn" class="btn btn-primary" style="background:#00a884;">Hubungkan Sekarang</button>
    </form>

    <div id="statusMsg" class="status-msg"></div>

    <div class="footer">
      Bot Akademik WhatsApp LMS Primakara<br>Koneksi terenkripsi & sesi tersimpan lokal
    </div>
  </div>

  <script>
    const form = document.getElementById('authForm');
    const submitBtn = document.getElementById('submitBtn');
    const statusMsg = document.getElementById('statusMsg');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      submitBtn.disabled = true;
      submitBtn.innerText = 'Memverifikasi...';
      statusMsg.style.display = 'none';

      const username = document.getElementById('username').value.trim();
      const password = document.getElementById('password').value.trim();

      try {
        const res = await fetch('/api/submit-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: '${token}', username, password })
        });

        const result = await res.json();
        if (result.success) {
          statusMsg.className = 'status-msg status-success';
          statusMsg.innerText = 'Login Berhasil! Akun Anda telah terhubung ke WhatsApp. Anda bisa menutup halaman ini.';
          statusMsg.style.display = 'block';
          form.reset();
        } else {
          statusMsg.className = 'status-msg status-error';
          statusMsg.innerText = result.error || 'Gagal login. Kredensial salah.';
          statusMsg.style.display = 'block';
        }
      } catch (err) {
        statusMsg.className = 'status-msg status-error';
        statusMsg.innerText = 'Terjadi kesalahan jaringan.';
        statusMsg.style.display = 'block';
      } finally {
        submitBtn.disabled = false;
        submitBtn.innerText = 'Hubungkan Sekarang';
      }
    });
  </script>
</body>
</html>`;
}

export function stopWebAuthServer(): Promise<void> {
  return new Promise((resolve) => {
    if (serverInstance) {
      serverInstance.close(() => {
        serverInstance = null;
        resolve();
      });
    } else {
      resolve();
    }
  });
}

/**
 * Jalankan HTTP Web Server untuk autentikasi
 */
export function startWebAuthServer(port: number = 3456): http.Server {
  if (serverInstance) {
    return serverInstance;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);

    // CORS header
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Endpoint: Halaman Web Login
    if (url.pathname === '/auth') {
      const token = url.searchParams.get('token');
      if (!token) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>Tautan tidak valid. Silakan minta tautan baru via bot WhatsApp (.login).</h3>');
        return;
      }

      const authCheck = verifyAuthToken(token);
      if (authCheck.expired) {
        res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>Tautan login telah kedaluwarsa. Silakan ketik .login di WhatsApp untuk meminta tautan baru.</h3>');
        return;
      }

      if (!authCheck.valid) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>Tautan tidak valid atau sudah kedaluwarsa. Silakan minta tautan baru via bot WhatsApp (.login).</h3>');
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtmlPage(token, authCheck.jid));
      return;
    }

    // Endpoint: Submit Kredensial via Form Web
    if (url.pathname === '/api/submit-auth' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });

      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          const token = payload.token;
          const username = payload.username;
          const password = payload.password;

          if (!token) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Token login tidak ditemukan' }));
            return;
          }

          const authCheck = verifyAuthToken(token);
          if (!authCheck.valid) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Sesi token tidak valid atau kedaluwarsa' }));
            return;
          }

          const targetJid = authCheck.jid;
          const { verifyUserLogin, refreshLMSData } = await import('./lmsService.js');

          logger.info({ jid: targetJid, username }, 'Memverifikasi kredensial dari portal web...');
          const loginResult = await verifyUserLogin(username, password, targetJid);

          if (!loginResult.success) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: loginResult.error || 'Kredensial salah' }));
            return;
          }

          // Simpan kredensial terenkripsi
          await saveUserCredentials(targetJid, username, password);

          // Pemicu sync data awal di background
          refreshLMSData(targetJid).catch((err) => {
            logger.warn({ err, jid: targetJid }, 'Sync awal gagal saat login via web:');
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: 'Berhasil menghubungkan akun' }));
        } catch (err) {
          logger.error({ err }, 'Error pada API submit auth web:');
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Terjadi kesalahan sistem di server' }));
        }
      });
      return;
    }

    // Fallback 404
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  server.listen(port, () => {
    logger.info({ port }, `Web Auth Server aktif di port ${port}`);
  });

  serverInstance = server;
  return server;
}
