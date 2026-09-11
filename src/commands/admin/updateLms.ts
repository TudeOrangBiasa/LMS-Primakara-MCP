import type { Command, CommandContext } from '../../types/index.js';
import { isAdmin } from '../../utils/adminAuth.js';
import { refreshLMSData } from '../../services/lmsService.js';
import { checkAllAssignmentAlerts } from '../../services/notificationService.js';

export const updateLmsCommand: Command = {
  name: 'updatelms',
  aliases: ['synclms', 'refreshlms'],
  description: 'Sinkronisasi ulang data jadwal dan tugas dari LMS Primakara (Khusus Admin).',
  usage: '.updatelms',
  category: 'Admin',
  execute: async (ctx: CommandContext) => {
    if (!isAdmin(ctx.sender)) {
      await ctx.reply('Perintah ini hanya dapat dijalankan oleh admin bot.');
      return;
    }

    await ctx.reply('Memulai sinkronisasi scraper LMS Primakara, mohon tunggu sebentar...');

    const start = Date.now();
    const result = await refreshLMSData();
    const duration = ((Date.now() - start) / 1000).toFixed(1);

    if (!result.success || !result.data) {
      await ctx.reply(`Gagal memperbarui data LMS (${duration}s):\n${result.error || 'Terjadi kesalahan sistem'}`);
      return;
    }

    const totalKelas = result.data.kelas.length;
    const tugasStatus = typeof result.data.pendingAssignments === 'string'
      ? result.data.pendingAssignments
      : `${result.data.pendingAssignments.length} tugas pending`;

    const lines = [
      '*SINKRONISASI LMS SELESAI*',
      '--------------------------------',
      `- Status: Sukses`,
      `- Durasi: ${duration} detik`,
      `- Total Kelas: ${totalKelas}`,
      `- Status Tugas: ${tugasStatus}`,
      `- Kalender: ${result.data.calendar.events.length} events`,
      '--------------------------------',
      'Data cache berhasil diperbarui. Gunakan .jadwal atau .tugas untuk melihat data.',
    ];

    await ctx.reply(lines.join('\n'));

    // Periksa dan kirim alert notifikasi tugas baru atau H-1 jika ada
    await checkAllAssignmentAlerts(ctx.sock, result.data);
  },
};

