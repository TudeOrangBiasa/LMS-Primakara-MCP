import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  type ConnectionState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { config } from './config/index.js';
import { logger } from './utils/logger.js';
import { initializeCommands } from './commands/index.js';
import { handleIncomingMessage } from './handlers/messageHandler.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';
// import { startWebAuthServer } from './services/webAuthService.js';

let isReconnecting = false;

// Logger terisolasi level silent untuk socket Baileys agar terminal bersih dari error query timeout dan sync riwayat chat
const baileysLogger = pino({ level: 'silent' });

async function startBot(): Promise<void> {
  initializeCommands();
  // Web auth server dinonaktifkan (mode shared single-account)

  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();

  logger.info(`Menggunakan Baileys v${version.join('.')}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: baileysLogger as any,
  });

  // Pairing Code Support
  if (config.authMode === 'pairing' && !sock.authState.creds.registered && config.pairingPhoneNumber) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(config.pairingPhoneNumber!);
        console.log('\n======================================');
        console.log(`KODE PAIRING WHATSAPP: ${code}`);
        console.log('Masukkan kode ini di WhatsApp perangkat Anda.');
        console.log('======================================\n');
      } catch (err) {
        logger.error(err, 'Gagal mendapatkan kode pairing:');
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update: Partial<ConnectionState>) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && config.authMode === 'qr') {
      console.log('\n======================================');
      console.log('SCAN QR CODE DI BAWAH INI UNTUK LOGIN:');
      console.log('======================================\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isReconnecting = false;
      logger.info('Bot WhatsApp LMS Primakara berhasil terhubung.');
      startScheduler(sock);
    } else if (connection === 'close') {
      stopScheduler();
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      logger.warn(
        { statusCode, shouldReconnect },
        'Koneksi terputus. Mencoba menghubungkan kembali...'
      );

      if (shouldReconnect && !isReconnecting) {
        isReconnecting = true;
        setTimeout(() => {
          startBot();
        }, 5000);
      } else if (!shouldReconnect) {
        logger.error('Session keluar (logged out). Hapus folder session dan login ulang.');
      }
    }
  });

  sock.ev.on('messages.upsert', async (upsert) => {
    await handleIncomingMessage(sock, upsert);
  });
}


startBot().catch((err) => {
  logger.error(err, 'Fatal error saat memulai bot LMS:');
  process.exit(1);
});
