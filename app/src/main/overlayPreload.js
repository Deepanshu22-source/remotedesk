const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoteDeskOverlay', {
  requestState: () => ipcRenderer.invoke('overlay:get-state'),
  togglePause: () => ipcRenderer.send('overlay:pause-toggle'),
  stopSharing: () => ipcRenderer.send('overlay:stop-sharing'),
  openMainWindow: () => ipcRenderer.send('overlay:open-app'),
  onState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('overlay:state', handler);
    return () => ipcRenderer.removeListener('overlay:state', handler);
  },
});
