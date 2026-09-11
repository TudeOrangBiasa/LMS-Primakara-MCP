import type { Command, CommandContext } from '../../types/index.js';
import { getUser } from '../../services/userStore.js';
import { getCachedLMSData } from '../../services/lmsService.js';

export const statusCommand: Command = {
  name: 'status',
  aliases: ['stat', 'infoakun'],
  description: 'Melihat status akun dan sinkronisasi LMS Anda.',
  usage: '.status',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const user = await getUser(ctx.sender);
    if (!user || !user.isLoggedIn) {
      await ctx.reply(
        'Status: *Belum Login*\nNomor Anda belum terhubung ke akun LMS Primakara.\n\nKirim *.login <email> <password>* via chat pribadi untuk menghubungkan akun.'
      );
      return;
    }

    const data = await getCachedLMSData(ctx.sender);
    const maskedUsername = user.username.replace(/(?<=.{3}).(?=.*@)/g, '*');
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
      '*STATUS AKUN LMS PRIMAKARA*',
      '--------------------------------',
      `Akun Terhubung : ${maskedUsername}`,
      `Status Sesi    : Aktif`,
      `Kelas Aktif    : ${jumlahKelas} kelas`,
      `Tugas Pending  : ${pendingCount} tugas`,
      `Terakhir Sync  : ${syncTime}`,
      '--------------------------------',
      'Gunakan *.tugas* untuk melihat daftar tugas.',
      'Gunakan *.logout* untuk memutuskan akun.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
