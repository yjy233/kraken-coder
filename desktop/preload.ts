import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge, HostEvent, ServerFrame } from './shared.js'

// Only these functions cross context isolation. Never forward the native event.
async function invoke(method: string, ...args: unknown[]) {
  const reply = await ipcRenderer.invoke('kraken:request', method, args)
  if (!reply.ok) throw new Error(reply.message)
  return reply.value
}
const api: DesktopBridge = {
  localImage: (target, path, confirmOutside) => invoke('localImage', target, path, confirmOutside),
  chrome: (target, control) => invoke('chrome', target, control),
  browser: (target, control) => invoke('browser', target, control),
  bootstrap: () => invoke('bootstrap'),
  chooseProject: () => invoke('chooseProject'),
  openRecent: id => invoke('openRecent', id),
  forgetProject: id => invoke('forgetProject', id),
  sessions: id => invoke('sessions', id),
  archives: id => invoke('archives', id),
  archiveSession: target => invoke('archiveSession', target),
  restoreSession: target => invoke('restoreSession', target),
  deleteSession: target => invoke('deleteSession', target),
  createSession: id => invoke('createSession', id),
  listSchedules: id => invoke('listSchedules', id),
  saveSchedule: (workspace, input, id) => invoke('saveSchedule', workspace, input, id),
  scheduleAction: (workspace, id, action) => invoke('scheduleAction', workspace, id, action),
  extensions: id => invoke('extensions', id),
  addExtension: (id, kind) => invoke('addExtension', id, kind),
  changeExtension: (workspace, id, action) => invoke('changeExtension', workspace, id, action),
  saveSettings: (id, settings, key, mode, copy) => invoke('saveSettings', id, settings, key, mode, copy),
  retryKey: (id, baseUrl) => invoke('retryKey', id, baseUrl),
  keyStatus: (id, url, global) => invoke('keyStatus', id, url, global),
  listModels: (id, url, key, global) => invoke('listModels', id, url, key, global),
  getGoal: target => invoke('getGoal', target),
  goalAction: (target, action, objective) => invoke('goalAction', target, action, objective),
  startTurn: (target, text) => invoke('startTurn', target, text),
  approve: (target, id, approved) => invoke('approve', target, id, approved),
  answerQuestion: (target, id, answers) => invoke('answerQuestion', target, id, answers),
  cancelTurn: (target, id) => invoke('cancelTurn', target, id),
  agentAction: (target, turn, id, action, text) => invoke('agentAction', target, turn, id, action, text),
  cancelJob: (target, id) => invoke('cancelJob', target, id),
  queueInput: (target, turn, kind, text) => invoke('queueInput', target, turn, kind, text),
  removeInput: (target, id) => invoke('removeInput', target, id),
  resumeFollowUps: target => invoke('resumeFollowUps', target),
  watchSession(target, callback) {
    const id = crypto.randomUUID()
    let disposed = false
    let pending: ServerFrame[] | null = []
    const receive = (_: unknown, token: string, frame: ServerFrame) => {
      if (!disposed && token === id) {
        if (pending) pending.push(frame)
        else callback(frame)
      }
    }
    ipcRenderer.on('kraken:frame', receive)
    const dispose = () => {
      if (disposed) return
      disposed = true
      ipcRenderer.removeListener('kraken:frame', receive)
      void invoke('unwatch', id).catch(() => {})
    }
    const ready = invoke('watch', target, id).then((snapshot: ServerFrame) => {
      if (disposed) return
      callback(snapshot)
      for (const frame of pending ?? []) if (!disposed) callback(frame)
      pending = null
    }).catch(error => { dispose(); throw error })
    return { ready, dispose }
  },
  onHostEvent(callback) {
    const receive = (_: unknown, event: HostEvent) => callback(event)
    ipcRenderer.on('kraken:event', receive)
    return () => { ipcRenderer.removeListener('kraken:event', receive) }
  },
}
contextBridge.exposeInMainWorld('kraken', api)
