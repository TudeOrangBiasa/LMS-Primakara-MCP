import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData, refreshLMSData, formatTugasMessage } from '../../services/lmsService.js';

export const tugasCommand: Command = {
  name: 'tugas',
  aliases: ['pr', 'assignment', 'tugaslms'],
  description: 'Melihat pemberitahuan tugas pending dari LMS Primakara.',
  usage: '.tugas',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    let data = await getCachedLMSData();

    if (!data) {
      await ctx.reply('Data tugas belum ada di cache. Sedang mengambil data dari LMS Primakara, mohon tunggu sebentar...');
      const result = await refreshLMSData();
      if (!result.success || !result.data) {
        await ctx.reply(`Gagal mengambil data tugas dari LMS: ${result.error || 'Terjadi kesalahan sistem'}`);
        return;
      }
      data = result.data;
    }

    const message = formatTugasMessage(data);
    await ctx.reply(message);
  },
};
