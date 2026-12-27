import type { ServerFrame, SessionSummary, TurnState, PendingInput, ExtensionInventory } from '../src/server/protocol.js'
export type { ServerFrame, SessionSummary, TurnState, PendingInput, ExtensionInventory }
export type Settings = {
  provider: 'demo' | 'compatible' | 'responses'
  model: string
  baseUrl: string
  approval: 'ask' | 'read-only' | 'auto-review' | 'workspace-write' | 'full-auto'
  allowShell: boolean
}
export type Project = { workspaceId: string; name: string; path: string; lastSession?: string; settings: Settings }
export type Target = { workspaceId: string; sessionId: string }
export type Activity = { sessionId: string; running: boolean; approvals: number; jobs: number; inputs: number; wakePending: boolean }
export type ActivityMap = Record<string, Activity[]>
export type HostEvent =
  | { type: 'activity'; activity: ActivityMap }
  | { type: 'focus'; target: Target }
  | { type: 'disconnected'; workspaceId: string; message: string }
export type ProjectView = { project: Project; sessions: SessionSummary[]; hasKey: boolean; temporaryKey: boolean }
export interface DesktopBridge {
  bootstrap(): Promise<{ projects: Project[]; activity: ActivityMap }>
  chooseProject(): Promise<ProjectView | null>
  openRecent(workspaceId: string): Promise<ProjectView>
  forgetProject(workspaceId: string): Promise<void>
  sessions(workspaceId: string): Promise<SessionSummary[]>
  createSession(workspaceId: string): Promise<SessionSummary>
  extensions(workspaceId: string): Promise<ExtensionInventory>
  watchSession(target: Target, onFrame: (frame: ServerFrame) => void): {
    ready: Promise<void>
    dispose(): void
  }
  onHostEvent(callback: (event: HostEvent) => void): () => void
  startTurn(target: Target, message: string): Promise<TurnState>
  approve(target: Target, approvalId: string, approved: boolean): Promise<void>
  cancelTurn(target: Target, turnId: string): Promise<void>
  agentAction(target: Target, turnId: string, agentId: string, action: 'send' | 'followup' | 'interrupt', message?: string): Promise<void>
  cancelJob(target: Target, jobId: string): Promise<void>
  queueInput(target: Target, turnId: string, kind: PendingInput['kind'], message: string): Promise<PendingInput>
  removeInput(target: Target, inputId: string): Promise<void>
  resumeFollowUps(target: Target): Promise<TurnState>
  // No key argument keeps the existing key for the same endpoint. An empty string deletes it.
  saveSettings(workspaceId: string, settings: Settings, apiKey?: string): Promise<ProjectView>
  listModels(workspaceId: string, baseUrl: string, apiKey?: string): Promise<string[]>
}
declare global { interface Window { kraken: DesktopBridge } }
