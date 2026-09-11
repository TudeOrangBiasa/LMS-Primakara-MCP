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
      `*${config.prefix}jadwal*`,
      '  Melihat jadwal perkuliahan hari ini.',
      '',
      `*${config.prefix}jadwal semua*`,
      '  Melihat seluruh jadwal Senin s/d Jumat.',
      '',
      `*${config.prefix}jadwal [hari]*`,
      '  Melihat jadwal hari tertentu (contoh: .jadwal senin).',
      '',
      `*${config.prefix}tugas*`,
      '  Melihat pemberitahuan tugas pending / status pengumpulan.',
      '',
      `*${config.prefix}groupid*`,
      '  Melihat ID grup WhatsApp saat ini.',
      '',
      `*${config.prefix}updatelms*`,
      '  Sinkronisasi ulang data terbaru dari portal LMS.',
      '--------------------------------',
      'Catatan: Gunakan titik di awal perintah.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
