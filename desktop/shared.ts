import type { ReasoningEffort } from '../src/config.js'
import type { ServerFrame, SessionSummary, TurnState, PendingInput, ExtensionInventory, QuestionAnswer } from '../src/server/protocol.js'
export type { ServerFrame, SessionSummary, TurnState, PendingInput, ExtensionInventory }
export type ExtensionKind = 'skill' | 'plugin'
export type ExtensionAction = 'enable' | 'disable' | 'remove'
export type ExtensionSource = {
  id: string; kind: ExtensionKind; name: string; path: string; enabled: boolean; error?: string
}
export type DesktopExtensions = ExtensionInventory & { sources: ExtensionSource[] }
export type Settings = {
  provider: 'demo' | 'compatible' | 'responses'
  model: string
  reasoningEffort: ReasoningEffort
  contextWindowTokens: number | null
  contextChars: number
  contextCompactRatio: number
  baseUrl: string
  approval: 'ask' | 'read-only' | 'auto-review' | 'workspace-write' | 'full-auto'
  allowShell: boolean
}
export type ModelConfig = Pick<Settings, 'provider' | 'model' | 'baseUrl'>
export type ModelMode = 'project' | 'global' | 'setGlobal'
export type Project = { workspaceId: string; name: string; path: string; lastSession?: string; settings: Settings; useGlobalModel?: boolean }
export type Target = { workspaceId: string; sessionId: string }
export type Activity = { sessionId: string; running: boolean; approvals: number; questions?: number; jobs: number; inputs: number; wakePending: boolean }
export type ActivityMap = Record<string, Activity[]>
export type ChromeControl = { action: 'open' | 'focus' | 'close' | 'status' }
export type ChromeState = { open: boolean }
export type BrowserState = {
  url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error?: string; agent?: string
}
export type BrowserControl =
  | { action: 'layout'; bounds: { x: number; y: number; width: number; height: number } | null }
  | { action: 'navigate' | 'open-link'; url: string }
  | { action: 'back' | 'forward' | 'reload' | 'stop' | 'clear' }
export type GoalState = {
  objective: string; status: 'active' | 'paused' | 'completed' | 'blocked' | 'cancelled'; turns: number; reason?: string
}
export type GoalAction = 'start' | 'pause' | 'resume' | 'cancel'
/** Epoch milliseconds for instants, local HH:mm for recurring calendar times. */
export type ScheduleCadence =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; minutes: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; days: number[] }
export type ScheduleInput = { name: string; prompt: string; cadence: ScheduleCadence }
export type ScheduleRun = {
  startedAt: number
  status: 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  sessionId?: string
  error?: string
}
export type ScheduledTask = ScheduleInput & { id: string; enabled: boolean; nextRun: number | null; runs: ScheduleRun[] }
export type ScheduleAction = 'pause' | 'resume' | 'run' | 'delete'
export type HostEvent =
  | { type: 'schedules'; workspaceId: string }
  | { type: 'goal'; target: Target; goal: GoalState }
  | { type: 'chrome-state'; target: Target; state: ChromeState }
  | { type: 'browser-open'; target: Target }
  | { type: 'browser-state'; target: Target; state: BrowserState }
  | { type: 'activity'; activity: ActivityMap }
  | { type: 'focus'; target: Target }
  | { type: 'disconnected'; workspaceId: string; message: string }
export type KeyStatus = { hasKey: boolean; temporaryKey: boolean; keyUnavailable?: boolean }
export type ProjectView = KeyStatus & {
  project: Project; sessions: SessionSummary[]; globalModel?: ModelConfig; localModel: ModelConfig
}
export interface DesktopBridge {
  localImage(target: Target, path: string, confirmOutside?: boolean): Promise<{ data?: string; outside?: boolean }>
  chrome(target: Target, control: ChromeControl): Promise<ChromeState>
  browser(target: Target, control: BrowserControl): Promise<BrowserState>
  bootstrap(): Promise<{ projects: Project[]; activity: ActivityMap }>
  chooseProject(): Promise<ProjectView | null>
  openRecent(workspaceId: string): Promise<ProjectView>
  forgetProject(workspaceId: string): Promise<void>
  sessions(workspaceId: string): Promise<SessionSummary[]>
  archives(workspaceId: string): Promise<SessionSummary[]>
  archiveSession(target: Target): Promise<void>
  restoreSession(target: Target): Promise<void>
  deleteSession(target: Target): Promise<void>
  createSession(workspaceId: string): Promise<SessionSummary>
  listSchedules(workspaceId: string): Promise<ScheduledTask[]>
  saveSchedule(workspaceId: string, input: ScheduleInput, id?: string): Promise<ScheduledTask[]>
  scheduleAction(workspaceId: string, id: string, action: ScheduleAction): Promise<ScheduledTask[]>
  extensions(workspaceId: string): Promise<DesktopExtensions>
  addExtension(workspaceId: string, kind: ExtensionKind): Promise<DesktopExtensions | null>
  changeExtension(workspaceId: string, id: string, action: ExtensionAction): Promise<DesktopExtensions>
  watchSession(target: Target, onFrame: (frame: ServerFrame) => void): {
    ready: Promise<void>
    dispose(): void
  }
  onHostEvent(callback: (event: HostEvent) => void): () => void
  getGoal(target: Target): Promise<GoalState | null>
  goalAction(target: Target, action: GoalAction, objective?: string): Promise<void>
  startTurn(target: Target, message: string): Promise<TurnState>
  approve(target: Target, approvalId: string, approved: boolean): Promise<void>
  answerQuestion(target: Target, questionId: string, answers: QuestionAnswer[] | null): Promise<void>
  cancelTurn(target: Target, turnId: string): Promise<void>
  agentAction(target: Target, turnId: string, agentId: string, action: 'send' | 'followup' | 'interrupt', message?: string): Promise<void>
  cancelJob(target: Target, jobId: string): Promise<void>
  queueInput(target: Target, turnId: string, kind: PendingInput['kind'], message: string): Promise<PendingInput>
  removeInput(target: Target, inputId: string): Promise<void>
  resumeFollowUps(target: Target): Promise<TurnState>
  // No key argument keeps the existing key for the same endpoint. An empty string deletes it.
  saveSettings(workspaceId: string, settings: Settings, apiKey?: string, mode?: ModelMode, copyProjectKey?: boolean): Promise<ProjectView>
  retryKey(workspaceId: string, baseUrl: string): Promise<void>
  keyStatus(workspaceId: string, baseUrl: string, global: boolean): Promise<KeyStatus>
  listModels(workspaceId: string, baseUrl: string, apiKey?: string, global?: boolean): Promise<string[]>
}
declare global { interface Window { kraken: DesktopBridge } }
