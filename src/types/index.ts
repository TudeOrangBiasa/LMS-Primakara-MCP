import type { proto, WASocket, AnyMessageContent } from '@whiskeysockets/baileys';

export interface CommandContext {
  sock: WASocket;
  message: proto.IWebMessageInfo;
  remoteJid: string;
  sender: string;
  isGroup: boolean;
  command: string;
  args: string[];
  body: string;
  reply: (content: string | AnyMessageContent) => Promise<proto.WebMessageInfo | undefined>;
  user?: UserData | null;
}

export interface UserData {
  jid: string;
  username: string;
  encryptedPassword: string;
  isLoggedIn: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserSessionPaths {
  userDir: string;
  sessionFile: string;
  dataFile: string;
}


export interface Command {
  name: string;
  aliases?: string[];
  description: string;
  usage?: string;
  category?: string;
  execute: (ctx: CommandContext) => Promise<void>;
}

export interface KelasInfo {
  nama: string;
  semester: string;
  kategori: string;
  dosen: string;
  jadwal: string[];
  ruangan: string;
  progress: string;
}

export interface AssignmentInfo {
  nama: string;
  deadline: string;
  course: string;
  /** Deadline dalam epoch milidetik (ada jika diambil via API Moodle). */
  deadlineTs?: number;
  /** Link ke aktivitas tugas di LMS (jika tersedia). */
  url?: string;
}

export interface CalendarEvent {
  tanggal: string;
  event: string;
}

export interface CalendarData {
  bulan: string;
  events: CalendarEvent[];
}

export interface UserProfile {
  nama: string;
  nim: string;
  email?: string;
}

export interface LMSData {
  scrapedAt: string;
  profile?: UserProfile;
  kelas: KelasInfo[];
  pendingAssignments: AssignmentInfo[] | string;
  calendar: CalendarData;
}

export interface MateriCourse {
  id: number;
  nama: string;
}

export interface MateriItem {
  key: string;
  courseId: number;
  course: string;
  cmid: number;
  moduleName: string;
  section?: string;
  modType: 'resource' | 'folder' | 'assign' | 'url';
  type: 'file' | 'url';
  filename?: string;
  fileurl?: string;
  externalUrl?: string;
  viewUrl: string;
  filesize?: number;
  timemodified?: number;
  mimetype?: string;
  download?: {
    status: 'ok' | 'too_large' | 'failed';
    localPath?: string;
    error?: string;
  };
}

export interface MateriData {
  scrapedAt: string;
  baseline: boolean;
  courseSource: 'api' | 'dom';
  courses: MateriCourse[];
  items: MateriItem[];
  errors: string[];
}

export interface MateriDownloadResult {
  status: 'ok' | 'too_large' | 'failed';
  localPath?: string;
  filename?: string;
  filesize?: number;
  mimetype?: string;
  timemodified?: number;
  error?: string;
}
