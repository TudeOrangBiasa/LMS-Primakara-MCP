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
}

export interface CalendarEvent {
  tanggal: string;
  event: string;
}

export interface CalendarData {
  bulan: string;
  events: CalendarEvent[];
}

export interface LMSData {
  scrapedAt: string;
  kelas: KelasInfo[];
  pendingAssignments: AssignmentInfo[] | string;
  calendar: CalendarData;
}

export interface ScraperOptions {
  headless?: boolean;
  useSessionCache?: boolean;
  saveDataCache?: boolean;
  storageDir?: string;
  retryCount?: number;
}
