import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData, refreshLMSData, formatJadwalMessage } from '../../services/lmsService.js';

export const jadwalCommand: Command = {
  name: 'jadwal',
  aliases: ['jk', 'kuliah', 'schedule'],
  description: 'Melihat jadwal kuliah Primakara (hari ini, per hari, atau semua).',
  usage: '.jadwal [semua/hari]',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const userJid = ctx.sender;
    let data = await getCachedLMSData(userJid);

    if (!data) {
      await ctx.reply('Data jadwal akun Anda belum ada di cache. Sedang mengambil data dari LMS Primakara, mohon tunggu sebentar...');
      const result = await refreshLMSData(userJid);
      if (!result.success || !result.data) {
        await ctx.reply(`Gagal mengambil data jadwal dari LMS: ${result.error || 'Terjadi kesalahan sistem'}`);
        return;
      }
      data = result.data;
    }

    const filterArg = ctx.args.join(' ').trim();
    const rawMessage = formatJadwalMessage(data, filterArg);
    const userHeader = ctx.user?.username
      ? `[Akun: ${ctx.user.username.replace(/(?<=.{3}).(?=.*@)/g, '*')}]\n`
      : '';

    await ctx.reply(userHeader + rawMessage);
  },
};
