import type { Command, CommandContext } from '../../types/index.js';
import { getUser, logoutUser } from '../../services/userStore.js';

export const logoutCommand: Command = {
  name: 'logout',
  aliases: ['keluar'],
  description: 'Keluar dan menghapus akun serta sesi LMS Anda dari bot.',
  usage: '.logout',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const user = await getUser(ctx.sender);
    if (!user) {
      await ctx.reply('Nomor WhatsApp Anda belum terhubung dengan akun LMS manapun.');
      return;
    }

    const success = await logoutUser(ctx.sender);
    if (success) {
      await ctx.reply(
        `Berhasil logout. Akun (${user.username}) dan seluruh data sesi lokal Anda telah dihapus dari sistem bot.`
      );
    } else {
      await ctx.reply('Gagal memproses logout. Silakan coba lagi.');
    }
  },
};
