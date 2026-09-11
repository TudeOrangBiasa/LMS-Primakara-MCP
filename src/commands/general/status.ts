import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData } from '../../services/lmsService.js';
import { config } from '../../config/index.js';

export const statusCommand: Command = {
  name: 'status',
  aliases: ['stat', 'infobot'],
  description: 'Melihat status bot dan data cache LMS.',
  usage: '.status',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const data = await getCachedLMSData();
    const jumlahKelas = data?.kelas?.length ?? 0;
    const pendingCount = Array.isArray(data?.pendingAssignments)
      ? data.pendingAssignments.length
      : 0;

    let syncTime = '-';
    if (data?.scrapedAt) {
      const date = new Date(data.scrapedAt);
      syncTime = date.toLocaleString('id-ID', { timeZone: 'Asia/Makassar' }) + ' WITA';
    }

    const lines = [
      '*STATUS BOT AKADEMIK LMS*',
      '--------------------------------',
      `Mode Sistem    : Shared (Akun Utama)`,
      `Kelas Aktif    : ${jumlahKelas} kelas`,
      `Tugas Pending  : ${pendingCount} tugas`,
      `Auto Update    : Setiap ${config.autoUpdateHours} jam`,
      `Terakhir Sync  : ${syncTime}`,
      '--------------------------------',
      'Gunakan .tugas untuk melihat tugas pending.',
      'Gunakan .jadwal untuk melihat jadwal kuliah.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
