import type { Command, CommandContext } from '../../types/index.js';

export const logoutCommand: Command = {
  name: 'logout',
  aliases: ['keluar'],
  description: 'Informasi logout bot.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    await ctx.reply(
      'Sistem login perorangan telah dinonaktifkan.\n' +
      'Bot beroperasi menggunakan akun kelas bersama, sehingga tidak ada sesi pribadi yang perlu dilogout.'
    );
  },
};
