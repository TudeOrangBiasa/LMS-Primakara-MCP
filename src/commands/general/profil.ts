import type { Command, CommandContext } from '../../types/index.js';
import { getUser } from '../../services/userStore.js';
import { getCachedLMSData, refreshLMSData } from '../../services/lmsService.js';

export const profilCommand: Command = {
  name: 'profil',
  aliases: ['profile', 'me', 'identitas'],
  description: 'Melihat profil akun LMS Primakara Anda (Nama Lengkap & NIM).',
  usage: '.profil',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    const user = await getUser(ctx.sender);
    if (!user || !user.isLoggedIn) {
      await ctx.reply(
        'Akses Ditolak: Anda belum menghubungkan akun LMS Primakara.\n\nSilakan buka chat pribadi ke bot dan kirim *.login* untuk menghubungkan akun.'
      );
      return;
    }

    let data = await getCachedLMSData(ctx.sender);

    if (!data) {
      await ctx.reply('Sedang mengambil data profil dari LMS Primakara, mohon tunggu sebentar...');
      const syncResult = await refreshLMSData(ctx.sender);
      if (!syncResult.success || !syncResult.data) {
        await ctx.reply(`Gagal mengambil data profil LMS: ${syncResult.error || 'Terjadi kendala sistem'}`);
        return;
      }
      data = syncResult.data;
    }

    const profile = data.profile;
    const nama = profile?.nama || user.username;
    const nim = profile?.nim && profile.nim !== '-' ? profile.nim : (user.username.match(/\d+/) ? user.username : '-');
    const maskedUsername = user.username.replace(/(?<=.{3}).(?=.*@)/g, '*');

    const totalKelas = data.kelas?.length || 0;
    const pendingCount = Array.isArray(data.pendingAssignments)
      ? data.pendingAssignments.length
      : 0;

    let syncTime = '-';
    if (data.scrapedAt) {
      const date = new Date(data.scrapedAt);
      syncTime = date.toLocaleString('id-ID', { timeZone: 'Asia/Makassar' }) + ' WITA';
    }

    const lines = [
      '*PROFIL MAHASISWA LMS PRIMAKARA*',
      '--------------------------------',
      `Nama Lengkap : ${nama}`,
      `NIM          : ${nim}`,
      `Akun SSO     : ${maskedUsername}`,
      `Status Sesi  : Terhubung (Aktif)`,
      `Kelas Aktif  : ${totalKelas} kelas`,
      `Tugas Pending: ${pendingCount} tugas`,
      `Terakhir Sync: ${syncTime}`,
      '--------------------------------',
      'Gunakan *.tugas* untuk rincian tugas pending.',
      'Gunakan *.jadwal* untuk jadwal perkuliahan.',
    ];

    await ctx.reply(lines.join('\n'));
  },
};
