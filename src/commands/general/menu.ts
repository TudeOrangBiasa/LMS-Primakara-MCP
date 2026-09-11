import type { Command, CommandContext } from '../../types/index.js';
import { config } from '../../config/index.js';

export const menuCommand: Command = {
  name: 'menu',
  aliases: ['help', 'bantuan', 'm'],
  description: 'Menampilkan daftar perintah bot akademik LMS Primakara.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const lines = [
      '*BOT AKADEMIK LMS PRIMAKARA*',
      '--------------------------------',
      `*${config.prefix}login <email> <password>*`,
      '  Hubungkan akun LMS Primakara (Wajib Chat Pribadi).',
      '',
      `*${config.prefix}status*`,
      '  Melihat status akun dan sinkronisasi aktif Anda.',
      '',
      `*${config.prefix}profil*`,
      '  Melihat profil LMS Anda (Nama Lengkap & NIM).',
      '',
      `*${config.prefix}logout*`,
      '  Memutuskan akun dan menghapus sesi lokal Anda.',
      '',
      `*${config.prefix}jadwal*`,
      '  Melihat jadwal perkuliahan hari ini.',
      '',
      `*${config.prefix}jadwal semua*`,
      '  Melihat seluruh jadwal perkuliahan.',
      '',
      `*${config.prefix}jadwal [hari]*`,
      '  Melihat jadwal hari tertentu (contoh: .jadwal senin).',
      '',
      `*${config.prefix}tugas*`,
      '  Melihat tugas pending dan status pengumpulan Anda.',
      '',
      `*${config.prefix}updatelms*`,
      '  Sinkronisasi ulang data LMS akun Anda.',
      '',
      `*${config.prefix}groupid*`,
      '  Melihat ID grup WhatsApp saat ini.',
      '--------------------------------',
      'Catatan: Login wajib via chat pribadi ke bot demi keamanan password.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
