import type { Command, CommandContext } from '../../types/index.js';
import { config } from '../../config/index.js';
import { getCachedMateriData } from '../../services/materiService.js';
import { materiTitle, materiTypeLabel } from '../../services/materiDiff.js';
import { materiListings, searchMateri } from '../../services/materiSearch.js';
import { MATERI_DISABLED_MESSAGE, materiEmptyCacheMessage, sendListedMateri } from './materi.js';

const MAX_RESULTS = 10;

export const cariCommand: Command = {
  name: 'cari',
  aliases: ['search', 'carimateri'],
  description: 'Mencari materi di semua mata kuliah berdasarkan kata kunci.',
  usage: '.cari <kata kunci> | .cari kirim <n>',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (!config.materiEnabled) {
      await ctx.reply(MATERI_DISABLED_MESSAGE);
      return;
    }

    if ((ctx.args[0] || '').toLowerCase() === 'kirim') {
      await sendListedMateri(ctx, ctx.args[1]);
      return;
    }

    const query = ctx.args.join(' ').trim();
    if (!query) {
      await ctx.reply(`Format: *${config.prefix}cari <kata kunci>* (contoh: ${config.prefix}cari modul erd)`);
      return;
    }

    const data = await getCachedMateriData();
    if (!data) {
      await ctx.reply(materiEmptyCacheMessage());
      return;
    }

    const { results, total } = searchMateri(data.items, query, MAX_RESULTS);
    if (results.length === 0) {
      await ctx.reply(`Tidak ada materi yang cocok dengan "${query}".`);
      return;
    }

    materiListings.set(ctx.remoteJid, `pencarian "${query}"`, results);

    const lines = [`*HASIL PENCARIAN: ${query}*`, '--------------------------------'];
    results.forEach((item, idx) => {
      lines.push(`${idx + 1}. [${materiTypeLabel(item)}] ${materiTitle(item)}`);
      lines.push(`   ${item.course || '-'}`);
      if (item.type === 'url') lines.push(`   ${item.externalUrl}`);
    });
    lines.push('--------------------------------');
    if (total > results.length) {
      lines.push(`Menampilkan ${results.length} dari ${total} hasil. Perjelas kata kunci untuk mempersempit.`);
    }
    lines.push(`Ketik *${config.prefix}cari kirim <nomor>* untuk menerima file-nya di chat ini.`);
    await ctx.reply(lines.join('\n'));
  },
};
