import type { proto, WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { registry } from '../commands/index.js';
import { isAdmin } from '../utils/adminAuth.js';
import type { CommandContext } from '../types/index.js';
import { completeLogin, containsLaunchToken, isMultiUserActive, LEAK_WARNING } from '../services/userAuth.js';
import { findUser, updateUser } from '../services/userStore.js';

/**
 * Pesan berisi link token Moodle (`moodlemobile://token=...`). Di grup: tolak & peringatkan
 * (token TIDAK disimpan). Di chat pribadi: selesaikan .login. Isi pesan tidak pernah di-log.
 */
async function handleTokenPaste(
  isGroup: boolean,
  sender: string,
  body: string,
  reply: (content: string) => Promise<unknown>
): Promise<void> {
  if (isGroup) {
    logger.warn({ sender }, 'Link token LMS ditempel di grup; diabaikan.');
    await reply(LEAK_WARNING);
    return;
  }
  const result = await completeLogin(sender, body);
  if (result.ok) {
    await reply(
      `Berhasil terhubung sebagai *${result.user.fullname}*.\n` +
      `Ketik *${config.prefix}tugas* untuk melihat tugas pribadimu. Pengingat deadline akan dikirim lewat chat ini.\n` +
      'Sebaiknya hapus pesan berisi link tadi. Ketik *.logout* kapan saja untuk memutus.'
    );
  } else {
    await reply(result.message);
  }
}

/** Simpan pasangan LID <-> nomor HP user yang login (untuk mengenali pengirim grup). */
async function rememberLid(key: { participant?: string | null; participantPn?: string | null }): Promise<void> {
  const lid = key.participant;
  const pn = key.participantPn;
  if (!lid || !pn || !lid.endsWith('@lid')) return;
  const user = await findUser(pn);
  if (user && user.lidJid !== lid) await updateUser(user.pnJid, { lidJid: lid });
}

const botSentMessageIds = new Set<string>();
const MAX_SENT_CACHE = 500;

export function addSentMessageId(id: string): void {
  if (botSentMessageIds.size >= MAX_SENT_CACHE) {
    const firstKey = botSentMessageIds.keys().next().value;
    if (firstKey) botSentMessageIds.delete(firstKey);
  }
  botSentMessageIds.add(id);
}

export function extractMessageText(message: proto.IMessage | null | undefined): string {
  if (!message) return '';

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    ''
  ).trim();
}

/**
 * WhatsApp kadang mengirim pengirim sebagai LID (`...@lid`). Pakai nomor HP
 * asli (participantPn/senderPn) kalau tersedia supaya cek admin tetap cocok.
 */
export function resolveSenderJid(
  key: { participant?: string | null; participantPn?: string | null; senderPn?: string | null },
  remoteJid: string
): string {
  const raw = key.participant || remoteJid;
  if (raw.endsWith('@lid')) {
    return key.participantPn || key.senderPn || raw;
  }
  return raw;
}

export async function handleIncomingMessage(
  sock: WASocket,
  upsert: { messages: proto.IWebMessageInfo[]; type: string }
): Promise<void> {
  if (upsert.type !== 'notify') return;

  for (const msg of upsert.messages) {
    if (msg.key.id && botSentMessageIds.has(msg.key.id)) continue;
    if (!msg.message) continue;

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid === 'status@broadcast') continue;

    const isGroup = remoteJid.endsWith('@g.us');
    let sender = resolveSenderJid(msg.key, remoteJid);
    if (msg.key.fromMe) {
      sender = sock.user?.id || remoteJid;
    }

    const body = extractMessageText(msg.message);
    if (!body) continue;

    const multiUser = isMultiUserActive();
    if (multiUser && isGroup && !msg.key.fromMe) {
      rememberLid(msg.key as { participant?: string | null; participantPn?: string | null }).catch((err) =>
        logger.debug({ err }, 'Gagal menyimpan pemetaan LID')
      );
    }

    const reply = async (content: string | AnyMessageContent) => {
      const messageContent: AnyMessageContent =
        typeof content === 'string' ? { text: content } : content;

      const sent = await sock.sendMessage(remoteJid, messageContent, { quoted: msg });
      if (sent?.key?.id) {
        addSentMessageId(sent.key.id);
      }
      return sent;
    };

    if (multiUser && !msg.key.fromMe && containsLaunchToken(body)) {
      if (isGroup && config.allowedGroupIds.length > 0 && !config.allowedGroupIds.includes(remoteJid)) continue;
      try {
        await handleTokenPaste(isGroup, sender, body, reply);
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Error saat memproses link token LMS');
        await reply('Terjadi kesalahan saat memproses login. Coba *.login* lagi.');
      }
      continue;
    }

    if (body.startsWith(config.prefix)) {
      const trimmed = body.slice(config.prefix.length).trim();
      if (!trimmed) continue;

      const [commandName, ...args] = trimmed.split(/\s+/);

      // Filter grup: jika diatur hanya untuk grup-grup khusus yang di-ACC
      if (config.allowedGroupIds.length > 0) {
        const cmdLower = commandName.toLowerCase();
        const isAllowedGroup = config.allowedGroupIds.includes(remoteJid);
        const isAllowedAdminPrivate = !isGroup && isAdmin(sender);
        const isGroupIdCommand = ['groupid', 'idgrup', 'getid'].includes(cmdLower);

        // Izinkan chat pribadi untuk perintah umum
        const isAllowedPrivateUser = !isGroup && [
          'menu', 'help', 'bantuan', 'm',
          'tugas', 'jadwal', 'status', 'stat',
          'groupid', 'idgrup', 'getid', 'updatelms',
          'login', 'masuk', 'auth', 'logout', 'keluar'
        ].includes(cmdLower);

        if (!isAllowedGroup && !isAllowedAdminPrivate && !isGroupIdCommand && !isAllowedPrivateUser) {
          logger.debug({ remoteJid, sender, command: commandName }, 'Pesan diabaikan: bukan grup yang diizinkan');
          continue;
        }
      }

      const command = registry.get(commandName);

      if (command) {
        const cmdLower = commandName.toLowerCase();

        const ctx: CommandContext = {
          sock,
          message: msg,
          remoteJid,
          sender,
          isGroup,
          command: cmdLower,
          args,
          body,
          reply,
        };

        try {
          logger.info({ sender, command: commandName, args }, 'Menjalankan perintah LMS');
          await command.execute(ctx);
        } catch (err) {
          logger.error({ err, command: commandName }, 'Error saat eksekusi perintah LMS');
          await reply('Terjadi kesalahan internal saat memproses perintah.');
        }
      }
    }
  }
}
