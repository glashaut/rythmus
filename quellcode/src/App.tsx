import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import * as sp from './spotify';
import { Engine, type Suggestion, type TrackInfo } from './engine';
import type { Features } from './rhythm';
import ConnectPlayer from './ConnectPlayer';
import { unlockBrowserAudio } from './connect';
import { clearLog, formatEntry, log, logEntries, logText } from './log';
import { VERSION } from './version';

type Phase = 'setup' | 'login' | 'loading' | 'ready' | 'error';
type Tab = 'discover' | 'favorites' | 'search' | 'log';

export default function App() {
  const [phase, setPhase] = useState<Phase>(() => (!sp.getClientId() ? 'setup' : 'loading'));
  const [error, setError] = useState('');
  const engineRef = useRef<Engine | null>(null);
  const [tab, setTab] = useState<Tab>('discover');
  const [version, setVersion] = useState(0); // erzwingt Neuzeichnen nach Änderungen
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const [attempt, setAttempt] = useState(0);
  const boot = useCallback(async () => {
    setPhase('loading');
    log('info', 'Start', `Rhythmus ${VERSION} startet (${/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'Handy' : 'PC'}${location.hostname === '127.0.0.1' ? ', Windows-Programm/lokal' : ''})`);
    try {
      await sp.handleRedirect();
    } catch (e) {
      setError(sp.friendlyError(e));
      setPhase('login');
      return;
    }
    if (sp.isLoggedIn() && !sp.hasRequiredScopes()) {
      sp.logout();
      setError('Neue Funktionen (Lieblingssongs, ganze Titel abspielen) brauchen zusätzliche Rechte. Bitte einmal neu anmelden.');
    }
    if (!sp.isLoggedIn()) { setPhase('login'); return; }
    // Bei Verbindungsproblemen automatisch mehrmals versuchen, bevor ein Fehler angezeigt wird
    const waits = [0, 2000, 5000, 10000];
    let lastErr: unknown = null;
    for (let i = 0; i < waits.length; i++) {
      if (waits[i]) await new Promise((r) => setTimeout(r, waits[i]));
      setAttempt(i);
      try {
        const engine = new Engine();
        engine.onProgress = bump;
        engineRef.current = engine;
        await engine.init();
        setError('');
        setPhase('ready');
        return;
      } catch (e) {
        engineRef.current = null;
        lastErr = e;
        if (!sp.isLoggedIn()) break; // Anmeldung wirklich abgelaufen
        if (!sp.isTransient(e)) break;
      }
    }
    log('error', 'Start', `Start fehlgeschlagen: ${(lastErr as Error)?.message ?? lastErr}`);
    setError(sp.friendlyError(lastErr));
    setPhase(sp.isLoggedIn() ? 'error' : 'login');
  }, [bump]);

  // Alle 5 Minuten festhalten, wie viele Anfragen an Spotify gingen
  useEffect(() => {
    let last = sp.requestCount();
    const t = setInterval(() => {
      const n = sp.requestCount();
      log('info', 'Anfragen', `Spotify-Anfragen in den letzten 5 Minuten: ${n - last}`);
      last = n;
    }, 300_000);
    return () => clearInterval(t);
  }, []);

  // Wartezeit-Anzeige während des Starts aktualisieren
  const [, setBootTick] = useState(0);
  useEffect(() => {
    if (phase !== 'loading') return;
    const t = setInterval(() => setBootTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  // Netz wieder da → automatisch neu verbinden
  useEffect(() => {
    const onOnline = () => { if (phase === 'error') void boot(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [phase, boot]);

  // Nur einmal starten (React StrictMode ruft Effekte in der Entwicklung doppelt auf)
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    if (phase === 'loading') void boot();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (phase === 'setup') return <Setup onDone={() => setPhase('login')} />;
  if (phase === 'login') {
    return (
      <Shell>
        <div className="panel center">
          <h2>Anmelden</h2>
          <p className="muted">Die App braucht Zugriff auf deine Playlists, um Favoriten und Ablehnungen zu speichern.</p>
          {error && <p className="error">{error}</p>}
          <button className="primary big" onClick={() => void sp.startLogin().catch((e: Error) => setError(e.message))}>
            Mit Spotify anmelden
          </button>
          <button className="link" onClick={() => setPhase('setup')}>Client-ID ändern</button>
        </div>
      </Shell>
    );
  }
  if (phase === 'loading') {
    const p = engineRef.current?.progress;
    return (
      <Shell>
        <div className="panel center">
          <Spinner />
          <p className="muted">{p?.phase ? `${p.phase} … ${p.total ? `${p.done} / ${p.total}` : ''}` : 'Verbinde mit Spotify …'}</p>
          {attempt > 0 && <p className="muted small">Verbindung hakt – neuer Versuch {attempt + 1} von 4 …</p>}
          {sp.rateLimited() > 0 && (
            <p className="muted small">⏳ Spotify bremst die App gerade (zu viele Anfragen) – Start in ca. {formatWait(sp.rateLimited())}. Bitte offen lassen, es geht von selbst weiter.</p>
          )}
        </div>
      </Shell>
    );
  }
  if (phase === 'error' || !engineRef.current) {
    return (
      <Shell>
        <div className="panel center">
          <h2>Keine Verbindung zu Spotify</h2>
          <p className="error">{error || 'Unbekannter Fehler'}</p>
          <button className="primary big" onClick={() => void boot()}>Nochmal versuchen</button>
          <p className="muted small">Sobald das Internet wieder da ist, verbindet sich die App von selbst. Abmelden ist dafür nicht nötig.</p>
          <button className="link small" onClick={() => { sp.logout(); setPhase('login'); }}>Abmelden</button>
        </div>
      </Shell>
    );
  }

  const engine = engineRef.current;
  return (
    <Shell
      right={
        <span className="header-actions">
          <button className={`link small ${tab === 'log' ? 'on' : ''}`} onClick={() => setTab(tab === 'log' ? 'discover' : 'log')}>
            {tab === 'log' ? '← Zurück' : 'Protokoll'}
          </button>
          <button className="link small" onClick={() => { sp.logout(); setPhase('login'); }}>Abmelden</button>
        </span>
      }
    >
      <nav className="tabs">
        <button className={tab === 'discover' ? 'on' : ''} onClick={() => setTab('discover')}>Entdecken</button>
        <button className={tab === 'favorites' ? 'on' : ''} onClick={() => setTab('favorites')}>Favoriten ({engine.likes.size})</button>
        <button className={tab === 'search' ? 'on' : ''} onClick={() => setTab('search')}>Suchen</button>
      </nav>
      {/* Entdecken bleibt montiert, damit der aktuelle Vorschlag beim Tab-Wechsel erhalten bleibt */}
      <div hidden={tab !== 'discover'}><Discover engine={engine} onChange={bump} goSearch={() => setTab('search')} /></div>
      {tab === 'favorites' && <Favorites engine={engine} onChange={bump} version={version} />}
      {tab === 'search' && <Search engine={engine} onChange={bump} />}
      {tab === 'log' && <SystemLog />}
    </Shell>
  );
}

function Shell({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="app">
      <header>
        <h1><span className="logo">◉</span> Rhythmus <span className="version">v{VERSION}</span></h1>
        {right}
      </header>
      <main>{children}</main>
    </div>
  );
}

function formatWait(ms: number): string {
  const sec = Math.ceil(ms / 1000);
  if (sec < 90) return `${sec} s`;
  const min = Math.ceil(sec / 60);
  return min < 90 ? `${min} Minuten` : `${Math.round(min / 60)} Stunden`;
}

function Spinner() { return <span className="spinner" aria-label="lädt" />; }

// ---------------- Einrichtung ----------------
function Setup({ onDone }: { onDone: () => void }) {
  const [id, setId] = useState(sp.getClientId() ?? '');
  const [copied, setCopied] = useState(false);
  const uri = sp.redirectUri();
  const valid = /^[0-9a-f]{32}$/i.test(id.trim());
  return (
    <Shell>
      <div className="panel">
        <h2>Einrichtung (einmalig)</h2>
        <ol className="steps">
          <li>Öffne <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer">developer.spotify.com/dashboard</a> und melde dich mit deinem Spotify-Konto an (Premium nötig).</li>
          <li>Klicke auf <b>Create app</b>. Name und Beschreibung sind frei wählbar, bei den APIs <b>Web API</b> ankreuzen.</li>
          <li>Trage als <b>Redirect URI</b> genau diese Adresse ein:
            <div className="copy">
              <code>{uri}</code>
              <button className="small" onClick={() => { void navigator.clipboard?.writeText(uri); setCopied(true); }}>{copied ? 'Kopiert' : 'Kopieren'}</button>
            </div>
          </li>
          <li>Speichern, dann die <b>Client ID</b> der App hier einfügen:</li>
        </ol>
        <input
          className="input"
          placeholder="Client ID (32 Zeichen)"
          value={id}
          onChange={(e) => setId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <button className="primary big" disabled={!valid} onClick={() => { sp.setClientId(id); onDone(); }}>Weiter</button>
        <p className="muted small">Die Client-ID bleibt nur in diesem Browser gespeichert. Am Handy musst du sie einmal erneut eintragen, deine Favoriten sind dann trotzdem da.</p>
      </div>
    </Shell>
  );
}

// ---------------- Entdecken ----------------
function Discover({ engine, onChange, goSearch }: { engine: Engine; onChange: () => void; goSearch: () => void }) {
  const [current, setCurrent] = useState<Suggestion | null>(null);
  const [autoplay, setAutoplay] = useState(false);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [hearted, setHearted] = useState('');
  const [note, setNote] = useState('');
  const [startAt, setStartAt] = useState(0);
  const posRef = useRef(0);
  const [artistBusy, setArtistBusy] = useState('');
  const started = useRef(false);

  const retryTimer = useRef<number | undefined>(undefined);
  const retryCount = useRef(0);
  const load = useCallback(async (play: boolean) => {
    window.clearTimeout(retryTimer.current);
    setLoading(true); setMsg(''); setHearted('');
    let ok = false;
    try {
      const s = await engine.next();
      if (s) {
        setStartAt(0);
        posRef.current = 0;
        setAutoplay(play);
        setCurrent(s);
        ok = true;
        retryCount.current = 0;
      }
    } catch (e) {
      log('error', 'Vorschlag', `Kein neuer Vorschlag: ${(e as Error).message}`);
      setMsg(sp.friendlyError(e));
    } finally { setLoading(false); }
    if (!ok) {
      // Nicht stehen bleiben: in Kürze automatisch nochmal (bisheriger Titel bleibt sichtbar)
      retryCount.current++;
      const wait = Math.min(30_000, 3000 * retryCount.current);
      setMsg((m) => m || 'Gerade keine Vorschläge – neuer Versuch läuft gleich automatisch …');
      retryTimer.current = window.setTimeout(() => void loadRef.current(play), wait);
    }
  }, [engine]);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    // Netz wieder da → sofort neu versuchen
    const onOnline = () => { if (retryCount.current > 0) void loadRef.current(true); };
    window.addEventListener('online', onOnline);
    return () => { window.removeEventListener('online', onOnline); window.clearTimeout(retryTimer.current); };
  }, []);

  useEffect(() => { if (!started.current) { started.current = true; void load(false); } }, [load]);

  // Spotify ist selbst weitergesprungen (⏭ im Sperrbildschirm oder Titelende) → diesen Vorschlag anzeigen
  const currentRef = useRef<Suggestion | null>(null);
  currentRef.current = current;
  const onExternalTrack = useCallback(async (id: string, endedNaturally: boolean) => {
    // Der bisher angezeigte Titel wurde nicht bewertet: zu Ende gelaufen → bald nochmal, mit ⏭ übersprungen → wie "Später"
    const cur = currentRef.current;
    if (cur) {
      engine.record(endedNaturally ? 'skip' : 'later', cur, posRef.current);
      if (endedNaturally && cur.reason !== 'revisit') engine.markUnrated(cur.id);
      else void engine.postpone(cur).catch(() => undefined);
    }
    const s = await engine.jumpTo(id);
    if (s) { setStartAt(0); posRef.current = 0; setAutoplay(false); setCurrent(s); onChange(); }
  }, [engine, onChange]);

  // Abgleich mit den anderen Geräten (Künstler, Abgelehnt, Später, neue Favoriten)
  useEffect(() => {
    const run = () => {
      engine.syncNow().then((changed) => { if (changed) onChange(); }).catch(() => undefined);
    };
    const t = setInterval(() => { if (document.visibilityState === 'visible') run(); }, 600_000);
    const onVis = () => { if (document.visibilityState === 'visible') run(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('focus', onVis); };
  }, [engine, onChange]);
  // Während Spotify bremst, Hinweis jede Sekunde aktualisieren
  const [, setLimitTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => { if (sp.rateLimited()) setLimitTick((x) => x + 1); }, 1000);
    return () => clearInterval(t);
  }, []);
  // Meldungen aus dem Abgleich anzeigen (z. B. "Künstler auf anderem Gerät markiert")
  useEffect(() => {
    if (engine.syncNotes.length) setNote(engine.syncNotes.splice(0).join(' '));
  });

  // ♥ in Spotify (z. B. im Sperrbildschirm) zählt als Ja
  const recent = useRef<string[]>([]);
  useEffect(() => {
    if (current && !recent.current.includes(current.id)) recent.current = [current.id, ...recent.current].slice(0, 25);
  }, [current]);
  useEffect(() => {
    // ♥-Prüfung nur beim Zurückkehren in die App, höchstens alle 2 Minuten (spart Anfragen)
    let last = 0;
    const check = () => {
      if (document.visibilityState !== 'visible' || !recent.current.length || Date.now() - last < 120_000) return;
      last = Date.now();
      engine.syncExternalLikes(recent.current.slice(0, 10)).then((ids) => {
        if (!ids.length) return;
        onChange();
        const info = engine.info.get(ids[0]);
        setHearted(info?.title ? `„${info.title}“` : 'Ein Titel');
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [engine, onChange]);

  const rate = (yes: boolean) => {
    if (!current || loading) return;
    setNote('');
    unlockBrowserAudio();
    engine.record(yes ? 'yes' : 'no', current, posRef.current);
    // Lernstand sofort anpassen, Speichern läuft im Hintergrund, nächster Titel startet direkt
    engine.rate(current, yes).catch((e: Error) => setMsg(`Speichern fehlgeschlagen: ${e.message}`));
    onChange();
    void load(true);
  };

  const postponeCurrent = () => {
    if (!current || loading) return;
    setNote('');
    unlockBrowserAudio();
    engine.record('later', current, posRef.current);
    // "Später": Titel ruht ca. 3 Monate und kommt dann als Wiedervorlage zurück
    engine.postpone(current).catch((e: Error) => setMsg(`Speichern fehlgeschlagen: ${e.message}`));
    onChange();
    void load(true);
  };

  const undo = () => {
    if (loading) return;
    unlockBrowserAudio();
    const e = engine.undo(current);
    if (!e) return;
    const label = { yes: '„Ja“', no: '„Nein“', later: '„Später“', skip: 'Weiterspringen' }[e.kind];
    setNote(`↩ ${label} für „${e.s.title || 'den Titel'}“ rückgängig gemacht – er spielt weiter.`);
    setMsg('');
    setStartAt(Math.max(0, e.positionMs - 3000));
    posRef.current = e.positionMs;
    setAutoplay(true);
    setCurrent(e.s);
    onChange();
  };

  const noFavs = engine.likes.size === 0;
  const favorite = !!current && engine.likes.has(current.id);
  const toggleFavorite = () => {
    if (!current) return;
    // ♥: als Lieblingssong speichern, Lied läuft weiter (kein Titelwechsel)
    const p = favorite ? engine.unlike(current) : engine.rate(current, true);
    onChange();
    p.then(onChange).catch((e: Error) => setMsg(`Speichern fehlgeschlagen: ${e.message}`));
  };
  // Eine Zeile mit fester Höhe für Hinweise – wichtigste Meldung zuerst
  const toggleArtist = async (name: string) => {
    if (artistBusy) return;
    if (engine.isArtistLiked(name)) {
      engine.unlikeArtist(name);
      setNote(`☆ ${name} nicht mehr markiert – offene Titel entfernt.`);
      onChange();
      return;
    }
    setArtistBusy(name);
    setNote(`Suche Titel von und mit ${name} …`);
    try {
      const n = await engine.likeArtist(name);
      setNote(n ? `★ ${name}: ${n} Titel von und mit ${name} kommen jetzt in den Fluss (jeder 2. Vorschlag).`
        : `★ ${name} markiert – aber gerade keine neuen Titel gefunden.`);
    } catch (e) {
      setNote('');
      setMsg(`Künstler-Suche fehlgeschlagen: ${sp.friendlyError(e)}`);
    } finally {
      setArtistBusy('');
      onChange();
    }
  };
  const artistRow = current ? (
    <div className="artist-row">
      {(current.artistList?.length ? current.artistList : current.artists ? [current.artists] : []).slice(0, 3).map((a) => {
        const on = engine.isArtistLiked(a);
        return (
          <button key={a} className={`chip ${on ? 'on' : ''}`} disabled={artistBusy === a}
            title={on ? 'Markierung aufheben' : '20 Titel von/mit diesem Künstler einmischen'}
            onClick={() => void toggleArtist(a)}>
            {artistBusy === a ? '…' : on ? '★' : '☆'} {a}
          </button>
        );
      })}
    </div>
  ) : null;
  const limited = sp.rateLimited();
  const topNotice = limited ? <>⏳ Spotify bremst gerade (zu viele Anfragen) – noch ca. {formatWait(limited)}. Nichts geht verloren, Speichern wird nachgeholt.</>
    : msg ? <span className="error">{msg}</span>
    : note ? <>{note}</>
    : engine.reccoDown ? <>Rhythmus-Dienst gerade nicht erreichbar – Vorschläge kommen vorübergehend ohne Rhythmusdaten.</>
    : hearted ? <>♥ {hearted} in Spotify gespeichert – zählt als „Ja“.</>
    : engine.progress.phase && engine.progress.total > 0 ? <>{engine.progress.phase}: {engine.progress.done} / {engine.progress.total} – Vorschläge werden laufend genauer.</>
    : noFavs ? <>Noch keine Favoriten – erst mal reiner Zufall. <button className="link inline" onClick={goSearch}>Lieblingstitel suchen</button></>
    : null;
  return (
    <section>
      <div className="top-slot">{topNotice}</div>
      {loading && !current && <div className="panel center"><Spinner /><p className="muted">Suche Titel mit passendem Rhythmus …</p></div>}
      {current && (
        <div className={`card ${loading ? 'dim' : ''}`}>
          <div className={`badge ${current.reason}`}>
            {current.reason === 'revisit' && current.revisit ? <>🔄 Vor {current.revisit.months} {current.revisit.months === 1 ? 'Monat' : 'Monaten'} {current.revisit.kind === 'rejected' ? 'abgelehnt' : 'auf später verschoben'} – neue Chance?</>
              : current.reason === 'artist' && current.special ? <>⭐ Künstler-Spezial: <b>{current.special.artist}</b> ({current.special.n}/{current.special.total})</>
              : current.reason === 'later' ? `🔁 Nochmal zur Auswahl – noch nicht bewertet${current.offers && current.offers > 1 ? ` (${current.offers}. Mal)` : ''}`
              : current.reason === 'explore' ? '🎲 Ausreißer – mal was anderes'
              : current.nearest ? <>Ähnlicher Rhythmus wie <b>{current.nearest}</b></> : '🎲 Zufallsfund'}
          </div>
          <ConnectPlayer
            trackId={current.id} autoplay={autoplay} durationMs={current.durationMs}
            title={current.title} artists={current.artists} image={current.image}
            getUpcoming={() => engine.upcomingIds(25)} onExternalTrack={(id) => void onExternalTrack(id)}
            onEnded={() => {
              engine.record('skip', current, posRef.current);
              if (current.reason === 'revisit') void engine.postpone(current).catch(() => undefined);
              else engine.markUnrated(current.id);
              void load(true);
            }}
            positionRef={posRef} startAtMs={startAt}
            favorite={favorite} onToggleFavorite={toggleFavorite}
            below={artistRow}
          />
          <FeatureBars f={current.features} />
          <a className="link small" href={`https://open.spotify.com/track/${current.id}`} target="_blank" rel="noreferrer">In Spotify öffnen ↗</a>
          <div className="actions">
            <button className="undo" disabled={loading || !engine.canUndo()} onClick={undo} aria-label="Zurück: letzte Aktion rückgängig" title="Zurück: letzte Aktion rückgängig">↩</button>
            <button className="no" disabled={loading} onClick={() => rate(false)}>👎 Nein</button>
            <button className="skip" disabled={loading} onClick={postponeCurrent}>Später</button>
            <button className="yes" disabled={loading} onClick={() => rate(true)}>👍 Ja</button>
          </div>
        </div>
      )}
      {!current && !loading && <button className="primary" onClick={() => void load(true)}>Neuen Vorschlag holen</button>}
    </section>
  );
}

function FeatureBars({ f }: { f: Features }) {
  if (!f.tempo) return <div className="features"><div className="bpm muted">Keine Rhythmusdaten für diesen Titel</div></div>;
  const bar = (label: string, v: number) => (
    <div className="bar" key={label}>
      <span>{label}</span>
      <div className="track"><div className="fill" style={{ width: `${Math.round(Math.max(0, Math.min(1, v)) * 100)}%` }} /></div>
    </div>
  );
  return (
    <div className="features">
      <div className="bpm"><b>{Math.round(f.tempo)}</b> BPM</div>
      {bar('Tanzbarkeit', f.danceability)}
      {bar('Energie', f.energy)}
      {bar('Akustisch', f.acousticness)}
      {bar('Stimmung', f.valence)}
    </div>
  );
}

// ---------------- Favoriten ----------------
function Favorites({ engine, onChange, version }: { engine: Engine; onChange: () => void; version: number }) {
  const [busyId, setBusyId] = useState('');
  const [limit, setLimit] = useState(100);
  const items = [...engine.likes.values()].sort((a, b) => b.at - a.at);
  void version;
  if (!items.length) return <p className="muted center">Noch keine Lieblingssongs. Sag bei Vorschlägen „Ja“ oder füge Titel über die Suche hinzu.</p>;
  const analyzed = items.filter(({ info }) => engine.features.has(info.id)).length;
  return (
    <section>
      {engine.artists.length > 0 && (
        <div className="artist-list">
          <div className="muted small">Markierte Künstler (ihre Titel werden in den Fluss gemischt):</div>
          {engine.artists.map((a) => (
            <span key={a.name} className="chip on">
              ★ {a.name} <span className="muted">· {engine.artistPending(a.name)} offen</span>
              <button className="x" aria-label={`${a.name} nicht mehr markieren`} onClick={() => { engine.unlikeArtist(a.name); onChange(); }}>×</button>
            </span>
          ))}
        </div>
      )}
      <p className="muted small">
        Deine Spotify-Lieblingssongs. Alle fließen ins Lernen ein, „Ja“ landet automatisch hier.
        {' '}Rhythmusdaten vorhanden für {analyzed} von {items.length}.
      </p>
      <ul className="list">
        {items.slice(0, limit).map(({ info }) => {
          const f = engine.features.get(info.id);
          return (
            <li key={info.id}>
              <TrackRow info={info} sub={f ? `${Math.round(f.tempo)} BPM · Tanzbarkeit ${Math.round(f.danceability * 100)} %` : 'keine Rhythmusdaten'} />
              <button className="small ghost" disabled={busyId === info.id} onClick={async () => {
                if (!window.confirm(`„${info.title}“ aus deinen Spotify-Lieblingssongs entfernen?`)) return;
                setBusyId(info.id);
                try { await engine.unlike(info); onChange(); } finally { setBusyId(''); }
              }}>Entfernen</button>
            </li>
          );
        })}
      </ul>
      {items.length > limit && <button className="ghost wide" onClick={() => setLimit(limit + 200)}>Mehr anzeigen ({items.length - limit} weitere)</button>}
    </section>
  );
}

function SystemLog() {
  const [, setV] = useState(0);
  const [copied, setCopied] = useState(false);
  const list = logEntries().slice(0, 150);
  const download = () => {
    const blob = new Blob([logText()], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `rhythmus-protokoll-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  return (
    <section className="diag">
      <h2 className="diag-title">System-Protokoll <span className="muted small">({logEntries().length} Einträge, neueste oben)</span></h2>
      <div className="diag-actions">
        <button className="small ghost" onClick={() => { void navigator.clipboard?.writeText(logText()).then(() => setCopied(true)); }}>{copied ? 'Kopiert ✓' : 'Kopieren'}</button>
        <button className="small ghost" onClick={download}>Als Datei speichern</button>
        <button className="small ghost" onClick={() => { if (window.confirm('Protokoll leeren?')) { clearLog(); setV((x) => x + 1); } }}>Leeren</button>
      </div>
      {location.hostname === '127.0.0.1' && <p className="muted small">Windows-Version: wird zusätzlich in %APPDATA%\Rhythmus\protokoll.txt gespeichert.</p>}
      <ul>
        {list.map((e, i) => (
          <li key={i} className={e.level}>{formatEntry(e)}</li>
        ))}
      </ul>
    </section>
  );
}

function TrackRow({ info, sub }: { info: TrackInfo; sub?: string }) {
  return (
    <div className="row">
      {info.image ? <img src={info.image} alt="" width={44} height={44} /> : <div className="noimg" />}
      <div className="meta">
        <div className="title">{info.title}</div>
        <div className="artist">{info.artists}{sub ? ` · ${sub}` : ''}</div>
      </div>
    </div>
  );
}

// ---------------- Suche ----------------
function Search({ engine, onChange }: { engine: Engine; onChange: () => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<TrackInfo[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [busyId, setBusyId] = useState('');

  const run = async (fresh: boolean) => {
    if (!q.trim()) return;
    setLoading(true); setMsg('');
    try {
      const off = fresh ? 0 : offset + 10;
      const r = await engine.search(q.trim(), off);
      setResults(fresh ? r : [...results, ...r]);
      setOffset(off);
      if (fresh && !r.length) setMsg('Nichts gefunden.');
    } catch (e) { setMsg((e as Error).message); } finally { setLoading(false); }
  };

  return (
    <section>
      <form className="searchbar" onSubmit={(e) => { e.preventDefault(); void run(true); }}>
        <input className="input" placeholder="Titel oder Interpret" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="primary" disabled={loading}>Suchen</button>
      </form>
      {msg && <p className="muted">{msg}</p>}
      <ul className="list">
        {results.map((info) => {
          const liked = engine.likes.has(info.id);
          return (
            <li key={info.id}>
              <TrackRow info={info} />
              <button className={`small ${liked ? 'ghost' : 'yes'}`} disabled={liked || busyId === info.id} onClick={async () => {
                setBusyId(info.id);
                try { await engine.like(info); onChange(); } catch (e) { setMsg((e as Error).message); } finally { setBusyId(''); }
              }}>{liked ? '✓ Favorit' : '+ Favorit'}</button>
            </li>
          );
        })}
      </ul>
      {results.length > 0 && results.length % 10 === 0 && (
        <button className="ghost wide" disabled={loading} onClick={() => void run(false)}>Mehr laden</button>
      )}
    </section>
  );
}
