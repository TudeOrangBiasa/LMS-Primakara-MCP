import type { Command, CommandContext } from '../../types/index.js';
import { getCachedLMSData } from '../../services/lmsService.js';

export const profilCommand: Command = {
  name: 'profil',
  aliases: ['profile', 'me', 'identitas'],
  description: 'Melihat profil akun LMS utama.',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const data = await getCachedLMSData();
    const profile = data?.profile;

    if (profile?.nama) {
      const lines = [
        '*PROFIL AKUN LMS UTAMA*',
        '--------------------------------',
        `Nama Lengkap : ${profile.nama}`,
        `NIM          : ${profile.nim || '-'}`,
        `Kelas Aktif  : ${data?.kelas?.length || 0} kelas`,
        '--------------------------------',
        'Bot beroperasi dalam mode akun bersama (.env).',
      ];
      await ctx.reply(lines.join('\n'));
    } else {
      await ctx.reply(
        'Bot beroperasi dalam mode akun bersama (.env).\n' +
        'Gunakan *.jadwal* atau *.tugas* untuk melihat data akademik.'
      );
    }
  },
};
