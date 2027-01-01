const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDesk', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getMobileInfo: (params) => ipcRenderer.invoke('app:mobile-info', params),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  openExternalUrl: (url) => ipcRenderer.invoke('billing:open-external', url),
  getPermissions: () => ipcRenderer.invoke('permissions:status'),
  openPermissionSettings: (kind) => ipcRenderer.invoke('permissions:open', kind),
  promptScreenPermission: () => ipcRenderer.invoke('permissions:prompt-screen'),
  checkScreenPermissionLive: () => ipcRenderer.invoke('permissions:check-screen-live'),
  resetMacPermissions: (kind) => ipcRenderer.invoke('permissions:reset-mac', kind),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
  requestMicAccess: () => ipcRenderer.invoke('permissions:request-mic'),
  listSources: () => ipcRenderer.invoke('capture:list-sources'),
  selectSource: (sourceInfo) => ipcRenderer.invoke('capture:select-source', sourceInfo),
  setSystemAudio: (enabled) => ipcRenderer.invoke('capture:set-audio', enabled),
  readLocalClipboard: () => ipcRenderer.invoke('clipboard:local-read'),
  writeLocalClipboard: (text) => ipcRenderer.invoke('clipboard:local-write', text),
  readHostClipboard: () => ipcRenderer.invoke('host:clipboard-read'),
  writeHostClipboard: (text) => ipcRenderer.invoke('host:clipboard-write', text),
  fileBegin: (params) => ipcRenderer.invoke('files:begin', params),
  fileChunk: (params) => ipcRenderer.invoke('files:chunk', params),
  fileFinish: (params) => ipcRenderer.invoke('files:finish', params),
  fileAbort: (params) => ipcRenderer.invoke('files:abort', params),
  revealFile: (savedPath) => ipcRenderer.invoke('files:reveal', savedPath),
  setLoginItem: (enabled) => ipcRenderer.invoke('app:set-login-item', enabled),
  getElevationStatus: () => ipcRenderer.invoke('elevation:status'),
  relaunchAsAdmin: () => ipcRenderer.invoke('elevation:relaunch'),
  listDisplayModes: () => ipcRenderer.invoke('display:list-modes'),
  setDisplayMode: (mode) => ipcRenderer.invoke('display:set-mode', mode),
  restoreDisplayMode: () => ipcRenderer.invoke('display:restore'),
  setHostSessionState: (state) => ipcRenderer.send('host:session-state', state),
  setKeepAwake: (enabled) => ipcRenderer.invoke('host:keep-awake', enabled),
  notifyUnattendedConnected: (info) => ipcRenderer.send('host:unattended-connected', info),
  sendRemoteInput: (payload) => ipcRenderer.send('remote-input', payload),
  notifyIncomingRequest: (info) => ipcRenderer.send('host:incoming-request', info),
  reportSmokeResult: (result) => ipcRenderer.send('smoke:result', result),
  onTrayAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('tray:action', handler);
    return () => ipcRenderer.removeListener('tray:action', handler);
  },
  getUpdaterState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdaterState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('updater:state', handler);
    return () => ipcRenderer.removeListener('updater:state', handler);
  },
});
