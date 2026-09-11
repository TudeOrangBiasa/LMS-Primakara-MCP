import type { Command, CommandContext } from '../../types/index.js';

export const loginCommand: Command = {
  name: 'login',
  aliases: ['masuk', 'auth'],
  description: 'Informasi sistem login bot.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    await ctx.reply(
      '*INFORMASI AKUN BOT*\n' +
      '--------------------------------\n' +
      'Sistem login perorangan telah dinonaktifkan.\n\n' +
      'Bot beroperasi menggunakan *Akun LMS Bersama (Shared)*.\n' +
      'Anda dan seluruh anggota grup dapat langsung mengakses:\n' +
      '- *.jadwal* (Jadwal perkuliahan)\n' +
      '- *.tugas* (Daftar tugas pending)\n' +
      '- *.updatelms* (Sinkronisasi data LMS)\n' +
      '--------------------------------\n' +
      'Ketik *.menu* untuk melihat seluruh perintah aktif.'
    );
  },
};
