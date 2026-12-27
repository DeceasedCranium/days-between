const {
  app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, globalShortcut, Notification,
  session, dialog, shell,
} = require('electron');
const path = require('path');
const fs   = require('fs');
const { pipeline } = require('node:stream/promises');
const cast = require('./cast');
const { initNugsScraper, destroyGhostOnQuit } = require('./nugs-scraper');

/* ── Local archival download directory ──────────────────────────────────────
 *
 * Default location:
 *   macOS  → ~/Music/Days Between
 *   Linux  → ~/Music/Days Between (or $XDG_MUSIC_DIR/Days Between)
 *   Win    → C:\Users\<User>\Music\Days Between
 *
 * Users can pick a different folder via Settings → Data → Downloads folder.
 * The override path is persisted in <userData>/download-config.json so it
 * survives app updates. If the configured path goes missing (removable drive
 * unplugged, network share offline) we silently fall back to the default
 * after logging a warning.
 *
 * Resolved LAZILY on each download-track call so a midstream config change
 * is picked up without a relaunch.
 * ────────────────────────────────────────────────────────────────────── */
function defaultDownloadDir() {
  return path.join(app.getPath('music'), 'Days Between');
}
function downloadConfigPath() {
  return path.join(app.getPath('userData'), 'download-config.json');
}
function readConfiguredDownloadDir() {
  try {
    const raw = fs.readFileSync(downloadConfigPath(), 'utf8');
    const cfg = JSON.parse(raw);
    return typeof cfg?.path === 'string' && cfg.path ? cfg.path : null;
  } catch { return null; }
}
function writeConfiguredDownloadDir(p) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(downloadConfigPath(), JSON.stringify({ path: p }, null, 2));
    return true;
  } catch (err) {
    console.error('[download-dir] persist failed:', err);
    return false;
  }
}

function getDownloadDir() {
  const configured = readConfiguredDownloadDir();
  if (configured) {
    try {
      // Ensure the configured path is usable. mkdir is idempotent; if the
      // user picked a drive that's no longer mounted, this throws and we
      // fall through to the default.
      fs.mkdirSync(configured, { recursive: true });
      // Verify writability — readonly mounts shouldn't be the active dir.
      fs.accessSync(configured, fs.constants.W_OK);
      return configured;
    } catch (err) {
      console.warn('[download-dir] configured path unusable, falling back to default:', configured, '—', err.message);
    }
  }
  const def = defaultDownloadDir();
  if (!fs.existsSync(def)) fs.mkdirSync(def, { recursive: true });
  return def;
}

// Must be called before app.whenReady() — enables Chromium's built-in
// Media Router so Cast devices appear in the system device picker.
app.commandLine.appendSwitch('enable-features', 'CastMediaRouteProvider');

let win = null;
let tray = null;
let isMini = false;


function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    // Transparency — lets CSS rgba backgrounds + backdrop-filter create the
    // glass effect.  On macOS, vibrancy handles system-level frosted glass.
    // On Linux/Wayland the compositor (KWin) blurs the desktop through the
    // alpha channel; CSS backdrop-filter adds depth within the app itself.
    transparent: true,
    backgroundColor: '#00000000',
    vibrancy: 'under-window',       // macOS only — no-op on Linux/Windows
    visualEffectState: 'active',    // macOS: keep effect when window is focused
    webPreferences: {
      preload:        path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration:  false,
      webviewTag:       true,  // enables <webview> for Mixlr embedding
    },
    title: 'Days Between',
    show: false,
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
}

function positionNearTray(w, h) {
  if (!tray || !win) return;
  const trayBounds = tray.getBounds();
  const winW = w ?? win.getBounds().width;
  const winH = h ?? win.getBounds().height;
  const { screen } = require('electron');
  const display  = screen.getDisplayNearestPoint({ x: trayBounds.x || 0, y: trayBounds.y || 0 });
  const workArea = display.workArea;

  let x = trayBounds.width > 0
    ? Math.round(trayBounds.x + trayBounds.width / 2 - winW / 2)
    : workArea.x + workArea.width  - winW - 12;
  let y = trayBounds.height > 0
    ? trayBounds.y - winH - 8
    : workArea.y + workArea.height - winH - 12;

  x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width  - winW));
  y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - winH));
  win.setPosition(x, y);
}

function createTray() {
  const iconPath = path.join(__dirname, '../assets/tray.png');
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('Days Between');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show',         click: () => { if (isMini) positionNearTray(); win?.show(); } },
    { label: 'Play / Pause', click: () => win?.webContents.send('media', 'play-pause') },
    { label: 'Next Track',   click: () => win?.webContents.send('media', 'next') },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
  tray.on('click', () => {
    if (!win) return;
    if (win.isVisible()) {
      win.hide();
    } else {
      if (isMini) positionNearTray();
      win.show();
    }
  });
}

app.whenReady().then(() => {
  createWindow();
  createTray();

  // Nugs.net CORS fix — inject required headers for nugs API/stream requests only
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [
        '*://streamapi.nugs.net/*',
        '*://id.nugs.net/*',
        '*://subscriptions.nugs.net/*',
        '*://www.nugs.net/*',           // dashboard HTML scraping
        '*://*.akamaized.net/*',        // nugs HLS stream segments (hdnea token requires Referer)
      ]
    },
    (details, callback) => {
      const url = details.url;

      if (url.includes('akamaized.net')) {
        // HLS stream segments — must look like they come from the nugs player
        details.requestHeaders['Referer']    = 'https://play.nugs.net/';
        details.requestHeaders['Origin']     = 'https://play.nugs.net';
        details.requestHeaders['User-Agent'] = 'nugsnetAndroid';
        callback({ requestHeaders: details.requestHeaders });
        return;
      } else if (url.includes('www.nugs.net')) {
        // Dashboard HTML page scraping — send a realistic Chrome browser UA so
        // nugs.net doesn't detect us as a bot and return HTTP 410.
        // The Chrome major tracks the bundled Chromium so it never goes stale.
        details.requestHeaders['User-Agent'] =
          `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
        details.requestHeaders['Accept'] =
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8';
        details.requestHeaders['Accept-Language'] = 'en-US,en;q=0.9';
      } else if (url.includes('bigriver/') || url.includes('bigriver')) {
        // Nugs CDN audio streams
        details.requestHeaders['User-Agent'] = 'nugsnetAndroid';
        details.requestHeaders['Origin']  = 'https://play.nugs.net';
        details.requestHeaders['Referer'] = 'https://play.nugs.net/';
      } else {
        // Nugs API endpoints (streamapi, id, subscriptions)
        details.requestHeaders['User-Agent'] =
          'NugsNet/3.26.724 (Android; 7.1.2; Asus; ASUS_Z01QD; Scale/2.0; en)';
        details.requestHeaders['Origin']  = 'https://play.nugs.net';
        details.requestHeaders['Referer'] = 'https://play.nugs.net/';
      }

      callback({ requestHeaders: details.requestHeaders });
    }
  );

  // HLS live-stream interceptor — catches nugs webcasts before the <audio>
  // element tries to play them natively.  We only block resourceType 'media'
  // (fired by HTMLMediaElement.src assignment) so hls.js's own XHR fetches
  // for the same URL are never blocked.  A short-lived Set prevents the rare
  // case where a redirect also fires a second 'media' request for the same URL.
  const _handledHls = new Set();
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['*://*/*master.m3u8*', '*://*/*playlist.m3u8*'] },
    (details, callback) => {
      if (
        details.url.includes('hdntl=') &&
        details.resourceType === 'media' &&
        !_handledHls.has(details.url)
      ) {
        _handledHls.add(details.url);
        setTimeout(() => _handledHls.delete(details.url), 60_000);
        win?.webContents.send('start-live-stream', details.url);
        callback({ cancel: true });
      } else {
        callback({});
      }
    }
  );

  // Single onHeadersReceived handler — Electron only allows one at a time.
  // Covers: archive.org audio (CORS for Web Audio API / EQ) + nugs streams
  // (CORS needed so hls.js + createMediaElementSource can read PCM data) +
  // nugs image loads.
  session.defaultSession.webRequest.onHeadersReceived(
    {
      urls: [
        '*://archive.org/*',
        '*://*.archive.org/*',
        '*://streamapi.nugs.net/*',
        '*://*.nugs.net/*.m3u8*',
        '*://*.nugs.net/*.ts*',
        '*://www.nugs.net/*',           // HTML pages for dashboard scraper
        '*://cdn.nugs.net/*',
      ],
    },
    (details, callback) => {
      const headers = { ...details.responseHeaders };
      const url     = details.url;

      const isStream = url.includes('archive.org') ||
        (url.includes('nugs.net') && (url.includes('.m3u8') || url.includes('.ts') || url.includes('streamapi')));
      const isNugsPage = url.includes('www.nugs.net') || url.includes('cdn.nugs.net');

      if (isStream) {
        // Force CORS so MediaElementAudioSource / hls.js can read the stream
        headers['access-control-allow-origin']  = ['*'];
        headers['access-control-allow-methods'] = ['GET, OPTIONS'];
        headers['access-control-allow-headers'] = ['*'];
      } else if (isNugsPage) {
        // Nugs HTML pages + image loads — allow CORS so renderer fetch() works
        headers['access-control-allow-origin']  = ['*'];
        headers['access-control-allow-headers'] = ['*'];
      } else {
        // Other image loads — allow origin and rewrite CSP
        headers['access-control-allow-origin']  = ['*'];
        headers['access-control-allow-headers'] = ['*'];
        const existingCsp = (headers['content-security-policy'] ?? [''])[0];
        const imgDomains  = 'https://www.nugs.net https://cdn.nugs.net https://i.last.fm https://lastfm.freetls.fastly.net';
        if (existingCsp && existingCsp.includes('img-src')) {
          headers['content-security-policy'] = [existingCsp.replace(/img-src([^;]*)/, `img-src$1 ${imgDomains}`)];
        } else if (existingCsp) {
          headers['content-security-policy'] = [existingCsp + `; img-src 'self' data: blob: ${imgDomains}`];
        } else {
          headers['content-security-policy'] = [`img-src 'self' data: blob: ${imgDomains}`];
        }
        delete headers['x-frame-options'];
      }

      callback({ responseHeaders: headers });
    }
  );

  globalShortcut.register('MediaPlayPause',    () => win?.webContents.send('media', 'play-pause'));
  globalShortcut.register('MediaNextTrack',    () => win?.webContents.send('media', 'next'));
  globalShortcut.register('MediaPreviousTrack',() => win?.webContents.send('media', 'prev'));

  // Headless nugs.net scraper (ghost BrowserWindow + IPC handlers).
  // Lives in app/nugs-scraper.js as of v1.7 — see that file for the per-scrape
  // AbortController and CDP-based JSON capture.
  initNugsScraper();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Tell the renderer to release any active audio stream BEFORE the process
// exits. Nugs enforces a single-active-stream policy per account; if we let
// the audio element die ungracefully (no pause / no src clear), the upstream
// session lock can linger for minutes — locking the user out of their account
// on the website too. We give the renderer ~250ms to clear audio.src, then
// proceed with shutdown.
let _shuttingDown = false;
app.on('before-quit', e => {
  if (_shuttingDown || !win || win.isDestroyed()) return;
  _shuttingDown = true;
  e.preventDefault();
  try { win.webContents.send('app:release-audio'); } catch {}
  setTimeout(() => app.quit(), 250);
});

// Window controls
ipcMain.on('wctl', (_, cmd) => {
  if (!win) return;
  if (cmd === 'min')   win.minimize();
  if (cmd === 'max')   win.isMaximized() ? win.unmaximize() : win.maximize();
  if (cmd === 'close') win.hide();
});

// Mini player toggle
ipcMain.on('mini-mode', () => {
  if (!win) return;
  isMini = true;
  win.setMinimumSize(300, 88);
  win.setSize(440, 92);
  win.setAlwaysOnTop(true);
  win.setSkipTaskbar(true);
  // Wait one frame for resize to apply before computing position
  setImmediate(() => positionNearTray(440, 92));
});
ipcMain.on('full-mode', () => {
  if (!win) return;
  isMini = false;
  win.setAlwaysOnTop(false);
  win.setSkipTaskbar(false);
  win.setResizable(true);
  win.setMinimumSize(960, 640);
  win.setSize(1400, 900);
});

// Desktop notification
ipcMain.on('notify-track', (_, { title, body }) => {
  if (!Notification.isSupported()) return;
  new Notification({ title, body, silent: true }).show();
});

// Player state → tray tooltip
ipcMain.on('player-update', (_, { title }) => {
  tray?.setToolTip(title ? `Days Between — ${title}` : 'Days Between');
});

// ── App version (used by the in-app update notifier) ───────────────────────
ipcMain.handle('app:get-version', () => app.getVersion());

/* ── Download-folder IPC ──────────────────────────────────────────────
 * Renderer reads/changes the archival download root through these.
 * Main is the source of truth (it does the actual writes on download),
 * so the renderer never touches the config file directly.
 * ─────────────────────────────────────────────────────────────────── */
ipcMain.handle('app:get-download-dir', () => ({
  resolved:    getDownloadDir(),
  configured:  readConfiguredDownloadDir(),
  defaultPath: defaultDownloadDir(),
}));

ipcMain.handle('app:pick-download-dir', async () => {
  const res = await dialog.showOpenDialog(win, {
    title:      'Choose downloads folder',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: getDownloadDir(),
  });
  if (res.canceled || !res.filePaths?.length) return { ok: false, cancelled: true };
  const picked = res.filePaths[0];
  // Validate writability before persisting — better to refuse upfront
  // than to fail on the first download attempt.
  try {
    fs.mkdirSync(picked, { recursive: true });
    fs.accessSync(picked, fs.constants.W_OK);
  } catch (err) {
    return { ok: false, error: `Folder isn't writable: ${err.message}` };
  }
  if (!writeConfiguredDownloadDir(picked)) {
    return { ok: false, error: 'Could not save the choice — see DevTools console.' };
  }
  return { ok: true, path: picked };
});

ipcMain.handle('app:reset-download-dir', () => {
  try { fs.unlinkSync(downloadConfigPath()); } catch { /* no config — already default */ }
  return { ok: true, path: defaultDownloadDir() };
});

ipcMain.handle('app:reveal-download-dir', () => {
  const dir = getDownloadDir();
  shell.openPath(dir).catch(err => console.warn('[reveal] openPath failed:', err));
  return { ok: true };
});

// ── Shell ─────────────────────────────────────────────────────────────────
ipcMain.on('open-url', (_, url) => {
  if (typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'))) {
    shell.openExternal(url);
  }
});

// ── Last.fm IPC ───────────────────────────────────────────────────────────
let _cfg = {};
try { _cfg = require('../config'); } catch { /* config.js not present — Last.fm disabled */ }
const LFM_KEY    = _cfg.LFM_KEY    ?? '';
const LFM_SECRET = _cfg.LFM_SECRET ?? '';

function lfmSign(params) {
  const str = Object.keys(params).filter(k => k !== 'format').sort()
    .map(k => k + params[k]).join('') + LFM_SECRET;
  return require('crypto').createHash('md5').update(str, 'utf8').digest('hex');
}

async function lfmPost(params) {
  const { net } = require('electron');
  const api_sig = lfmSign(params);
  const body = new URLSearchParams({ ...params, api_key: LFM_KEY, api_sig, format: 'json' }).toString();
  const res = await net.fetch('https://ws.audioscrobbler.com/2.0/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return res.json();
}

/* Last.fm error codes worth special handling:
 *   4 — Authentication failed
 *   9 — Invalid session key (user revoked access from last.fm web UI)
 *  14 — Token has not been authorized (transient; don't clear)
 * Returning `true` means the session is provably bad — caller should
 * notify the renderer so it can wipe the stored sk and prompt a reconnect. */
function lfmIsSessionInvalid(data) {
  return data && (data.error === 4 || data.error === 9);
}

// Expose non-secret config to renderer
ipcMain.handle('config:lfm-key',       () => LFM_KEY);
ipcMain.handle('config:setlistfm-key', () => _cfg.SETLIST_FM_KEY ?? '');

ipcMain.handle('lastfm:get-token', async () => {
  const { net } = require('electron');
  const params = { method: 'auth.getToken', api_key: LFM_KEY };
  const api_sig = lfmSign(params);
  try {
    const res = await net.fetch(`https://ws.audioscrobbler.com/2.0/?method=auth.getToken&api_key=${LFM_KEY}&api_sig=${api_sig}&format=json`);
    return (await res.json()).token ?? null;
  } catch { return null; }
});

ipcMain.handle('lastfm:get-session', async (_, token) => {
  try {
    const data = await lfmPost({ method: 'auth.getSession', api_key: LFM_KEY, token });
    return data.session ?? null;
  } catch { return null; }
});

/* Both now-playing and scrobble previously swallowed every Last.fm error
 * silently. If the user revoked the app's access from last.fm.com, every
 * subsequent track attempted to scrobble with a dead `sk` and got rejected,
 * with no signal back to the user — they'd notice their last.fm profile
 * stopped updating sometime later. We now check for the specific
 * "session invalid" error codes and notify the renderer so it can clear
 * the stored session and prompt a reconnect. Network / 5xx errors are
 * still swallowed (transient and should self-heal). */
ipcMain.handle('lastfm:now-playing', async (_, { track, artist, album, duration, sk }) => {
  if (!sk) return;
  const p = { method: 'track.updateNowPlaying', api_key: LFM_KEY, track, artist, sk };
  if (album)    p.album    = album;
  if (duration) p.duration = String(Math.round(duration));
  try {
    const data = await lfmPost(p);
    if (lfmIsSessionInvalid(data)) {
      try { win?.webContents.send('lfm:session-invalid', { code: data.error, message: data.message }); } catch {}
    }
  } catch {}
});

ipcMain.handle('lastfm:scrobble', async (_, { track, artist, album, timestamp, duration, sk }) => {
  if (!sk) return;
  const p = { method: 'track.scrobble', api_key: LFM_KEY, track, artist, timestamp: String(timestamp), sk };
  if (album)    p.album    = album;
  if (duration) p.duration = String(Math.round(duration));
  try {
    const data = await lfmPost(p);
    if (lfmIsSessionInvalid(data)) {
      try { win?.webContents.send('lfm:session-invalid', { code: data.error, message: data.message }); } catch {}
    }
  } catch {}
});

// ── Cast IPC ──────────────────────────────────────────────────────────────
ipcMain.handle('cast:discover', async () => {
  try { return { ok: true, devices: await cast.discover(5000) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cast:connect', async (_, { host, port }) => {
  try {
    await cast.connect(host, port, status => win?.webContents.send('cast-status', status));
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cast:load',  async (_, args)  => { try { await cast.load(args);  return { ok: true }; } catch(e) { return { ok: false, error: e.message }; } });
ipcMain.handle('cast:pause', async ()         => { try { await cast.pause();      return { ok: true }; } catch(e) { return { ok: false, error: e.message }; } });
ipcMain.handle('cast:play',  async ()         => { try { await cast.play();       return { ok: true }; } catch(e) { return { ok: false, error: e.message }; } });
ipcMain.handle('cast:seek',  async (_, secs)  => { try { await cast.seek(secs);   return { ok: true }; } catch(e) { return { ok: false, error: e.message }; } });
ipcMain.handle('cast:stop',  async () => {
  cast.stop();
  win?.webContents.send('cast-status', { state: 'DISCONNECTED' });
  return { ok: true };
});

// ── Local archival download bridge ──────────────────────────────────────────
// Streams audio at `url` straight to disk under
//   <Music>/Days Between/[<subdir>/]<filename>
//
// `mode === 'nugs'` routes through Electron's `net.fetch` bound to the
// `persist:nugs` session — the SAME partition the ghost scraper uses — so
// cookies and TLS state are mirrored. We resolve the partition LAZILY (only
// when a nugs download is actually requested) to avoid eagerly initialising
// it at startup.
//
// Path-safety: each filename and subdir segment is sanitized to strip
// separators, control chars, and `..` so a malicious or odd track name can't
// break out of the storage directory.
function _segment(s) {
  return String(s ?? '')
    .replace(/[\/\\\0:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
}

ipcMain.handle('download-track', async (_, { url, filename, subdir, mode } = {}) => {
  try {
    if (!url || !filename) throw new Error('url and filename are required');

    const downloadDir = getDownloadDir(); // lazy — guaranteed to exist by return
    const safeName = _segment(filename) || 'track';
    const cleanSubdir = String(subdir ?? '')
      .split(/[\/\\]/)
      .map(_segment)
      .filter(seg => seg && seg !== '..' && seg !== '.')
      .join(path.sep);

    const targetDir = cleanSubdir ? path.join(downloadDir, cleanSubdir) : downloadDir;
    fs.mkdirSync(targetDir, { recursive: true });
    const filePath = path.join(targetDir, safeName);

    let res;
    if (mode === 'nugs') {
      const nugsSes = session.fromPartition('persist:nugs');
      res = await nugsSes.fetch(url, {
        headers: {
          'User-Agent': app.userAgentFallback,
          'Referer':    'https://play.nugs.net/',
          'Origin':     'https://play.nugs.net',
        },
      });
    } else {
      res = await fetch(url);
    }
    if (!res.ok || !res.body) {
      throw new Error(`fetch failed: ${res.status} ${res.statusText}`);
    }
    await pipeline(res.body, fs.createWriteStream(filePath));

    return { ok: true, filePath };
  } catch (err) {
    console.error('[download-track]', err);
    return { ok: false, error: err.message };
  }
});

// ── MPRIS (Linux media controls) ────────────────────────────────────────────
let mprisPlayer = null;
try {
  const mpris = require('mpris-service');
  mprisPlayer = mpris({
    name: 'days-between',
    identity: 'Days Between',
    supportedUriSchemes: ['https'],
    supportedMimeTypes: ['audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/mp4'],
    supportedInterfaces: ['player'],
  });
  mprisPlayer.playbackStatus = 'Stopped';
  mprisPlayer.canPlay       = true;
  mprisPlayer.canPause      = true;
  mprisPlayer.canGoNext     = true;
  mprisPlayer.canGoPrevious = true;
  mprisPlayer.canSeek       = false;

  const fwd = cmd => () => win?.webContents.send('mpris', cmd);
  mprisPlayer.on('play',      fwd('play'));
  mprisPlayer.on('pause',     fwd('pause'));
  mprisPlayer.on('playpause', fwd('playpause'));
  mprisPlayer.on('stop',      fwd('stop'));
  mprisPlayer.on('next',      fwd('next'));
  mprisPlayer.on('previous',  fwd('previous'));

  ipcMain.on('mpris:update', (_, data) => {
    if (!mprisPlayer) return;
    if (data.status)   mprisPlayer.playbackStatus = data.status;
    if (data.metadata) mprisPlayer.metadata       = data.metadata;
  });
} catch {
  // mpris-service not installed — media key integration unavailable
  ipcMain.on('mpris:update', () => {});
}

// ── Clean ghost-window shutdown on quit ───────────────────────────────────────
// The ghost scraper module owns the BrowserWindow handle now; we just call
// into its lifecycle hook so it can destroy in-process.
app.on('will-quit', () => destroyGhostOnQuit());

// ── Last-resort exception logger ────────────────────────────────────────────
// The "Object has been destroyed" race that used to live here is fixed at
// the source: app/nugs-scraper.js wraps every awaited ghost call in an
// AbortController and bails cleanly when the hard timer fires. We keep a
// minimal logger so any genuinely unexpected throw still surfaces in stderr.
process.on('uncaughtException', err => {
  console.error('[main] uncaught exception:', err);
});


