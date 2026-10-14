import type { Command, CommandContext } from '../../types/index.js';
import type { LMSData } from '../../types/index.js';
import { config } from '../../config/index.js';
import { getCachedLMSData, refreshLMSData, formatTugasMessage } from '../../services/lmsService.js';
import { isMultiUserActive } from '../../services/userAuth.js';
import { findUser } from '../../services/userStore.js';
import { getUserTugas } from '../../services/userSync.js';
import { logger } from '../../utils/logger.js';

/** .tugas untuk user yang login pribadi. true = sudah ditangani. */
async function personalTugas(ctx: CommandContext): Promise<boolean> {
  const user = await findUser(ctx.sender);
  if (!user || user.status !== 'active') return false;

  const res = await getUserTugas(user, ctx.sock);
  if (!res.data) return false; // gagal & belum ada cache: pakai data bersama

  const data: LMSData = {
    scrapedAt: res.data.scrapedAt,
    kelas: [],
    calendar: { bulan: '', events: [] },
    pendingAssignments: res.data.pendingAssignments,
  };
  let text = formatTugasMessage(data).replace('*PEMBERITAHUAN TUGAS LMS*', `*TUGAS ${user.fullname.toUpperCase()}*`);
  if (res.error) text += '\n(Gagal memperbarui dari LMS, ini data terakhir yang tersimpan.)';

  if (ctx.isGroup && config.tugasGroupMode === 'dm') {
    try {
      await ctx.sock.sendMessage(user.pnJid, { text });
      await ctx.reply('Daftar tugas kamu sudah dikirim lewat chat pribadi.');
    } catch (err) {
      logger.error({ err }, 'Gagal kirim .tugas via DM');
      await ctx.reply(text);
    }
    return true;
  }
  await ctx.reply(text);
  return true;
}

export const tugasCommand: Command = {
  name: 'tugas',
  aliases: ['pr', 'assignment', 'tugaslms'],
  description: 'Melihat pemberitahuan tugas pending dari LMS Primakara.',
  usage: '.tugas',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (isMultiUserActive() && (await personalTugas(ctx))) return;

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

    let message = formatTugasMessage(data);
    if (isMultiUserActive()) {
      message += `\n(Data akun bersama. Ketik *${config.prefix}login* di chat pribadi bot untuk melihat tugas pribadimu.)`;
    }
    await ctx.reply(message);
  },
};
