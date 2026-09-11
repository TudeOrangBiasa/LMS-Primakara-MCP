import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData, refreshLMSData, formatJadwalMessage } from '../../services/lmsService.js';

export const jadwalCommand: Command = {
  name: 'jadwal',
  aliases: ['jk', 'kuliah', 'schedule'],
  description: 'Melihat jadwal kuliah Primakara (hari ini, per hari, atau semua).',
  usage: '.jadwal [semua/hari]',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    let data = await getCachedLMSData();

    if (!data) {
      await ctx.reply('Data jadwal belum ada di cache. Sedang mengambil data dari LMS Primakara, mohon tunggu sebentar...');
      const result = await refreshLMSData();
      if (!result.success || !result.data) {
        await ctx.reply(`Gagal mengambil data jadwal dari LMS: ${result.error || 'Terjadi kesalahan sistem'}`);
        return;
      }
      data = result.data;
    }

    const filterArg = ctx.args.join(' ').trim();
    const message = formatJadwalMessage(data, filterArg);
    await ctx.reply(message);
  },
};
