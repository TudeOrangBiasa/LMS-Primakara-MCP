import type { proto, WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { registry } from '../commands/index.js';
import { isAdmin } from '../utils/adminAuth.js';
import type { CommandContext } from '../types/index.js';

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
    let sender = msg.key.participant || remoteJid;
    if (msg.key.fromMe) {
      sender = sock.user?.id || remoteJid;
    }

    const body = extractMessageText(msg.message);
    if (!body) continue;

    const reply = async (content: string | AnyMessageContent) => {
      const messageContent: AnyMessageContent =
        typeof content === 'string' ? { text: content } : content;

      const sent = await sock.sendMessage(remoteJid, messageContent, { quoted: msg });
      if (sent?.key?.id) {
        addSentMessageId(sent.key.id);
      }
      return sent;
    };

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

        // Izinkan chat pribadi untuk perintah login, akun, dan bantuan
        const isAllowedPrivateUser = !isGroup && [
          'login', 'masuk', 'auth',
          'logout', 'keluar',
          'status', 'stat', 'profil', 'profile', 'me', 'identitas',
          'menu', 'help', 'bantuan', 'm',
          'tugas', 'jadwal'
        ].includes(cmdLower);

        if (!isAllowedGroup && !isAllowedAdminPrivate && !isGroupIdCommand && !isAllowedPrivateUser) {
          logger.debug({ remoteJid, sender, command: commandName }, 'Pesan diabaikan: bukan grup yang diizinkan');
          continue;
        }
      }

      const command = registry.get(commandName);

      if (command) {
        // Daftar perintah publik yang tidak memerlukan login
        const publicCommands = new Set([
          'login',
          'masuk',
          'auth',
          'menu',
          'help',
          'bantuan',
          'm',
          'groupid',
          'idgrup',
          'getid',
        ]);

        const cmdLower = commandName.toLowerCase();
        const isPublic = publicCommands.has(cmdLower);

        // Ambil data user
        const { getUser, isUserLoggedIn } = await import('../services/userStore.js');
        const loggedIn = await isUserLoggedIn(sender);

        if (!isPublic && !loggedIn) {
          await reply(
            'Akses Ditolak: Anda belum menghubungkan akun LMS Primakara.\n\n' +
            'Karena setiap mahasiswa memiliki status tugas dan kelas berbeda, Anda wajib login terlebih dahulu.\n\n' +
            'Silakan buka *Chat Pribadi (Japri)* ke nomor bot ini dan kirim perintah:\n' +
            `*${config.prefix}login <email/nim> <password>*\n\n` +
            'Setelah login berhasil, Anda dapat menggunakan seluruh perintah bot di grup.'
          );
          continue;
        }

        const user = loggedIn ? await getUser(sender) : null;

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
          user,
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
