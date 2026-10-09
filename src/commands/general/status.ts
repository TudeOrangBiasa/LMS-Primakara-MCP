import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData } from '../../services/lmsService.js';
import { config } from '../../config/index.js';
import { formatWita } from '../../utils/time.js';
import { isMultiUserActive } from '../../services/userAuth.js';
import { findUser } from '../../services/userStore.js';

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

    const syncTime = data?.scrapedAt ? formatWita(data.scrapedAt) : '-';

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

    if (isMultiUserActive()) {
      const user = await findUser(ctx.sender);
      lines.push('--------------------------------');
      if (user) {
        lines.push(`Akun Pribadi   : ${user.fullname} (${user.status === 'active' ? 'aktif' : 'perlu .login ulang'})`);
        lines.push(`Sync Pribadi   : ${user.lastSyncAt ? formatWita(user.lastSyncAt) : '-'}`);
      } else {
        lines.push('Akun Pribadi   : belum terhubung (.login di chat pribadi)');
      }
    }

    await ctx.reply(lines.join('\n'));
  },
};
