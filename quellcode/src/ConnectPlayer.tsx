import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import * as cn from './connect';
import * as sp from './spotify';
import type { Device, PlayerState } from './connect';
import { formatTime } from './embed';
import Player from './Player';

/**
 * Spielt ganze Titel über Spotify Connect (Premium).
 * Am PC wird dieser Browser selbst zum Abspielgerät, am Handy wird die Spotify-App ferngesteuert.
 * Ohne erreichbares Gerät: 30-Sekunden-Vorschau als Notlösung.
 */
export default function ConnectPlayer({ trackId, autoplay, durationMs, title, artists, image, getUpcoming, onExternalTrack, onEnded, favorite, onToggleFavorite, below, positionRef, startAtMs }: {
  trackId: string; autoplay: boolean; durationMs?: number; title?: string; artists?: string; image?: string;
  /** IDs der nächsten Vorschläge – gehen als Liste an Spotify, damit ⏭ (auch im Sperrbildschirm) weiterführt */
  getUpcoming?: () => string[];
  /** Spotify spielt von selbst einen der nächsten Vorschläge (⏭ gedrückt oder Titel zu Ende) */
  onExternalTrack?: (id: string, endedNaturally: boolean) => void;
  /** Titel ist zu Ende gelaufen und Spotify spielt nicht von selbst den nächsten Vorschlag */
  onEnded?: () => void;
  /** Als Lieblingssong gespeichert? ♥-Knopf speichert, ohne den Titel zu wechseln */
  favorite?: boolean;
  onToggleFavorite?: () => void;
  /** Zeile unter dem Titel (Künstler markieren) */
  below?: ReactNode;
  /** Aktuelle Position (für "Zurück"), wird laufend aktualisiert */
  positionRef?: MutableRefObject<number>;
  /** Beim automatischen Start an dieser Stelle beginnen (z. B. nach "Zurück") */
  startAtMs?: number;
}) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [device, setDevice] = useState<Device | null>(null);
  const [searching, setSearching] = useState(true);
  const [state, setState] = useState<PlayerState | null>(null);
  const [msg, setMsg] = useState('');
  const [info, setInfo] = useState(''); // kurze Hinweise (z. B. "Verbindung war weg – weiter bei 2:31")
  const expectPlaying = useRef(false);  // sollte gerade Musik laufen? (false nach eigener Pause)
  const recoverTries = useRef(0);
  const lastCmdAt = useRef(0);            // Zeitpunkt des letzten Befehls (Start, Vorspulen, Weiter)
  const [dragging, setDragging] = useState<number | null>(null);
  const [, setTick] = useState(0);
  const deviceRef = useRef<Device | null>(null);
  deviceRef.current = device;
  const handledTrack = useRef('');
  // Für die Erkennung, ob wirklich abgespielt wird
  const prevPoll = useRef<PlayerState | null>(null);
  const moving = useRef(false);          // hat Spotify echten Fortschritt gemeldet?
  const startedAt = useRef(0);           // Zeitpunkt unseres letzten Startbefehls
  const alias = useRef(new Map<string, string>()); // Spotify ersetzt manchmal die Titel-ID (Ländervarianten)
  const [stalled, setStalled] = useState(false);
  const trackRef = useRef(trackId);
  trackRef.current = trackId;
  const sentList = useRef<string[]>([]);      // zuletzt an Spotify geschickte Liste
  const known = useRef(new Set<string>());    // alle Titel, die wir schon gezeigt/geschickt haben
  const prevTrack = useRef('');               // Titel vor dem aktuellen Start
  const resent = useRef(false);               // Startbefehl schon einmal wiederholt?
  const externalTo = useRef('');              // Titel, zu dem Spotify selbst gesprungen ist
  const onExternalRef = useRef(onExternalTrack);
  onExternalRef.current = onExternalTrack;
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const endedFor = useRef('');
  const durationRef = useRef(durationMs);
  durationRef.current = durationMs;
  known.current.add(trackId);

  const refreshDevices = useCallback(async () => {
    setSearching(true);
    try {
      const list = await cn.getDevices();
      setDevices(list);
      // Ohne eigene Auswahl jedes Mal das beste Gerät nehmen (z. B. sobald der Browser-Player bereit ist)
      const userChosen = cn.savedDeviceId();
      const keep = userChosen && deviceRef.current?.id === userChosen ? list.find((d) => d.id === userChosen) : undefined;
      setDevice(keep ?? cn.chooseDevice(list));
      setMsg('');
    } catch (e) {
      setMsg(cn.explain(e));
      // Gerätesuche später nochmal (z. B. wenn Spotify kurz gebremst hat)
      setTimeout(() => { if (!deviceRef.current) void refreshRef.current(); }, Math.max(5000, sp.rateLimited() + 1000));
    } finally { setSearching(false); }
  }, []);
  const refreshRef = useRef(refreshDevices);
  refreshRef.current = refreshDevices;

  /** Zustand verarbeiten – aus einer Abfrage (Handy/andere Geräte) oder direkt vom Browser-Player (PC). */
  const handle = useCallback((st: PlayerState | null, fromBrowser: boolean) => {
    const want = trackRef.current;
    // Kurz nach Vorspulen/Start meldet Spotify am Handy oft "pausiert", während es puffert → als spielend behandeln
    if (st && !fromBrowser && !st.isPlaying && expectPlaying.current && Date.now() - lastCmdAt.current < 8000
      && (st.trackId === want || st.trackId === alias.current.get(want))) {
      st = { ...st, isPlaying: true };
    }
    const now = Date.now();
    const sinceStart = now - startedAt.current;
    const dev = deviceRef.current;
    const ours = !!st && !!dev && st.deviceId === dev.id;

    // Ländervariante: Spotify spielt denselben Titel unter anderer ID. Nur direkt nach unserem Start,
    // nur für unbekannte IDs mit passender Länge – sonst würde der alte, noch laufende Titel verwechselt.
    const dur = durationRef.current;
    if (st?.trackId && st.trackId !== want && startedAt.current && sinceStart < 15_000 && ours
      && !known.current.has(st.trackId) && st.positionMs < sinceStart + 2000
      && (!dur || !st.durationMs || Math.abs(st.durationMs - dur) < 4000)) {
      alias.current.set(want, st.trackId);
    }
    const mine = !!st?.trackId && (st.trackId === want || st.trackId === alias.current.get(want));

    const prev = prevPoll.current;
    if (fromBrowser && st) moving.current = st.isPlaying;
    // Titel zu Ende? (steht am Ende still, steht wieder bei 0 oder Spotify spielt danach etwas Fremdes)
    const prevMine = !!prev?.trackId && (prev.trackId === want || prev.trackId === alias.current.get(want));
    const posNow = (p: PlayerState) => p.positionMs + (p.isPlaying ? Date.now() - p.at : 0);
    const nearEnd = (p: PlayerState | null) => !!p && p.durationMs > 0 && posNow(p) >= p.durationMs - 8000;
    const endedNow =
      (mine && !st!.isPlaying && st!.durationMs > 0 && st!.positionMs >= st!.durationMs - 4000)
      || (mine && !st!.isPlaying && prevMine && prev!.isPlaying && nearEnd(prev))
      || (!mine && prevMine && prev!.isPlaying && nearEnd(prev) && (!st?.trackId || sentList.current.indexOf(st.trackId) < 0));
    if (endedNow && endedFor.current !== want && !startedAt.current) {
      endedFor.current = want;
      prevPoll.current = st;
      setState(st);
      onEndedRef.current?.();
      return;
    }
    if (fromBrowser) { /* schon gesetzt */ } else if (st && prev && st.trackId === prev.trackId && st.isPlaying) {
      // Zwei Abfragen kurz hintereinander zeigen kaum Fortschritt – dann bisherige Einschätzung behalten
      const dt = st.at - prev.at;
      if (dt >= 2500) moving.current = st.positionMs > prev.positionMs + 300;
      else if (st.positionMs > prev.positionMs || st.positionMs > 1500) moving.current = true;
    } else if (st && !st.isPlaying) {
      moving.current = false;
    } else if (st && st.isPlaying && st.positionMs > 1500) {
      moving.current = true;
    }
    prevPoll.current = st;
    setState(st);

    if (st?.trackId && ours && !mine) {
      const idx = sentList.current.indexOf(st.trackId);
      const wantIdx = sentList.current.indexOf(want);
      // Spotify ist in unserer Liste weitergesprungen (⏭ oder Titelende) → App folgt
      if (idx > 0 && idx > wantIdx && (!startedAt.current || sinceStart > 3000)) {
        externalTo.current = st.trackId;
        // War der vorige Titel fast zu Ende? Dann lief er aus (unbewertet), sonst wurde mit ⏭ übersprungen
        const endedNaturally = !!prev && prev.trackId === want && prev.durationMs > 0 && prev.positionMs + (prev.isPlaying ? Date.now() - prev.at : 0) >= prev.durationMs - 10_000;
        onExternalRef.current?.(st.trackId, endedNaturally);
        return;
      }
      // Nach unserem Start läuft noch/wieder der alte oder ein fremder Titel → Startbefehl einmal wiederholen
      if (startedAt.current && sinceStart > 2500 && sinceStart < 10_000 && !resent.current && idx < 0) {
        resent.current = true;
        const list = sentList.current.length ? sentList.current : [want];
        void cn.playTrack(dev!.id, list[0], 0, list.slice(1)).catch(() => undefined);
        setTimeout(() => { if (usesBrowser()) handle(cn.lastBrowserPlayerState(), true); else void pollRef.current(true); }, 3500);
        return;
      }
    }

    // Hängt der Start? (Gerät meldet keinen Fortschritt)
    if (startedAt.current && sinceStart > 6500 && sinceStart < 60_000) {
      const ok = mine && st!.isPlaying && (moving.current || st!.positionMs > 1500);
      setStalled(!ok && (!st?.trackId || mine || st.trackId === prevTrack.current || !st.isPlaying));
      if (ok) startedAt.current = 0; // läuft – Prüfung beenden
    }
  }, []);

  /** Bei Spotify nachfragen. Am PC mit Browser-Player meist unnötig (der meldet sich selbst). */
  const inflight = useRef<Promise<void> | null>(null);
  const lastPollAt = useRef(0);
  const poll = useCallback(async (important = false) => {
    // Doppelte Abfragen vermeiden: läuft schon eine oder kam gerade eine Antwort → keine neue
    // (nur bei Routine-Abfragen; wichtige Prüfungen nach Befehlen laufen immer)
    if (!important) {
      if (inflight.current) return inflight.current;
      if (Date.now() - lastPollAt.current < 2000) return;
    } else if (inflight.current) await inflight.current.catch(() => undefined);
    inflight.current = (async () => {
      let st: PlayerState | null;
      try { st = await cn.getState(important); } catch { return; }
      lastPollAt.current = Date.now();
      handle(st, false);
    })();
    try { await inflight.current; } finally { inflight.current = null; }
  }, [handle]);
  // Browser-Player-Ereignisse direkt verarbeiten (keine Spotify-Anfrage nötig)
  useEffect(() => cn.onBrowserState((st) => {
    if (deviceRef.current?.isBrowser) handle(st, true);
  }), [handle]);
  const pollRef = useRef(poll);
  pollRef.current = poll;

  // Start: Geräte suchen, am PC zusätzlich den Browser als Gerät anmelden
  useEffect(() => {
    void refreshDevices();
    cn.startBrowserDevice()
      .then(() => setTimeout(() => void refreshDevices(), 800))
      .catch(() => undefined);
  }, [refreshDevices]);

  // Status so selten wie möglich abfragen (Spotify sperrt sonst mit "429 Too many requests"):
  // - PC mit Browser-Player: der meldet sich selbst → keine Abfragen, nur alle 5 Minuten eine Kontrolle
  // - Handy/andere Geräte: läuft ein Titel → alle 15 s (App offen) und gezielt zum Titelende; Pause → alle 2 Minuten
  const stateRef = useRef<PlayerState | null>(null);
  stateRef.current = state;
  const usesBrowser = () => !!deviceRef.current?.isBrowser && deviceRef.current.id === cn.browserDevice();
  useEffect(() => {
    let timer = 0;
    let stopped = false;
    let lastApiPoll = Date.now();
    const nextDelay = () => {
      const rl = sp.rateLimited();
      if (rl) return rl + 1000;
      const st = stateRef.current;
      const browser = usesBrowser();
      if (startedAt.current) return 4000; // Start wird noch geprüft
      if (st?.isPlaying && st.durationMs > 0) {
        const left = st.durationMs - (st.positionMs + (Date.now() - st.at));
        if (left < 15_000) return Math.max(2000, left + 2000); // genau zum Titelende nachsehen
        if (browser) return left - 10_000;
        // App offen: alle 15 s (⏭ in Spotify fällt schnell auf), im Hintergrund selten
        return Math.min(document.visibilityState === 'visible' ? 15_000 : 60_000, left - 10_000);
      }
      if (st?.isPlaying) return 15_000;
      // Pause gemeldet, aber nicht von dir (z. B. Spotify puffert kurz nach dem Vorspulen):
      // bald nachsehen statt 2 Minuten zu warten
      if (expectPlaying.current && !browser) return Date.now() - lastCmdAt.current < 30_000 ? 3000 : 15_000;
      return browser ? 300_000 : 120_000;
    };
    const loop = async () => {
      if (stopped) return;
      if (usesBrowser() && Date.now() - lastApiPoll < 300_000) {
        handle(cn.lastBrowserPlayerState(), true); // lokal prüfen, ohne Spotify zu fragen
      } else {
        lastApiPoll = Date.now();
        await poll();
      }
      if (!stopped) timer = window.setTimeout(() => void loop(), nextDelay());
    };
    timer = window.setTimeout(() => void loop(), 5000);
    const t = setInterval(() => setTick((x) => x + 1), 500);
    // Zurück in der App (z. B. nach ⏭ im Sperrbildschirm): nachsehen, was läuft – höchstens alle 15 s
    let lastVisible = 0;
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || sp.rateLimited() || Date.now() - lastVisible < 15_000) return;
      lastVisible = Date.now();
      if (usesBrowser()) handle(cn.lastBrowserPlayerState(), true);
      else void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearTimeout(timer); clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [poll, handle]); // eslint-disable-line react-hooks/exhaustive-deps

  const cmdSeq = useRef(0);
  const run = async (fn: () => Promise<void>, optimistic?: Partial<PlayerState>, retry = true, mustSucceed = false) => {
    const d = deviceRef.current;
    if (!d) return;
    const seq = ++cmdSeq.current;
    lastCmdAt.current = Date.now();
    setMsg('');
    if (optimistic) setState((s) => ({ positionMs: 0, durationMs: durationMs ?? 0, isPlaying: true, ...s, ...optimistic, at: Date.now() }));
    // Nach einem Befehl kurz prüfen, ob er gewirkt hat (Browser-Player: lokal, sonst 2 Abfragen)
    const pollSoon = () => {
      if (usesBrowser()) { for (const ms of [2000, 7000]) setTimeout(() => handle(cn.lastBrowserPlayerState(), true), ms); }
      else for (const ms of [2500, 7000, 15_000]) setTimeout(() => void poll(true), ms); // prüfen, ob der Befehl wirkte
    };
    try {
      await fn();
      // Nach einem Befehl öfter nachsehen, damit ein hängender Start schnell auffällt
      pollSoon();
    } catch (e) {
      if (cn.isRestriction(e)) {
        // Befehl passte nicht zum tatsächlichen Zustand: echten Stand holen, einmal still wiederholen
        await poll();
        // Nur wiederholen, wenn inzwischen kein neuerer Befehl (z. B. Vorspulen) kam
        if (retry) {
          await new Promise((r) => setTimeout(r, 700));
          if (seq !== cmdSeq.current) return;
          try { await fn(); pollSoon(); return; } catch (e2) {
            if (cn.isRestriction(e2) && !mustSucceed) { void poll(); return; } // Zustand passt schon – nichts melden
            setMsg(cn.explain(e2)); return;
          }
        }
        return;
      }
      // Gerät nicht gefunden (Spotify-App am Handy war eingeschlafen): Geräte neu holen, einmal wiederholen
      if (retry && /404/.test((e as Error)?.message ?? '')) {
        try {
          const list = await cn.getDevices();
          setDevices(list);
          const again = list.find((x) => x.id === d.id) ?? cn.chooseDevice(list);
          if (again) {
            if (again.id !== d.id) { setDevice(again); deviceRef.current = again; }
            cn.diag(`Gerät war nicht erreichbar – neuer Versuch auf ${again.name}`);
            await new Promise((r) => setTimeout(r, 800));
            if (seq !== cmdSeq.current) return;
            await fn();
            pollSoon();
            return;
          }
        } catch { /* unten melden */ }
      }
      setMsg(cn.explain(e));
      void poll();
    }
  };

  const start = (positionMs = 0, d = deviceRef.current) => {
    if (!d) return;
    const cur = prevPoll.current?.trackId ?? state?.trackId ?? '';
    if (cur && cur !== trackId) prevTrack.current = cur;
    startedAt.current = Date.now();
    resent.current = false;
    moving.current = false;
    prevPoll.current = null;
    setStalled(false);
    expectPlaying.current = true;
    const next = getUpcoming?.() ?? [];
    sentList.current = [trackId, ...next.filter((id) => id !== trackId)].slice(0, 30);
    sentList.current.forEach((id) => known.current.add(id));
    void run(() => cn.playTrack(d.id, trackId, positionMs, sentList.current.slice(1)), {
      trackId, positionMs, durationMs: durationMs ?? 0, isPlaying: true, deviceId: d.id,
    }, true, true);
  };

  // Neuer Vorschlag → automatisch abspielen (nach Ja/Nein/Später)
  useEffect(() => {
    if (handledTrack.current === trackId || !device) return;
    handledTrack.current = trackId;
    setDragging(null);
    recoverTries.current = 0;
    if (externalTo.current === trackId) {
      // Spotify spielt diesen Titel schon (⏭ / Titelende) – nicht neu starten
      externalTo.current = '';
      startedAt.current = 0;
      setStalled(false);
      return;
    }
    if (autoplay) start(startAtMs ?? 0);
  }, [trackId, autoplay, device]); // eslint-disable-line react-hooks/exhaustive-deps

  const isThis = !!state?.trackId && (state.trackId === trackId || state.trackId === alias.current.get(trackId));
  const otherPlaying = !!state?.isPlaying && !!state.trackId && !isThis && state.deviceId === device?.id && !stalled;
  const dur = isThis && state?.durationMs ? state.durationMs : durationMs ?? 0;
  // Nur hochzählen, wenn Spotify echten Fortschritt bestätigt hat – sonst springt die Anzeige zurück
  const advancing = !!state?.isPlaying && moving.current;
  const livePos = isThis && state ? Math.min(dur || Infinity, state.positionMs + (advancing ? Date.now() - state.at : 0)) : 0;
  const shown = dragging ?? livePos;
  if (positionRef && isThis) positionRef.current = livePos;
  const playing = isThis && !!state?.isPlaying;

  const seekTo = (ms: number) => {
    const target = Math.max(0, dur ? Math.min(ms, dur - 1500) : ms);
    const d = deviceRef.current;
    if (!d) return;
    if (!isThis) { start(target); return; }
    void run(() => cn.seek(d.id, target), { positionMs: target });
  };
  const toggle = async () => {
    cn.unlockBrowserAudio();
    const d = deviceRef.current;
    if (!d) return;
    if (!isThis) { start(0); return; }
    // Vor Pause/Weiter den echten Zustand prüfen (Browser-Player: direkt, ohne Spotify-Anfrage)
    let fresh: PlayerState | null = null;
    if (usesBrowser()) fresh = await cn.browserCurrentState();
    else { try { fresh = await cn.getState(true); } catch { /* dann mit bekanntem Stand */ } }
    const nowPlaying = fresh ? fresh.isPlaying && fresh.deviceId === d.id : playing;
    const pos = fresh ? fresh.positionMs : livePos;
    if (fresh && !(fresh.trackId === trackId || fresh.trackId === alias.current.get(trackId))) { start(0); return; }
    // Anzeige war veraltet (z. B. ▶, obwohl Spotify spielt): nur Anzeige richtigstellen, nichts umschalten
    if (fresh && nowPlaying !== playing) {
      expectPlaying.current = nowPlaying;
      moving.current = nowPlaying;
      prevPoll.current = fresh;
      setState(fresh);
      return;
    }
    if (nowPlaying) {
      expectPlaying.current = false; // eigene Pause → Wächter nicht eingreifen lassen
      void run(() => cn.pause(d.id), { isPlaying: false, positionMs: pos });
    } else {
      expectPlaying.current = true;
      if (usesBrowser() && !fresh) start(pos); // Browser-Player hat den Titel verloren → neu starten
      else void run(() => cn.resume(d.id), { isPlaying: true, positionMs: pos });
    }
  };

  // ---------- Wächter: stoppt die Musik unerwartet, wird sie fortgesetzt ----------
  const lastGood = useRef<PlayerState | null>(null);
  const recover = useCallback(async (why: string) => {
    const d = deviceRef.current;
    const want = trackRef.current;
    if (!d || !expectPlaying.current) return;
    if (recoverTries.current >= 3) {
      cn.diag(`Fortsetzen aufgegeben (${why})`);
      setInfo('Der Browser-Player hakt gerade. Tipp auf ▶ oder wähle oben das Spotify-Programm als Gerät.');
      expectPlaying.current = false;
      return;
    }
    recoverTries.current++;
    // Eine Abfrage: spielt Spotify vielleicht absichtlich woanders (z. B. am Handy gestartet)?
    let st: PlayerState | null = null;
    try { st = await cn.getState(true); } catch { /* weiter mit Fortsetzen */ }
    if (st?.isPlaying && st.deviceId && st.deviceId !== d.id) {
      cn.diag(`Spotify spielt jetzt auf anderem Gerät – App folgt (${why})`);
      expectPlaying.current = false;
      try {
        const list = await cn.getDevices();
        setDevices(list);
        const other = list.find((x) => x.id === st!.deviceId);
        if (other) { setDevice(other); setInfo(`Spotify spielt jetzt auf „${other.name}“ – die App steuert dort weiter.`); }
      } catch { /* egal */ }
      return;
    }
    if (!cn.isBrowserReady()) { cn.reconnectBrowser(why); return; } // Fortsetzen passiert, sobald er wieder bereit ist
    const g = lastGood.current;
    const pos = g && (g.trackId === want || g.trackId === alias.current.get(want))
      ? Math.min(g.positionMs + (g.isPlaying ? Date.now() - g.at : 0), (g.durationMs || Infinity) - 3000)
      : (st?.trackId === want ? st!.positionMs : 0);
    cn.diag(`Wiedergabe gestoppt (${why}) – fortgesetzt bei ${formatTime(pos)}`);
    setInfo(`↻ Wiedergabe war unterbrochen – weiter bei ${formatTime(pos)}.`);
    setTimeout(() => setInfo(''), 8000);
    start(Math.max(0, pos));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const recoverRef = useRef(recover);
  recoverRef.current = recover;

  // Alle 8 s den Browser-Player direkt fragen (kostet keine Spotify-Anfrage)
  useEffect(() => {
    let misses = 0;
    const t = setInterval(async () => {
      if (!usesBrowser() || !expectPlaying.current || startedAt.current || sp.rateLimited()) { misses = 0; return; }
      const want = trackRef.current;
      const st = await cn.browserCurrentState();
      const inList = !!st?.trackId && (st.trackId === want || st.trackId === alias.current.get(want) || sentList.current.includes(st.trackId));
      if (st && st.isPlaying && inList) { misses = 0; lastGood.current = st; return; }
      // Titel regulär zu Ende? Das erledigt die normale Titelende-Erkennung
      const g = lastGood.current;
      if (g && g.durationMs > 0 && g.positionMs + (Date.now() - g.at) >= g.durationMs - 4000) { misses = 0; return; }
      misses++;
      if (misses >= 2) { misses = 0; void recoverRef.current(st ? 'Browser-Player pausiert' : 'Browser-Player ohne Titel'); }
    }, 8000);
    // Browser-Player wieder verbunden → weiterspielen, falls er sollte
    const off = cn.onBrowserDevice((ready, id) => {
      if (!ready) { setInfo('Verbindung zum Browser-Player weg – verbinde neu …'); return; }
      setInfo('');
      if (!expectPlaying.current) return;
      void cn.getDevices().then((list) => {
        setDevices(list);
        const b = list.find((x) => x.id === id);
        if (b && deviceRef.current?.isBrowser) { setDevice(b); deviceRef.current = b; void recoverRef.current('nach Neuverbindung'); }
      }).catch(() => undefined);
    });
    return () => { clearInterval(t); off(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const changeDevice = (id: string) => {
    const d = devices.find((x) => x.id === id) ?? null;
    cn.diag(`Gerät gewählt: ${d?.name ?? 'keins'}`);
    setDevice(d);
    if (d) cn.saveDeviceId(d.id);
    if (d && playing) start(livePos, d); // Wiedergabe mitnehmen
  };

  const label = (d: Device) => `${d.isBrowser ? '💻 ' : d.type.toLowerCase() === 'smartphone' ? '📱 ' : '🔊 '}${d.name}`;

  return (
    <div className="player">
      <div className="devices">
        <span className="muted small">Abspielen auf</span>
        <select value={device?.id ?? ''} onChange={(e) => changeDevice(e.target.value)} disabled={!devices.length}>
          {!devices.length && <option value="">{searching ? 'Suche Geräte …' : 'kein Gerät gefunden'}</option>}
          {devices.map((d) => <option key={d.id} value={d.id}>{label(d)}</option>)}
        </select>
        <button className="small ghost" onClick={() => void refreshDevices()} aria-label="Geräte neu suchen" disabled={searching}>⟳</button>
      </div>

      {device ? (
        <>
          <div className="nowplaying">
            {image ? <img src={image} alt="" /> : <div className="noimg big" />}
            <div className="meta">
              <div className="title">{title || 'Titel wird geladen …'}</div>
              <div className="artist">{artists}</div>
            </div>
            {onToggleFavorite && (
              <button
                className={`heart ${favorite ? 'on' : ''}`}
                onClick={onToggleFavorite}
                aria-label={favorite ? 'Aus Lieblingssongs entfernen' : 'Als Lieblingssong speichern (spielt weiter)'}
                title={favorite ? 'Gespeichert – nochmal tippen zum Entfernen' : 'Als Favorit speichern, Lied spielt weiter'}
              >{favorite ? '♥' : '♡'}</button>
            )}
          </div>
          {below}
          <div className="progress">
            <span>{formatTime(shown)}</span>
            <input
              type="range" min={0} max={Math.max(1, dur)} step={1000}
              value={Math.min(shown, Math.max(1, dur))}
              onChange={(e) => setDragging(Number(e.target.value))}
              onPointerUp={() => { if (dragging !== null) { seekTo(dragging); setDragging(null); } }}
              onKeyUp={() => { if (dragging !== null) { seekTo(dragging); setDragging(null); } }}
              aria-label="Position im Titel"
            />
            <span>{formatTime(dur)}</span>
          </div>
          <div className="controls">
            <button onClick={() => seekTo(shown - 15_000)} aria-label="15 Sekunden zurück">−15 s</button>
            <button className="play" onClick={() => void toggle()} aria-label={playing ? 'Pause' : 'Abspielen'}>{playing ? '❚❚' : '▶'}</button>
            <button onClick={() => seekTo(shown + 15_000)} aria-label="15 Sekunden vor">+15 s</button>
            <button onClick={() => seekTo(shown + 60_000)} aria-label="1 Minute vor">+1 min</button>
          </div>
        </>
      ) : (
        !searching && (
          <>
            <div className="hint subtle small">
              Kein Spotify-Gerät gefunden. Öffne Spotify auf deinem Handy oder PC, spiel kurz irgendeinen Titel an
              und tippe dann auf ⟳. Bis dahin läuft nur die 30-Sekunden-Vorschau.{' '}
              <a href="https://open.spotify.com" target="_blank" rel="noreferrer">Spotify öffnen</a>
            </div>
            <Player trackId={trackId} autoplay={autoplay} durationMs={durationMs} />
          </>
        )
      )}
      {/* Hinweis-Platz mit fester Höhe: Meldungen erscheinen hier, ohne dass etwas springt */}
      <div className="notice-slot">
        {device && stalled ? (
          <div className="notice stall">
            <span>
              {device.type.toLowerCase() === 'smartphone'
                ? <><b>Spotify am Handy startet nicht.</b> Spotify kurz öffnen, zurückwechseln, „Nochmal“.</>
                : <><b>„{device.name}“ spielt nicht ab.</b> Spotify dort kurz öffnen oder anderes Gerät wählen.</>}
            </span>
            <span className="notice-actions">
              <a className="btnlink" href={`spotify:track:${trackId}`}>Spotify öffnen</a>
              <button className="small primary" onClick={() => { cn.unlockBrowserAudio(); void refreshDevices(); start(0); }}>Nochmal</button>
            </span>
          </div>
        ) : device && otherPlaying ? (
          <div className="notice other">
            <span>Spotify spielt gerade: <b>{state?.trackName || 'anderen Titel'}</b>{state?.trackArtists ? ` – ${state.trackArtists}` : ''}</span>
            <span className="notice-actions">
              <button className="small primary" onClick={() => { cn.unlockBrowserAudio(); start(0); }}>Vorschlag spielen</button>
            </span>
          </div>
        ) : msg ? (
          <div className="notice"><span className="error">{msg}</span></div>
        ) : info ? (
          <div className="notice"><span className="muted">{info}</span></div>
        ) : device && playing && !advancing ? (
          <div className="notice"><span className="muted">Startet auf „{device.name}“ …</span></div>
        ) : null}
      </div>
    </div>
  );
}
