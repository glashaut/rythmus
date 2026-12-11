import { log } from './log';
// Spotify-Anbindung: Anmeldung (OAuth mit PKCE, ohne Server) und die Web-API-Aufrufe,
// die für Development-Mode-Apps seit Februar 2026 noch erlaubt sind.

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = [
  'user-read-private',
  'playlist-read-private',
  'playlist-modify-private',
  'playlist-modify-public',
  'user-library-read',   // Lieblingssongs lesen
  'user-library-modify', // "Ja" als Lieblingssong speichern
  'user-read-playback-state',   // sehen, was wo läuft
  'user-modify-playback-state', // Spotify-App fernsteuern (Premium)
  'streaming',                  // Browser als Abspielgerät (Premium)
  'user-read-email',            // vom Browser-Player verlangt
].join(' ');
const REQUIRED_SCOPES = ['user-library-read', 'user-library-modify', 'user-read-playback-state', 'user-modify-playback-state', 'streaming'];

const K_CLIENT = 'rz.clientId';
const K_TOKEN = 'rz.token';
const K_VERIFIER = 'rz.verifier';

export interface SpotifyImage { url: string; width?: number | null; height?: number | null }
export interface SpotifyTrack {
  id: string;
  name: string;
  uri: string;
  duration_ms?: number;
  artists: { name: string; id?: string }[];
  album?: { name: string; images?: SpotifyImage[] };
}
export interface PlaylistEntry { track: SpotifyTrack; addedAt: number }

interface Token { access: string; refresh: string; expiresAt: number; scope?: string }

// ---------- kleine Speicher-Helfer ----------
function load<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function save(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Speicher voll/gesperrt */ }
}
function remove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* egal */ }
}

export function getClientId(): string | null { return load<string>(K_CLIENT); }
export function setClientId(id: string): void { save(K_CLIENT, id.trim()); }

/** Die Adresse, die im Spotify-Dashboard als Redirect URI eingetragen werden muss. */
export function redirectUri(): string {
  const { origin, pathname } = window.location;
  return origin + pathname.replace(/index\.html$/, '');
}

export function isLoggedIn(): boolean { return load<Token>(K_TOKEN) !== null; }

/** Hat die Anmeldung alle Rechte, die diese Version braucht? (Ältere Logins hatten noch keinen Zugriff auf Lieblingssongs.) */
export function hasRequiredScopes(): boolean {
  const scope = load<Token>(K_TOKEN)?.scope;
  if (!scope) return false;
  const granted = new Set(scope.split(' '));
  return REQUIRED_SCOPES.every((s) => granted.has(s));
}
export function logout(): void { remove(K_TOKEN); }

// ---------- PKCE ----------
function base64url(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomVerifier(): string {
  const bytes = new Uint8Array(48);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}
async function challengeFor(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function startLogin(): Promise<void> {
  const clientId = getClientId();
  if (!clientId) throw new Error('Keine Client-ID eingetragen.');
  const verifier = randomVerifier();
  sessionStorage.setItem(K_VERIFIER, verifier);
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    code_challenge_method: 'S256',
    code_challenge: await challengeFor(verifier),
    scope: SCOPES,
  });
  window.location.assign(`${AUTH_URL}?${params.toString()}`);
}

/** Nach der Rückkehr von Spotify: Code gegen Token tauschen. Gibt true zurück, wenn ein Login verarbeitet wurde. */
export async function handleRedirect(): Promise<boolean> {
  const url = new URL(window.location.href);
  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  if (!error && !code) return false;
  window.history.replaceState({}, '', redirectUri());
  if (error) throw new Error(`Spotify-Anmeldung abgebrochen: ${error}`);
  const verifier = sessionStorage.getItem(K_VERIFIER);
  const clientId = getClientId();
  if (!verifier || !clientId) throw new Error('Anmeldung unvollständig, bitte erneut versuchen.');
  sessionStorage.removeItem(K_VERIFIER);
  await requestToken({
    grant_type: 'authorization_code',
    code: code as string,
    redirect_uri: redirectUri(),
    client_id: clientId,
    code_verifier: verifier,
  });
  return true;
}

async function requestToken(body: Record<string, string>): Promise<Token> {
  const res = await withRetry(async () => {
    const r = await fetchWithTimeout(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
    if (r.status >= 500) throw new Error(`Spotify ${r.status}`);
    return r;
  }, 'Anmeldung erneuern');
  if (!res.ok) {
    // Nur abmelden, wenn Spotify die Anmeldung wirklich ablehnt – nicht bei Störungen oder Netzproblemen
    log('error', 'Anmeldung', `Token-Anfrage abgelehnt (${res.status})`);
    if (body.grant_type === 'refresh_token' && (res.status === 400 || res.status === 401)) { logout(); log('warn', 'Anmeldung', 'Abgemeldet – Spotify hat die Anmeldung abgelehnt'); }
    throw new Error(`Token-Anfrage fehlgeschlagen (${res.status}).`);
  }
  const data = (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number; scope?: string };
  const old = load<Token>(K_TOKEN);
  const token: Token = {
    access: data.access_token,
    refresh: data.refresh_token ?? old?.refresh ?? '',
    expiresAt: Date.now() + data.expires_in * 1000,
    scope: data.scope ?? old?.scope,
  };
  save(K_TOKEN, token);
  return token;
}

let refreshing: Promise<Token> | null = null;
/** Gültiges Zugriffstoken (für den Browser-Player). */
export function getAccessToken(): Promise<string> { return accessToken(); }

async function accessToken(force = false): Promise<string> {
  const token = load<Token>(K_TOKEN);
  if (!token) throw new Error('Nicht bei Spotify angemeldet.');
  if (!force && token.expiresAt - 60_000 > Date.now()) return token.access;
  const clientId = getClientId();
  if (!clientId || !token.refresh) { logout(); throw new Error('Sitzung abgelaufen, bitte neu anmelden.'); }
  refreshing ??= requestToken({ grant_type: 'refresh_token', refresh_token: token.refresh, client_id: clientId })
    .finally(() => { refreshing = null; });
  return (await refreshing).access;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch mit Zeitlimit: hängende Verbindungen (Handy im Funkloch) brechen nach 15 s ab. */
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 15_000): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctrl.signal }); } finally { clearTimeout(t); }
}

/** Vorübergehender Fehler (Netz weg, Zeitüberschreitung, Server-Störung)? Dann lohnt ein neuer Versuch. */
export function isTransient(e: unknown): boolean {
  const m = (e as Error)?.message ?? '';
  return e instanceof TypeError || (e as Error)?.name === 'AbortError' || /\b5\d\d\b|\b429\b|Failed to fetch|Load failed|NetworkError|network/i.test(m);
}

/** Verständliche Fehlermeldung für die Anzeige. */
export function friendlyError(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (/429|Too many requests/i.test(m)) return 'Spotify bremst gerade (zu viele Anfragen). Die App wartet kurz und holt alles automatisch nach.';
  if (/Spotify 5\d\d/.test(m) || (e as Error)?.name === 'AbortError' || /aborted/i.test(m)) {
    return 'Spotify antwortet gerade nicht (Störung bei Spotify, nicht dein Netz). Die App versucht es automatisch weiter.';
  }
  if (e instanceof TypeError || /Failed to fetch|Load failed|NetworkError/i.test(m)) {
    return 'Keine Verbindung – bitte Internet prüfen. Die App versucht es automatisch weiter.';
  }
  if (/Spotify 5\d\d/.test(m)) return 'Spotify antwortet gerade nicht (Störung bei Spotify). Die App versucht es automatisch weiter.';
  if (/Rhythmus-Dienst/.test(m)) return 'Der Rhythmus-Dienst ist gerade nicht erreichbar. Vorschläge kommen vorübergehend ohne Rhythmusdaten.';
  return m;
}

/** Verständliche Ursache fürs Protokoll: Spotify-Server, Zeitüberschreitung oder echtes Netzproblem. */
function cause(e: unknown): { area: string; text: string } {
  const m = (e as Error)?.message ?? String(e);
  const code = /Spotify (5\d\d)/.exec(m)?.[1];
  if (code) return { area: 'Spotify', text: `Spotify-Server meldet Fehler ${code} (Störung bei Spotify, nicht dein Netz)` };
  if ((e as Error)?.name === 'AbortError' || /aborted/i.test(m)) return { area: 'Spotify', text: 'Spotify hat 15 s lang nicht geantwortet' };
  return { area: 'Netz', text: `Keine Verbindung (${m})` };
}

/** Bis zu 3 Versuche bei vorübergehenden Fehlern (nach 1 s und 3 s). */
async function withRetry<T>(fn: () => Promise<T>, what = ''): Promise<T> {
  const waits = [1000, 3000];
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const c = cause(e);
      if (i >= waits.length || !isTransient(e)) {
        if (isTransient(e)) log('error', c.area, `${c.text}${what ? ` – ${what}` : ''}, aufgegeben nach ${i + 1} Versuchen`);
        throw e;
      }
      log('warn', c.area, `${c.text}${what ? ` – ${what}` : ''}, neuer Versuch in ${waits[i] / 1000} s`);
      await sleep(waits[i]);
    }
  }
}

// ---------- Spotify-Bremse (429 "Too many requests") ----------
let cooldownUntil = 0;
/** Wie lange Spotify noch bremst (ms), 0 = frei. */
export function rateLimited(): number { return Math.max(0, cooldownUntil - Date.now()); }
export class RateLimitError extends Error {
  constructor() { super('Spotify 429: Too many requests'); this.name = 'RateLimitError'; }
}
/** Unwichtige Abfragen (Status, Abgleich, Suche im Hintergrund): während der Bremse überspringen statt warten. */
export const LOW = { low: true } as const;
/** Hintergrundarbeit (kompletter Favoriten-Abgleich): wartet geduldig und nutzt nur Lücken im Budget,
 *  damit Abspielen, Status und Bewerten immer sofort Platz haben. */
export const BG = { bg: true } as const;
type Prio = { low?: boolean; bg?: boolean };

// ---------- Eigene Drosselung: Spotify soll nie eine Häufung sehen ----------
const BUDGET = { windowMs: 30_000, max: 30, lowMax: 20, bgMax: 8 }; // Start braucht kurz mehr, danach bleibt die App weit darunter
const sent: number[] = [];
let totalSent = 0;
function used(): number {
  const cut = Date.now() - BUDGET.windowMs;
  while (sent.length && sent[0] < cut) sent.shift();
  return sent.length;
}
/** Anzahl Spotify-Anfragen seit dem Start (für Tests/Diagnose). */
export function requestCount(): number { return totalSent; }
/** Platz im Budget abwarten bzw. (bei Unwichtigem) gleich aufgeben. */
async function takeBudget(p: Prio): Promise<void> {
  for (;;) {
    const n = used();
    const limit = p.bg ? BUDGET.bgMax : p.low ? BUDGET.lowMax : BUDGET.max;
    if (n < limit && !rateLimited()) { sent.push(Date.now()); totalSent++; return; }
    if (p.low) throw new RateLimitError();
    // warten, bis die älteste Anfrage aus dem Fenster fällt (Hintergrund: bis genug Luft ist)
    const idx = p.bg ? Math.max(0, n - BUDGET.bgMax) : 0;
    await sleep(Math.max(rateLimited() + 250, (sent[idx] ?? Date.now()) + BUDGET.windowMs - Date.now() + 50));
  }
}

/** Allgemeiner API-Aufruf mit Token-Erneuerung und Warten bei Ratenbegrenzung (429). */
export async function api<T>(path: string, init: RequestInit = {}, attempt = 0, opts: Prio = {}): Promise<T> {
  // Bremst Spotify gerade? Unwichtiges sofort auslassen, Wichtiges (Speichern, Abspielen) abwarten
  if (rateLimited()) {
    if (opts.low) throw new RateLimitError();
    await sleep(rateLimited() + 250);
  }
  await takeBudget(opts);
  const token = await accessToken();
  const what = `${init.method ?? 'GET'} ${path.replace(API, '').split('?')[0]}`;
  const res = await withRetry(async () => {
    const r = await fetchWithTimeout(path.startsWith('http') ? path : API + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    });
    if (r.status >= 500) throw new Error(`Spotify ${r.status}`);
    return r;
  }, what);
  if (res.status === 401 && attempt === 0) {
    await accessToken(true);
    return api<T>(path, init, attempt + 1, opts);
  }
  if (res.status === 429) {
    // Spotify nennt die Wartezeit; alle Anfragen der App pausieren so lange
    const wait = Math.max(2, Number(res.headers.get('Retry-After') ?? '5') || 5);
    cooldownUntil = Math.max(cooldownUntil, Date.now() + wait * 1000);
    log('warn', 'Spotify', `Spotify bremst (429), Wartezeit ${wait} s – ${init.method ?? 'GET'} ${path.replace(API, '').split('?')[0]} (Anfragen der letzten 30 s: ${used()})`);
    if (opts.low || attempt >= 5) throw new RateLimitError();
    return api<T>(path, init, attempt + 1, opts); // wartet oben die Bremse ab, dann neuer Versuch
  }
  if (!res.ok) {
    let msg = '';
    try { msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? ''; } catch { /* kein JSON */ }
    log(res.status === 404 || res.status === 403 ? 'warn' : 'error', 'Spotify', `${init.method ?? 'GET'} ${path.replace(API, '').split('?')[0]} → ${res.status}${msg ? ` (${msg})` : ''}`);
    throw new Error(`Spotify ${res.status}${msg ? `: ${msg}` : ''}`);
  }
  // Spotify antwortet auf Player-Befehle teils mit leerem Body, teils mit kurzem Text (kein JSON) – beides ist Erfolg
  const text = await res.text();
  if (!text) return null as T;
  try { return JSON.parse(text) as T; } catch { return null as T; }
}

// ---------- Endpunkte ----------
export async function getMe(): Promise<{ id: string; display_name?: string; product?: string }> {
  return api('/me');
}

/** Suche. Seit Februar 2026 liefert Spotify höchstens 10 Treffer pro Anfrage. */
export async function searchTracks(q: string, offset = 0, limit = 10, low = false): Promise<SpotifyTrack[]> {
  const params = new URLSearchParams({ q, type: 'track', limit: String(Math.min(10, limit)), offset: String(offset) });
  const data = await api<{ tracks?: { items: (SpotifyTrack | null)[] } }>(`/search?${params.toString()}`, {}, 0, low ? LOW : {});
  return (data.tracks?.items ?? []).filter((t): t is SpotifyTrack => !!t && !!t.id);
}

export async function getTrack(id: string): Promise<SpotifyTrack> {
  return api(`/tracks/${id}`);
}

interface PlaylistSummary { id: string; name: string; owner?: { id: string }; snapshot_id?: string; items?: { total?: number }; tracks?: { total?: number } }

// ---------- Playlists mit Zwischenspeicher ----------
// Große Playlists (z. B. 1000+ abgelehnte Titel) nicht bei jedem Start/Abgleich komplett laden:
// Spotify nennt für jede Playlist eine "snapshot_id", die sich nur bei Änderungen ändert.
// Gleich → gespeicherte Liste nutzen (0 Anfragen). Nur hinten etwas dazu → nur das Neue laden.
type CachedEntry = [id: string, name: string, artists: string, image: string, durationMs: number, addedAt: number];
interface PlCache { snap: string; items: CachedEntry[]; savedAt: number }
const plKey = (id: string) => `rz.plc.${id}`;
const RELOAD_EVERY = 24 * 3600_000; // spätestens einmal am Tag komplett neu laden (Sicherheitsnetz)

function toCached(e: PlaylistEntry): CachedEntry {
  const t = e.track;
  const imgs = (t.album?.images ?? []).slice().sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  const img = (imgs.find((i) => (i.width ?? 300) >= 200) ?? imgs[0])?.url ?? '';
  return [t.id, t.name, t.artists.map((a) => a.name).join(', '), img, t.duration_ms ?? 0, e.addedAt];
}
function fromCached(c: CachedEntry): PlaylistEntry {
  const [id, name, artists, image, durationMs, addedAt] = c;
  return {
    track: { id, name, uri: `spotify:track:${id}`, duration_ms: durationMs || undefined,
      artists: artists ? artists.split(', ').map((n) => ({ name: n })) : [],
      album: { name: '', images: image ? [{ url: image } as SpotifyImage] : [] } },
    addedAt,
  };
}
function readPl(id: string): PlCache | null { return load<PlCache>(plKey(id)); }
function writePl(id: string, snap: string, entries: PlaylistEntry[] | CachedEntry[], savedAt = Date.now()): void {
  const items = (entries as (PlaylistEntry | CachedEntry)[]).map((e) => (Array.isArray(e) ? e : toCached(e)));
  save(plKey(id), { snap, items, savedAt } satisfies PlCache);
}

/** Gespeicherte Einträge einer Playlist sofort (ohne Anfrage), oder null. */
export function cachedPlaylistEntries(playlistId: string): PlaylistEntry[] | null {
  const c = readPl(playlistId);
  return c ? c.items.map(fromCached) : null;
}

/** Stand (snapshot_id, Anzahl) der eigenen Playlists – eine Anfrage, kurz zwischengespeichert. */
let snapsMemo: { at: number; data: Record<string, { snap: string; total?: number }> } | null = null;
let snapsInflight: Promise<Record<string, { snap: string; total?: number }>> | null = null;
async function playlistSnapshots(wanted: string[], low: boolean): Promise<Record<string, { snap: string; total?: number }>> {
  if (snapsMemo && Date.now() - snapsMemo.at < 20_000 && wanted.every((id) => snapsMemo!.data[id])) return snapsMemo.data;
  if (snapsInflight) { const d = await snapsInflight.catch(() => null); if (d && wanted.every((id) => d[id])) return d; }
  snapsInflight = fetchSnapshots(wanted, low);
  try { return await snapsInflight; } finally { snapsInflight = null; }
}
async function fetchSnapshots(wanted: string[], low: boolean): Promise<Record<string, { snap: string; total?: number }>> {
  const data: Record<string, { snap: string; total?: number }> = {};
  let next: string | null = '/me/playlists?limit=50';
  while (next && !wanted.every((id) => data[id])) {
    const page: { items: (PlaylistSummary | null)[]; next: string | null } = await api(next, {}, 0, low ? LOW : {});
    for (const p of page.items) if (p?.id && p.snapshot_id) data[p.id] = { snap: p.snapshot_id, total: p.items?.total ?? p.tracks?.total };
    next = page.next;
  }
  snapsMemo = { at: Date.now(), data };
  return data;
}

async function loadPlaylistPages(playlistId: string, offset: number, low: boolean): Promise<PlaylistEntry[]> {
  const out: PlaylistEntry[] = [];
  let next: string | null = `/playlists/${playlistId}/items?limit=50&offset=${offset}`;
  while (next) {
    const page: { items: { added_at?: string; item?: SpotifyTrack | null; track?: SpotifyTrack | null }[]; next: string | null } =
      await api(next, {}, 0, low ? LOW : {});
    for (const e of page.items) {
      const t = e.item ?? e.track;
      if (t && t.id && (t as { type?: string }).type !== 'episode') {
        out.push({ track: t, addedAt: e.added_at ? Date.parse(e.added_at) : Date.now() });
      }
    }
    next = page.next;
  }
  return out;
}

/**
 * Alle Titel einer eigenen Playlist samt Hinzufügedatum (neuer Endpunkt /items).
 * Nutzt den Zwischenspeicher, wenn sich die Playlist seit dem letzten Mal nicht geändert hat.
 */
export async function getPlaylistEntries(playlistId: string, low = false): Promise<PlaylistEntry[]> {
  const cache = readPl(playlistId);
  let remote: { snap: string; total?: number } | undefined;
  try { remote = (await playlistSnapshots([playlistId], low))[playlistId]; } catch (e) {
    if (cache) return cache.items.map(fromCached); // Stand unbekannt → gespeicherte Liste
    throw e;
  }
  const fresh = cache && Date.now() - cache.savedAt < RELOAD_EVERY;
  // Unverändert (gleicher Stand und gleiche Anzahl – letzteres erkennt Änderungen anderer Geräte,
  // die vor unserer eigenen Änderung passiert sind) → gespeicherte Liste, keine weitere Anfrage
  if (cache && remote && fresh && cache.snap === remote.snap && (remote.total === undefined || remote.total === cache.items.length)) {
    return cache.items.map(fromCached);
  }
  // Nur hinten etwas dazugekommen? Ab dem letzten bekannten Titel nachladen
  if (cache && remote && fresh && remote.total !== undefined && cache.items.length && remote.total > cache.items.length) {
    const tail = await loadPlaylistPages(playlistId, cache.items.length - 1, low);
    if (tail.length && tail[0].track.id === cache.items[cache.items.length - 1][0]) {
      const items = [...cache.items, ...tail.slice(1).map(toCached)];
      writePl(playlistId, remote.snap, items, cache.savedAt);
      return items.map(fromCached);
    }
  }
  const all = await loadPlaylistPages(playlistId, 0, low);
  writePl(playlistId, remote?.snap ?? '', all);
  return all;
}

/** Eigene Änderung im Zwischenspeicher nachziehen (spart das Neuladen der ganzen Playlist). */
function patchCache(playlistId: string, snap: string | undefined, fn: (items: CachedEntry[]) => CachedEntry[]): void {
  const c = readPl(playlistId);
  if (!c) return;
  // Nur wenn unser Stand aktuell war; sonst beim nächsten Abgleich normal neu laden
  writePl(playlistId, snap ?? '', fn(c.items), c.savedAt);
  snapsMemo = null;
}
let trackResolver: (uri: string) => SpotifyTrack | undefined = () => undefined;
/** Liefert Titeldaten zu einer URI (für den Zwischenspeicher beim Hinzufügen). */
export function setTrackResolver(fn: (uri: string) => SpotifyTrack | undefined): void { trackResolver = fn; }

export async function addToPlaylist(playlistId: string, uris: string[]): Promise<void> {
  if (!uris.length) return;
  const r = await api<{ snapshot_id?: string } | null>(`/playlists/${playlistId}/items`, { method: 'POST', body: JSON.stringify({ uris }) });
  const now = Date.now();
  const add = uris.map((u) => trackResolver(u) ?? { id: u.split(':')[2], name: '', uri: u, artists: [] });
  patchCache(playlistId, r?.snapshot_id, (items) => [...items, ...add.map((t) => toCached({ track: t, addedAt: now }))]);
}

export async function removeFromPlaylist(playlistId: string, uris: string[]): Promise<void> {
  if (!uris.length) return;
  const r = await api<{ snapshot_id?: string } | null>(`/playlists/${playlistId}/items`, {
    method: 'DELETE',
    body: JSON.stringify({ items: uris.map((uri) => ({ uri })) }),
  });
  const ids = new Set(uris.map((u) => u.split(':')[2]));
  patchCache(playlistId, r?.snapshot_id, (items) => items.filter((c) => !ids.has(c[0])));
}

// ---------- Lieblingssongs (Bibliothek) ----------

type SavedPage = { items: { added_at?: string; track?: SpotifyTrack | null; item?: SpotifyTrack | null }[]; next: string | null; total?: number };

function toEntries(page: SavedPage): PlaylistEntry[] {
  const out: PlaylistEntry[] = [];
  for (const e of page.items) {
    const t = e.track ?? e.item;
    if (t && t.id) out.push({ track: t, addedAt: e.added_at ? Date.parse(e.added_at) : 0 });
  }
  return out;
}

/** Eine Seite Lieblingssongs (neueste zuerst). */
export async function getSavedTracksPage(offset = 0, limit = 50, low: boolean | 'bg' = false): Promise<{ entries: PlaylistEntry[]; total: number }> {
  const page = await api<SavedPage>(`/me/tracks?limit=${limit}&offset=${offset}`, {}, 0, low === 'bg' ? BG : low ? LOW : {});
  return { entries: toEntries(page), total: page.total ?? page.items.length };
}

/**
 * Alle Lieblingssongs, neueste zuerst. Nach der ersten Seite werden die übrigen
 * mehrere gleichzeitig geladen (deutlich schneller bei vielen Favoriten).
 */
export async function getSavedTracks(onProgress?: (done: number, total: number) => void): Promise<PlaylistEntry[]> {
  const first = await getSavedTracksPage(0);
  const pages: PlaylistEntry[][] = [first.entries];
  let done = first.entries.length;
  onProgress?.(done, first.total);
  const offsets: number[] = [];
  for (let off = 50; off < first.total; off += 50) offsets.push(off);
  const PARALLEL = 4;
  for (let i = 0; i < offsets.length; i += PARALLEL) {
    const batch = await Promise.all(offsets.slice(i, i + PARALLEL).map((off) => getSavedTracksPage(off).then((r) => r.entries)));
    for (const b of batch) { pages.push(b); done += b.length; }
    onProgress?.(done, first.total);
  }
  const seen = new Set<string>();
  return pages.flat().filter((e) => (seen.has(e.track.id) ? false : (seen.add(e.track.id), true)));
}

/** Mehrere eigene Playlists in einem Durchgang suchen (Name → ID). */
export async function findPlaylists(names: string[], meId: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  let next: string | null = '/me/playlists?limit=50';
  while (next && Object.keys(found).length < names.length) {
    const page: { items: (PlaylistSummary | null)[]; next: string | null } = await api(next);
    for (const p of page.items) {
      if (p && names.includes(p.name) && !found[p.name] && (!p.owner || p.owner.id === meId)) found[p.name] = p.id;
    }
    next = page.next;
  }
  return found;
}

export async function createPlaylist(name: string, description: string): Promise<string> {
  const created = await api<{ id: string }>('/me/playlists', {
    method: 'POST',
    body: JSON.stringify({ name, description, public: false }),
  });
  return created.id;
}

/** Als Lieblingssong speichern (neuer Endpunkt PUT /me/library mit URIs, seit Feb. 2026). */
export async function saveToLibrary(uris: string[]): Promise<void> {
  for (let i = 0; i < uris.length; i += 40) {
    const qs = encodeURIComponent(uris.slice(i, i + 40).join(','));
    await api(`/me/library?uris=${qs}`, { method: 'PUT' });
  }
}

export async function removeFromLibrary(uris: string[]): Promise<void> {
  for (let i = 0; i < uris.length; i += 40) {
    const qs = encodeURIComponent(uris.slice(i, i + 40).join(','));
    await api(`/me/library?uris=${qs}`, { method: 'DELETE' });
  }
}

/** Sind diese Titel in den Lieblingssongs? (GET /me/library/contains mit URIs, seit Feb. 2026) */
export async function libraryContains(uris: string[]): Promise<boolean[]> {
  if (!uris.length) return [];
  const r = await api<boolean[] | null>(`/me/library/contains?uris=${encodeURIComponent(uris.join(','))}`);
  return Array.isArray(r) ? r : uris.map(() => false);
}
