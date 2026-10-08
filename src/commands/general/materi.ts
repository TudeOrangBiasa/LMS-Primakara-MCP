import fs from 'fs/promises';
import type { Command, CommandContext } from '../../types/index.js';
import { config } from '../../config/index.js';
import { isAdmin } from '../../utils/adminAuth.js';
import { formatWita } from '../../utils/time.js';
import {
  getCachedMateriData,
  syncAndNotifyMateri,
  downloadMateriItem,
  materiMessageContent,
} from '../../services/materiService.js';
import { buildMateriOutgoing, findCourses, materiTitle, materiTypeLabel } from '../../services/materiDiff.js';
import { materiListings } from '../../services/materiSearch.js';

export const MATERI_DISABLED_MESSAGE = 'Fitur materi belum diaktifkan oleh admin (MATERI_ENABLED=false).';

export function materiEmptyCacheMessage(): string {
  return `Data materi belum ada. Tunggu sinkronisasi otomatis atau admin bisa menjalankan *${config.prefix}materi sync*.`;
}

/**
 * Kirim item nomor `n` dari daftar terakhir di chat ini (hasil `.materi <matkul>` atau `.cari`).
 */
export async function sendListedMateri(ctx: CommandContext, rawNumber: string | undefined): Promise<void> {
  const resolved = materiListings.resolve(ctx.remoteJid, parseInt(rawNumber || '', 10));
  if (!resolved.ok) {
    await ctx.reply(
      resolved.reason === 'no_listing'
        ? `Tampilkan daftar dulu dengan *${config.prefix}materi <nama matkul>* atau *${config.prefix}cari <kata>* (daftar berlaku 30 menit).`
        : `Nomor tidak valid. Pilih 1-${resolved.count} dari daftar ${resolved.label}.`
    );
    return;
  }

  let target = resolved.item;
  if (target.type === 'file') {
    await ctx.reply(`Mengunduh "${materiTitle(target)}" dari LMS, mohon tunggu...`);
    try {
      target = await downloadMateriItem(target);
    } catch (err) {
      await ctx.reply(err instanceof Error ? err.message : 'Gagal mengunduh materi.');
      return;
    }
  }

  const out = buildMateriOutgoing(target, config.materiMaxMb, '*MATERI LMS*');
  await ctx.reply(materiMessageContent(out));
  if (out.kind === 'document') await fs.unlink(out.path).catch(() => {});
}

function usage(): string {
  const p = config.prefix;
  return [
    '*FORMAT PERINTAH MATERI*',
    '--------------------------------',
    `- ${p}materi (daftar mata kuliah)`,
    `- ${p}materi <nama matkul> (daftar materi, contoh: ${p}materi basis data)`,
    `- ${p}materi kirim <nomor> (kirim file dari daftar terakhir)`,
    `- ${p}cari <kata> (cari materi di semua mata kuliah)`,
    `- ${p}materi sync (admin: cek materi baru sekarang)`,
  ].join('\n');
}

export const materiCommand: Command = {
  name: 'materi',
  aliases: ['modul', 'bahan'],
  description: 'Melihat & mengirim materi kuliah dari LMS Primakara.',
  usage: '.materi [nama matkul | kirim <n> | sync]',
  category: 'General',
  execute: async (ctx: CommandContext) => {
    if (!config.materiEnabled) {
      await ctx.reply(MATERI_DISABLED_MESSAGE);
      return;
    }

    const sub = (ctx.args[0] || '').toLowerCase();

    if (sub === 'sync') {
      if (!isAdmin(ctx.sender)) {
        await ctx.reply('Perintah ini khusus admin.');
        return;
      }
      await ctx.reply('Memulai pengecekan materi LMS, mohon tunggu (bisa beberapa menit)...');
      const result = await syncAndNotifyMateri(ctx.sock);
      if (!result.success) {
        await ctx.reply(`Gagal sinkronisasi materi: ${result.error || 'Terjadi kesalahan sistem'}`);
        return;
      }
      await ctx.reply(
        result.baseline
          ? `Baseline materi dibuat: ${result.total} materi dicatat tanpa dikirim. Materi baru setelah ini akan dikirim otomatis.`
          : `Sinkronisasi materi selesai: ${result.total} materi, ${result.sent} materi baru dikirim, ${result.remaining} ditunda.`
      );
      return;
    }

    if (sub === 'kirim') {
      await sendListedMateri(ctx, ctx.args[1]);
      return;
    }

    const data = await getCachedMateriData();
    if (!data) {
      await ctx.reply(materiEmptyCacheMessage());
      return;
    }

    const query = ctx.args.join(' ').trim();
    if (!query) {
      if (data.courses.length === 0) {
        await ctx.reply('Belum ada mata kuliah yang terbaca dari LMS.');
        return;
      }
      const lines = ['*DAFTAR MATA KULIAH (MATERI)*', '--------------------------------'];
      data.courses.forEach((c, idx) => {
        const count = data.items.filter((i) => i.courseId === c.id).length;
        lines.push(`${idx + 1}. ${c.nama} (${count} materi)`);
      });
      lines.push('--------------------------------');
      lines.push(`Ketik *${config.prefix}materi <nama matkul>* untuk melihat materinya.`);
      await ctx.reply(lines.join('\n'));
      return;
    }

    const matches = findCourses(data.courses, query);
    if (matches.length === 0) {
      await ctx.reply(`Mata kuliah "${query}" tidak ditemukan.\n\n${usage()}`);
      return;
    }
    if (matches.length > 1) {
      const lines = [`Ditemukan ${matches.length} mata kuliah, perjelas namanya:`];
      matches.forEach((c) => lines.push(`- ${c.nama}`));
      await ctx.reply(lines.join('\n'));
      return;
    }

    const course = matches[0];
    const items = data.items.filter((i) => i.courseId === course.id);
    materiListings.set(ctx.remoteJid, course.nama, items);

    const lines = [`*MATERI: ${course.nama}*`, '--------------------------------'];
    if (items.length === 0) {
      lines.push('Belum ada materi (file/link/lampiran tugas) yang terbaca.');
    } else {
      items.forEach((item, idx) => {
        lines.push(`${idx + 1}. [${materiTypeLabel(item)}] ${materiTitle(item)}`);
        if (item.type === 'url') lines.push(`   ${item.externalUrl}`);
      });
      lines.push('--------------------------------');
      lines.push(`Ketik *${config.prefix}materi kirim <nomor>* untuk menerima file-nya di chat ini.`);
    }
    lines.push(`Terakhir diperbarui: ${formatWita(data.scrapedAt)}`);
    await ctx.reply(lines.join('\n'));
  },
};
