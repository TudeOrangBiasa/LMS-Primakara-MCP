import { registry } from './registry.js';
import { menuCommand } from './general/menu.js';
import { jadwalCommand } from './general/jadwal.js';
import { tugasCommand } from './general/tugas.js';
import { materiCommand } from './general/materi.js';
import { cariCommand } from './general/cari.js';
import { groupIdCommand } from './general/groupId.js';
import { loginCommand } from './general/login.js';
import { logoutCommand } from './general/logout.js';
import { statusCommand } from './general/status.js';
import { profilCommand } from './general/profil.js';
import { updateLmsCommand } from './admin/updateLms.js';

export function initializeCommands(): void {
  registry.register(menuCommand);
  registry.register(jadwalCommand);
  registry.register(tugasCommand);
  registry.register(materiCommand);
  registry.register(cariCommand);
  registry.register(groupIdCommand);
  registry.register(loginCommand);
  registry.register(logoutCommand);
  registry.register(statusCommand);
  registry.register(profilCommand);
  registry.register(updateLmsCommand);
}


export { registry };

