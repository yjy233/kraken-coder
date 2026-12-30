import { checkGrant, selectedGrant, validateGrants, type ExtensionGrant } from './extension-grants.js'
import type { ExtensionPreview } from './extensions.js'
import type { HostStore } from './host-store.js'
import type { ProjectWorker } from './project-worker.js'
import type { ExtensionKind } from './shared.js'

type Dialogs = {
  choose(kind: ExtensionKind): Promise<string | undefined>
  confirm(path: string, preview: ExtensionPreview): Promise<boolean>
  checkWindow(): void
}

/** Called in the same per-project queue as startTurn, settings, and worker shutdown. */
export async function manageExtensions(store: HostStore, worker: Pick<ProjectWorker, 'activity' | 'project' | 'send'>, dialogs: Dialogs,
  method: 'addExtension' | 'changeExtension', value: unknown, action: unknown) {
  const { workspaceId } = worker.project
  const ensureIdle = () => {
    dialogs.checkWindow()
    if (worker.activity.length) throw new Error('请先完成项目任务、审批和待发消息')
  }
  ensureIdle()
  const previous = store.extensions(workspaceId)
  let grants = [...previous], candidate: ExtensionGrant | undefined
  if (method === 'addExtension') {
    if (value !== 'skill' && value !== 'plugin') throw new Error('无效的扩展类型')
    const path = await dialogs.choose(value)
    if (!path) return null
    ensureIdle()
    candidate = selectedGrant(path, value)
    store.checkExtensionPath(candidate.path)
    grants.push(candidate)
  } else {
    const source = previous.find(entry => entry.id === value)
    if (!source || (action !== 'enable' && action !== 'disable' && action !== 'remove')) throw new Error('无效的扩展操作')
    if (action === 'remove') grants = grants.filter(entry => entry !== source)
    else {
      const updated = { ...source, enabled: action === 'enable' }
      if (updated.enabled === source.enabled) return worker.send('extensions')
      grants[grants.indexOf(source)] = updated
      if (updated.enabled) candidate = updated
    }
  }
  if (candidate) {
    const preview: ExtensionPreview = await worker.send('previewExtension', candidate)
    candidate.name = preview.name
    validateGrants(grants)
    ensureIdle()
    if (candidate.kind === 'plugin' && !await dialogs.confirm(candidate.path, preview)) {
      return method === 'addExtension' ? null : worker.send('extensions')
    }
    checkGrant(candidate)
  }
  ensureIdle()
  store.saveExtensions(workspaceId, grants)
  try { await worker.send('setExtensions', grants) }
  catch (error) {
    store.saveExtensions(workspaceId, previous)
    throw error
  }
  return worker.send('extensions')
}
