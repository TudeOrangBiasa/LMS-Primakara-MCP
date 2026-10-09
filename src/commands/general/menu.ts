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
      '  Melihat seluruh jadwal perkuliahan semester ini.',
      '',
      `*${config.prefix}jadwal <hari>*`,
      '  Melihat jadwal hari tertentu (contoh: .jadwal senin).',
      '',
      `*${config.prefix}tugas*`,
      '  Melihat daftar tugas pending dari portal LMS (ada pengingat deadline otomatis).',
      '',
      ...(config.materiEnabled
        ? [
            `*${config.prefix}materi [nama matkul]*`,
            '  Melihat daftar materi kuliah (file, link, lampiran tugas).',
            '',
            `*${config.prefix}materi kirim <nomor>*`,
            '  Mengirim file materi dari daftar terakhir.',
            '',
            `*${config.prefix}cari <kata kunci>*`,
            '  Mencari materi di semua mata kuliah (lalu .cari kirim <nomor>).',
            '',
          ]
        : []),
      `*${config.prefix}updatelms*`,
      '  Sinkronisasi ulang data jadwal dan tugas dari LMS.',
      '',
      ...(config.multiUserEnabled
        ? [
            `*${config.prefix}login*`,
            '  Hubungkan akun LMS pribadi (lewat chat pribadi) untuk tugas & pengingat pribadi.',
            '',
            `*${config.prefix}logout*`,
            '  Putuskan akun LMS pribadi dan hapus datamu dari bot.',
            '',
          ]
        : []),
      `*${config.prefix}status*`,
      '  Melihat status data cache dan interval pembaruan.',
      '',
      `*${config.prefix}groupid*`,
      '  Melihat ID grup WhatsApp saat ini.',
      '--------------------------------',
      'Data bersumber langsung dari portal LMS Primakara.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
