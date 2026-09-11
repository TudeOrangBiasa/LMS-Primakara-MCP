import type { Command, CommandContext } from '../../types/index.js';
import { saveUserCredentials } from '../../services/userStore.js';
import { verifyUserLogin, refreshLMSData } from '../../services/lmsService.js';
import { logger } from '../../utils/logger.js';

export const loginCommand: Command = {
  name: 'login',
  aliases: ['masuk', 'auth'],
  description: 'Login akun LMS Primakara untuk mengakses tugas & jadwal pribadi.',
  usage: '.login <email> <password>',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    // Keamanan: Tolak jika perintah dikirim di grup
    if (ctx.isGroup) {
      await ctx.reply(
        'Demi keamanan akun Anda, perintah *LOGIN* hanya bisa dilakukan melalui *Pesan Pribadi (Japri)* ke bot ini.\n\nSilakan buka chat pribadi dengan bot dan ketik:\n*.login <email> <password>*\n\nJangan membagikan password di dalam grup!'
      );
      return;
    }

    // Jika tanpa argumen, kirimkan Link Login Web untuk HP
    if (ctx.args.length === 0) {
      const { getWebAuthUrl } = await import('../../services/webAuthService.js');
      const authUrl = getWebAuthUrl(ctx.sender);

      const lines = [
        '*LOGIN WEB LMS PRIMAKARA*',
        '--------------------------------',
        'Buka tautan berikut di browser HP Anda:',
        authUrl,
        '',
        'Catatan:',
        '- Tautan bersifat pribadi & berlaku 15 menit.',
        '- Anda dapat login via portal SSO / Google di browser HP.',
        '--------------------------------',
        'Atau hubungkan langsung via chat dengan format:',
        '*.login <nim/email> <password>*',
      ];

      await ctx.reply(lines.join('\n'));
      return;
    }

    if (ctx.args.length < 2) {
      await ctx.reply(
        'Format perintah login salah.\n\n*Penggunaan:*\n1. Ketik *.login* untuk mendapatkan tautan login web.\n2. Atau ketik *.login <nim/email> <password>*'
      );
      return;
    }

    const email = ctx.args[0].trim();
    const password = ctx.args.slice(1).join(' ').trim();

    await ctx.reply('Sedang memverifikasi kredensial ke portal SSO Primakara, mohon tunggu sebentar...');

    try {
      const authResult = await verifyUserLogin(email, password, ctx.sender);

      if (!authResult.success) {
        await ctx.reply(
          `Gagal login: ${authResult.error || 'Email atau password salah.'}\nSilakan periksa kembali kredensial LMS Anda.`
        );
        return;
      }

      // Simpan kredensial terenkripsi
      await saveUserCredentials(ctx.sender, email, password);

      await ctx.reply(
        'Login berhasil! Akun LMS Anda telah terhubung ke bot.\nSedang menyinkronkan data tugas dan kelas awal...'
      );

      // Sinkronisasi data awal
      const syncResult = await refreshLMSData(ctx.sender);
      if (syncResult.success && syncResult.data) {
        const jumlahKelas = syncResult.data.kelas?.length || 0;
        const pendingCount = Array.isArray(syncResult.data.pendingAssignments)
          ? syncResult.data.pendingAssignments.length
          : 0;

        await ctx.reply(
          `Sinkronisasi awal selesai!\n- Kelas terdaftar: ${jumlahKelas}\n- Tugas pending: ${pendingCount}\n\nSekarang Anda bisa menggunakan perintah *.tugas* dan *.jadwal* baik di chat ini maupun di grup.`
        );
      } else {
        await ctx.reply(
          'Akun berhasil terhubung, tetapi sinkronisasi data awal mengalami kendala. Anda dapat mencoba perintah *.updatelms* nanti.'
        );
      }
    } catch (err) {
      logger.error({ err, sender: ctx.sender }, 'Error saat proses login user:');
      await ctx.reply('Terjadi kesalahan sistem saat memproses login. Silakan coba lagi nanti.');
    }
  },
};
