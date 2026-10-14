import type { Command, CommandContext } from '../../types/index.js';
import { config } from '../../config/index.js';
import { cancelLoginRequest } from '../../services/userAuth.js';
import { findUser, removeUser } from '../../services/userStore.js';

export const logoutCommand: Command = {
  name: 'logout',
  aliases: ['keluar'],
  description: 'Putuskan akun LMS pribadi dan hapus datamu dari bot.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (!config.multiUserEnabled) {
      await ctx.reply(
        'Sistem login perorangan belum diaktifkan.\n' +
        'Bot beroperasi menggunakan akun kelas bersama, sehingga tidak ada sesi pribadi yang perlu dilogout.'
      );
      return;
    }
    cancelLoginRequest(ctx.sender);
    const user = await findUser(ctx.sender);
    if (!user) {
      await ctx.reply('Kamu belum menghubungkan akun LMS pribadi. Tidak ada data yang perlu dihapus.');
      return;
    }
    await removeUser(user.pnJid);
    await ctx.reply(
      'Akun LMS pribadi kamu sudah diputus. Token, cache tugas, dan riwayat pengingat kamu sudah dihapus dari bot.\n\n' +
      'Supaya token juga mati di sisi LMS, reset di: Preferences > User account > *Security keys* ' +
      `(${config.lmsUrl}/user/managetoken.php). Catatan: ini juga me-logout aplikasi Moodle di HP kamu.`
    );
  },
};
