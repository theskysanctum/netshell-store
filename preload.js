'use strict'

// The renderer never touches the network, the filesystem or PowerShell: it asks the main process
// over these channels, and receives download progress as an event.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('netstarStore', {
  // The launcher's palette, typeface and view, so this window wears the shell's own clothes.
  prefs: () => ipcRenderer.invoke('shell:prefs'),
  accent: () => ipcRenderer.invoke('theme:accent'),
  state: () => ipcRenderer.invoke('store:state'),
  pickRoot: (kind) => ipcRenderer.invoke('store:pick-root', kind),
  setToken: (token) => ipcRenderer.invoke('store:set-token', token),
  install: (id) => ipcRenderer.invoke('store:install', id),
  remove: (id) => ipcRenderer.invoke('store:remove', id),
  wire: (id) => ipcRenderer.invoke('store:wire', id),
  installProgram: (id) => ipcRenderer.invoke('store:install-program', id),
  removeProgram: (id) => ipcRenderer.invoke('store:remove-program', id),
  onProgress: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('store:progress', listener)
    return () => ipcRenderer.removeListener('store:progress', listener)
  },
})
