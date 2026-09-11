import { registry } from './registry.js';
import { menuCommand } from './general/menu.js';
import { jadwalCommand } from './general/jadwal.js';
import { tugasCommand } from './general/tugas.js';
import { groupIdCommand } from './general/groupId.js';
import { updateLmsCommand } from './admin/updateLms.js';

export function initializeCommands(): void {
  registry.register(menuCommand);
  registry.register(jadwalCommand);
  registry.register(tugasCommand);
  registry.register(groupIdCommand);
  registry.register(updateLmsCommand);
}

export { registry };

