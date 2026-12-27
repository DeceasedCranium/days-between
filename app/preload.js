const { contextBridge, ipcRenderer } = require('electron');

// Only these channels may be used through the generic send/on/off bridge.
// Anything else is dropped so a compromised renderer can't reach arbitrary
// main-process handlers.
const SEND_CHANNELS = new Set(['player-update', 'notify-track', 'wctl', 'mini-mode', 'full-mode']);
const RECV_CHANNELS = new Set(['start-live-stream', 'cast-status', 'media', 'lfm:session-invalid', 'app:release-audio']);

contextBridge.exposeInMainWorld('ipc', {
  send:         (channel, data)           => { if (SEND_CHANNELS.has(channel)) ipcRenderer.send(channel, data); },
  on:           (channel, fn)             => { if (RECV_CHANNELS.has(channel)) ipcRenderer.on(channel, (_, ...args) => fn(...args)); },
  off:          (channel)                 => { if (RECV_CHANNELS.has(channel)) ipcRenderer.removeAllListeners(channel); },
  castDiscover: ()                        => ipcRenderer.invoke('cast:discover'),
  castConnect:  (host, port)              => ipcRenderer.invoke('cast:connect', { host, port }),
  castLoad:     (url, ct, title, artUrl)  => ipcRenderer.invoke('cast:load', { url, contentType: ct, title, artUrl }),
  castPause:    ()                        => ipcRenderer.invoke('cast:pause'),
  castPlay:     ()                        => ipcRenderer.invoke('cast:play'),
  castSeek:     (secs)                    => ipcRenderer.invoke('cast:seek', secs),
  castStop:     ()                        => ipcRenderer.invoke('cast:stop'),
  openUrl:      (url)                     => ipcRenderer.send('open-url', url),
  mprisUpdate:  (data)                    => ipcRenderer.send('mpris:update', data),
  onMpris:      (fn)                      => ipcRenderer.on('mpris', (_, cmd) => fn(cmd)),
  scrapeNugsHtml:    (url)                => ipcRenderer.invoke('scrape-nugs-html', url),
  extractNugsStream: (url)               => ipcRenderer.invoke('extract-nugs-stream', url),
  injectNugsHtml:   (html)               => ipcRenderer.invoke('inject-nugs-html', html),
  getLfmKey:        ()                    => ipcRenderer.invoke('config:lfm-key'),
  getSetlistFmKey:  ()                    => ipcRenderer.invoke('config:setlistfm-key'),
  lfmGetToken:  ()                        => ipcRenderer.invoke('lastfm:get-token'),
  lfmGetSession:(token)                   => ipcRenderer.invoke('lastfm:get-session', token),
  lfmNowPlaying:(p)                       => ipcRenderer.invoke('lastfm:now-playing', p),
  lfmScrobble:  (p)                       => ipcRenderer.invoke('lastfm:scrobble', p),
  downloadTrack:(payload)                 => ipcRenderer.invoke('download-track', payload),
  appVersion:   ()                        => ipcRenderer.invoke('app:get-version'),
  // Download-folder management (Settings → Data → Downloads folder)
  getDownloadDir:    ()                   => ipcRenderer.invoke('app:get-download-dir'),
  pickDownloadDir:   ()                   => ipcRenderer.invoke('app:pick-download-dir'),
  resetDownloadDir:  ()                   => ipcRenderer.invoke('app:reset-download-dir'),
  revealDownloadDir: ()                   => ipcRenderer.invoke('app:reveal-download-dir'),
});
