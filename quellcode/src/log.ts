// System-Protokoll: wichtige Ereignisse der App, zum Nachvollziehen von Problemen.
// Bleibt im Gerätespeicher (letzte 500 Einträge). Die Windows-Version schreibt zusätzlich
// in %APPDATA%\Rhythmus\protokoll.txt (über den Starter, Endpunkt /api/log).
import { VERSION } from './version';

export type Level = 'info' | 'warn' | 'error';
export interface LogEntry { t: number; level: Level; area: string; msg: string }

const K_LOG = 'rz.log';
const MAX = 500;
let entries: LogEntry[] = (() => {
  try { const v = JSON.parse(localStorage.getItem(K_LOG) ?? '[]') as LogEntry[]; return Array.isArray(v) ? v : []; } catch { return []; }
})();
let pendingFile: string[] = [];
let desktop = false;
let saveTimer: number | undefined;

function persist(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try { localStorage.setItem(K_LOG, JSON.stringify(entries)); } catch { /* voll: ältere Hälfte verwerfen */ entries = entries.slice(-MAX / 2); }
  }, 500);
}

export function formatEntry(e: LogEntry): string {
  const d = new Date(e.t);
  const p = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const lvl = e.level === 'error' ? 'FEHLER' : e.level === 'warn' ? 'WARNUNG' : 'INFO';
  return `${ts}  ${lvl.padEnd(7)}  ${e.area.padEnd(10)}  ${e.msg}`;
}

/** Eintrag ins Protokoll schreiben. Gleiche Meldung kurz hintereinander wird zusammengefasst. */
export function log(level: Level, area: string, msg: string): void {
  const last = entries[entries.length - 1];
  if (last && last.msg === msg && last.area === area && Date.now() - last.t < 5000) return;
  const e: LogEntry = { t: Date.now(), level, area, msg };
  entries.push(e);
  if (entries.length > MAX) entries = entries.slice(-MAX);
  persist();
  if (desktop) pendingFile.push(formatEntry(e));
}

export function logEntries(): LogEntry[] { return [...entries].reverse(); }
export function clearLog(): void { entries = []; persist(); log('info', 'Protokoll', 'Protokoll geleert'); }

/** Ganzes Protokoll als Text (zum Kopieren oder Speichern). */
export function logText(): string {
  const head = `Rhythmus-App ${VERSION} – System-Protokoll – erstellt ${new Date().toLocaleString('de-DE')}\n` +
    `Gerät: ${navigator.userAgent}\n\n`;
  return head + entries.map(formatEntry).join('\n') + '\n';
}

/** Windows-Version: Protokoll zusätzlich in eine Datei schreiben (alle 10 s gesammelt). */
export function enableFileLog(): void {
  desktop = true;
  setInterval(() => {
    if (!pendingFile.length) return;
    const body = pendingFile.join('\n') + '\n';
    pendingFile = [];
    void fetch('./api/log', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body }).catch(() => undefined);
  }, 10_000);
}
