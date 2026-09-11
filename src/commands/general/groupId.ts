import type { Command, CommandContext } from '../../types/index.js';

export const groupIdCommand: Command = {
  name: 'groupid',
  aliases: ['idgrup', 'getid'],
  description: 'Mendapatkan ID grup WhatsApp saat ini.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (!ctx.isGroup) {
      await ctx.reply('Perintah ini harus dijalankan di dalam grup WhatsApp.');
      return;
    }

    const lines = [
      '*INFORMASI ID GRUP*',
      '--------------------------------',
      `*ID Grup:* \`${ctx.remoteJid}\``,
      '',
      'Salin ID di atas dan masukkan ke dalam file `.env`:',
      `ALLOWED_GROUP_ID=${ctx.remoteJid}`,
      '--------------------------------',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
