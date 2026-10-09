import type { Command, CommandContext } from '../../types/index.js';
import { config } from '../../config/index.js';
import {
  CONSENT_TEXT,
  createLoginRequest,
  getTokenKey,
  isMultiUserActive,
  isAllowedToLogin,
  isPhoneJid,
  loginInstructions,
} from '../../services/userAuth.js';

const SHARED_INFO =
  '*INFORMASI AKUN BOT*\n' +
  '--------------------------------\n' +
  'Sistem login perorangan belum diaktifkan.\n\n' +
  'Bot beroperasi menggunakan *Akun LMS Bersama (Shared)*.\n' +
  'Anda dan seluruh anggota grup dapat langsung mengakses:\n' +
  '- *.jadwal* (Jadwal perkuliahan)\n' +
  '- *.tugas* (Daftar tugas pending)\n' +
  '- *.updatelms* (Sinkronisasi data LMS)\n' +
  '--------------------------------\n' +
  'Ketik *.menu* untuk melihat seluruh perintah aktif.';

export const loginCommand: Command = {
  name: 'login',
  aliases: ['masuk', 'auth'],
  description: 'Hubungkan akun LMS pribadi (hanya lewat chat pribadi).',
  usage: '.login',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (!config.multiUserEnabled) {
      await ctx.reply(SHARED_INFO);
      return;
    }
    if (!isMultiUserActive()) {
      await ctx.reply(`Login pribadi sedang tidak tersedia (konfigurasi server belum lengkap: ${getTokenKey().error}). Hubungi admin bot.`);
      return;
    }
    if (ctx.isGroup) {
      await ctx.reply(`Login hanya bisa lewat *chat pribadi* ke nomor bot ini. Kirim *${config.prefix}login* di chat pribadi.`);
      return;
    }
    if (!isPhoneJid(ctx.sender)) {
      await ctx.reply('Nomor WhatsApp kamu belum terbaca oleh bot. Coba kirim ulang dari chat pribadi biasa (bukan dari perangkat tertaut lain).');
      return;
    }
    if (!isAllowedToLogin(ctx.sender)) {
      await ctx.reply('Nomor ini belum diizinkan login pribadi. Minta admin bot menambahkan nomormu ke daftar.');
      return;
    }
    if ((ctx.args[0] || '').toLowerCase() !== 'setuju') {
      await ctx.reply(CONSENT_TEXT);
      return;
    }
    const url = createLoginRequest(ctx.sender);
    await ctx.reply(loginInstructions(url));
  },
};
