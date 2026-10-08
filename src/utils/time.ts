/** Format waktu ke zona WITA untuk tampilan WhatsApp, contoh: "8/10/2026, 13.18.40 WITA". */
export function formatWita(value: string | number | Date): string {
  return `${new Date(value).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA`;
}
