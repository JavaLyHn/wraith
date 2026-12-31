import { app, BrowserWindow, ipcMain, dialog, Notification, shell, session, screen, Menu } from 'electron'
import path from 'path'
import os from 'os'
import { fileURLToPath } from 'url'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import readline from 'readline'
import { JsonRpcClient } from '../shared/jsonRpcClient'
import { resolveBackendCommand, defaultJarPath } from './backend'
import { computeUpdate, describeHttpError, type GhRelease } from './updateCheck'
import { mainWindowChrome } from './mainWindowChrome'
import fs from 'fs'
import {
  resolvePersistedWorkspace,
  persistWorkspace,
  upsertProject,
  removeProject,
  renameProject,
  setProjectStarred,
  reorderProject,
  projectViews,
  seedProjectsIfEmpty,
  seedProjectsFromJson,
  readPetConfig,
  writePetConfig,
  readCloseMode,
  writeCloseMode,
  readSettings,
  type PetConfig,
} from './settings'
import { createTray, destroyTray, trayAlive } from './tray'
import type { BackendEvent, CloseExecutePayload, ActivitySnapshot, DurableTaskView } from '../shared/types'
import {
  readTasks as autoReadTasks,
  readRuns as autoReadRuns, readLastPanelOpenedAt, writeLastPanelOpenedAt, badgeVisible,
  sweepNonTerminalRuns,
} from './automationsStore'
import { mapLegacyTask, needsMigration } from './automationMigration'
import type { LegacyAutomationTask } from './automationMigration'
import type { AutomationTask, AutomationRun, AutomationEvent } from '../shared/types'
import type { SkillUpsertPayload } from '../shared/types'
import { resolveInterruptTurnId } from './interruptTurnId'
import { submitActivityTurn } from './activitySubmission'
import { refreshActivitySources } from './activitySourceRefresh'
import { shouldForwardNotification, MULTI_SESSION_FILTER_ENABLED } from './notificationFilter'
import { GatewayManager } from './gatewayManager'
import { PtyManager } from './pty'
import type { GatewayEvent } from '../shared/gateway'
import { shouldDismissSplash, buildSplashHtml, SPLASH_EXIT_MS } from './splash'
import { SPLASH_LOGO_DATA_URI } from './splashLogo'
import { listPets, importStaticImage, importPackage, removePet, previewDataUrl } from './petStore'
import type { PetImportResult, PetSource } from '../shared/pets'
import { petStateFromEvent } from '../shared/petState'
import { buildPetMenuTemplate } from '../shared/petWindow'
import {
  initPetWindow, syncPetWindow, destroyPetWindow, getPetWindow,
  pushPetConfig, pushPetPreview, pushPetSignal, type PetPreviewPayload,
  petWindowMoveTo, petWindowDragStart, petWindowDragMove, petWindowDragEnd, petWindowResizeToScale, petWindowResetPosition, toElectronMenu,
} from './petWindow'
import { runPetdexInstall } from './petInstall'
import { detectEditors, detectWindowsEditors, uniqueDownloadName, performUndo, resolveOpenWithPlan } from './fileOpen'
import type { EditorApp } from '../shared/editors'
import { documentsDir, ensureDocumentsDir, listDocuments, resolveInVault, addDocuments, removeDocument } from './documents'
import { requestGitStatus } from './gitStatusBridge'
import * as fileX from './fileExplorer'
import {
  ActivityStore,
  enrichActivitySnapshot,
  isDurableTaskSnapshot,
  sessionStatusForNotification,
  shouldPromoteSessionIdentity,
} from './activityStore'
import { registerActivityIpc } from './activityIpc'
import { getSessionHistory, addToSessionHistory, clearSessionHistory } from './inputHistoryStore'
import { IPC } from '../shared/ipcChannels'

// T12 多会话过滤门控 MULTI_SESSION_FILTER_ENABLED 现由 notificationFilter.ts 导出
// (v1 必须保持 false;单测锁定其值防误翻)。

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// Dock 提示/菜单栏/关于面板显示 "Wraith"(dev 下 app.name 否则回落为 "Electron";
// 打包版由 electron-builder productName 处理)。
// 注意:app.setName() 会改变默认 userData 目录(→ …/Application Support/Wraith),
// 从而丢失原有 settings(workspace/projects 等,dev 原本在 …/wraith-desktop)。
// 因此先捕获 setName 前的真实 userData,setName 后再显式钉回,保证数据连续性。
const preservedUserData = app.getPath('userData')
app.setName('Wraith')
app.setPath('userData', preservedUserData)

// E2E:userData 重定向到临时目录,settings 读写不污染真实应用数据(晚于上面,故覆盖生效)
if (process.env['WRAITH_E2E_USERDATA']) {
  app.setPath('userData', process.env['WRAITH_E2E_USERDATA'])
}

// ---------------------------------------------------------------------------
// 主进程未捕获异常兜底(尽早注册):精确吞掉 Electron 已知的无害竞态,其余照常记录。
// 现象:visibleOnAllWorkspaces 的桌宠 NSPanel(及 splash 等)在退出/切 Space 期间被销毁后,
// macOS 仍投递一个可见性通知,Electron 内部 visibilityChanged 监听器去访问已销毁窗口 →
// 抛 "Object has been destroyed"(栈含 visibilityChanged)。它发生在窗口 teardown、无副作用,
// 但主进程原本无 handler → 整个进程崩、弹 "Uncaught Exception"(用户实测遇到)。这里只吞这一个
// 精确签名(消息 + 栈双判),其余异常打印到 stderr 暴露真实问题,不让单个 stray 异常崩掉整个 App。
// destroyPetWindow 侧已做「摘监听 + 同步 destroy」从源头收敛触发,此兜底覆盖任何残余竞态。
// ---------------------------------------------------------------------------
process.on('uncaughtException', (err) => {
  const msg = err instanceof Error ? err.message : String(err)
  const stack = err instanceof Error ? (err.stack ?? '') : ''
  if (msg.includes('Object has been destroyed') && stack.includes('visibilityChanged')) return
  console.error('[wraith] uncaughtException:', err)
})

// ---------------------------------------------------------------------------
// State — kept in module scope (single main process, single window)
// ---------------------------------------------------------------------------

let mainWindow: BrowserWindow | null = null
let splashWindow: BrowserWindow | null = null
let backendConnected = false
let mainContentReady = false // 主窗渲染层首帧画好(ready-to-show);splash 要等它为 true 才散,避免揭开空灰主窗
let child: ChildProcessWithoutNullStreams | null = null
let client: JsonRpcClient | null = null

/** Last sessionId returned by session.start. */
let currentSessionId: string | null = null
/** Last turnId returned by turn.submit. */
let currentTurnId: string | null = null
/** turn.submit result available before its awaiting renderer callback resumes. */
let pendingSubmissionTurnId: string | null = null
/** Workspace follows session.start so a submitted turn has a local project target. */
let currentSessionProjectPath = ''
const activityStore = new ActivityStore()

const defaultJar = defaultJarPath(os.homedir())

/** In-memory high-water mark for desktop-notify polling (Part D). */
// only notify runs that complete after app-open; avoids re-notifying历史 runs on cold start
let notifyPollLastSeen = Date.now()
let notifyPollTimer: ReturnType<typeof setInterval> | null = null

/** 用户已确认退出(通过关闭对话框或托盘菜单);用于绕过 mainWindow.on('close') 拦截,避免循环。 */
let isQuitting = false

let gatewayManager: GatewayManager | null = null
let ptyManager: PtyManager | null = null

function pushGateway(evt: GatewayEvent): void {
  try {
    mainWindow?.webContents.send('wraith:gateway-event', evt)
  } catch { /* window destroyed — 静默降级 */ }
}

function pushAutomation(evt: AutomationEvent): void {
  try {
    mainWindow?.webContents.send('wraith:automation-event', evt)
  } catch { /* window destroyed — 静默降级 */ }
}

/** Only changed snapshots are pushed; initial state is read through wraith:activityList. */
function updateActivity(mutation: () => ActivitySnapshot): void {
  const before = JSON.stringify(activityStore.snapshot(100))
  const after = mutation()
  if (JSON.stringify(after) === before) return
  try {
    mainWindow?.webContents.send('wraith:activity-event', after)
  } catch { /* window destroyed — best effort */ }
}

function sessionIdFromNotification(params: unknown): string | null {
  if (!params || typeof params !== 'object') return null
  const value = (params as { sessionId?: unknown }).sessionId
  return typeof value === 'string' ? value : null
}

function turnIdFromNotification(params: unknown): string | null {
  if (!params || typeof params !== 'object') return null
  const value = (params as { turnId?: unknown }).turnId
  return typeof value === 'string' ? value : null
}

function updateActivityForNotification(method: string, params: unknown): void {
  const status = sessionStatusForNotification(method)
  if (!status) return
  const reportedSessionId = sessionIdFromNotification(params)
  if (!reportedSessionId) return
  if (shouldPromoteSessionIdentity(
    currentSessionId,
    currentTurnId,
    reportedSessionId,
    turnIdFromNotification(params),
    pendingSubmissionTurnId,
  )) {
    updateActivity(() => activityStore.promoteSession(currentSessionId!, reportedSessionId))
    currentSessionId = reportedSessionId
  }
  if (status === 'failed') {
    const message = params && typeof params === 'object' && typeof (params as { message?: unknown }).message === 'string'
      ? (params as { message: string }).message
      : params && typeof params === 'object' && typeof (params as { error?: unknown }).error === 'string'
        ? (params as { error: string }).error
        : undefined
    updateActivity(() => activityStore.updateSession(reportedSessionId, { status, error: message }))
    return
  }
  updateActivity(() => activityStore.updateSession(reportedSessionId, { status }))
}

function registerTaskActivities(tasks: DurableTaskView[]): void {
  for (const task of tasks) updateActivity(() => activityStore.registerTask(task))
}

function registerAutomationActivities(runs: AutomationRun[]): void {
  for (const run of runs) updateActivity(() => activityStore.registerAutomation(run))
}

function markActivitySourceStale(kind: 'task' | 'automation', error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error)
  updateActivity(() => activityStore.markSourceStale(kind, reason))
}

function clearActivitySourceStale(kind: 'task' | 'automation'): void {
  updateActivity(() => activityStore.clearSourceStale(kind))
}

function pushBadge(): void {
  // Best-effort: ask daemon for current runs; fall back to local legacy file if client not ready.
  const ud = app.getPath('userData')
  const lastPanelOpenedAt = readLastPanelOpenedAt(ud)
  if (client) {
    client.request('automations.runs', {}).then((res) => {
      const r = res as { runs?: AutomationRun[] }
      const runs = r.runs ?? []
      pushAutomation({ kind: 'badge', show: badgeVisible(runs, lastPanelOpenedAt) })
    }).catch(() => {
      // daemon not ready yet — fall back to local legacy file
      try {
        pushAutomation({ kind: 'badge', show: badgeVisible(autoReadRuns(ud), lastPanelOpenedAt) })
      } catch { /* 降级 */ }
    })
  } else {
    try {
      pushAutomation({ kind: 'badge', show: badgeVisible(autoReadRuns(ud), lastPanelOpenedAt) })
    } catch { /* 降级 */ }
  }
}

function notifyOS(title: string, body: string): void {
  // 通知权限被拒/不支持:静默降级(红点仍然工作,spec §7)
  try {
    if (Notification.isSupported()) {
      const n = new Notification({ title, body })
      n.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show()
          pushAutomation({ kind: 'open-panel' })
        }
      })
      n.show()
    }
  } catch { /* 降级 */ }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// C1 flake investigation: deterministic trace of notification forwarding.
// When WRAITH_E2E_DEBUG_LOG is set, append `<ts> FWD <method>` right before we
// forward each server-push notification to the renderer (synchronous append so
// nothing is lost to buffering under load).
const e2eDebugLogPath = process.env['WRAITH_E2E_DEBUG_LOG']
function e2eDebugLog(method: string): void {
  if (!e2eDebugLogPath) return
  try {
    fs.appendFileSync(e2eDebugLogPath, `${Date.now()} FWD ${method}\n`)
  } catch {
    /* ignore */
  }
}

function sendEvent(evt: BackendEvent): void {
  if (evt.kind === 'notification') e2eDebugLog(evt.method)
  mainWindow?.webContents.send('wraith:event', evt)
  const sig = petStateFromEvent(evt)
  if (sig) pushPetSignal(sig)
}

/**
 * Spawn (or re-spawn) the backend child process and wire JsonRpcClient to it.
 * Safe to call multiple times (previous child is killed first if alive).
 */
function spawnBackend(): void {
  // 重启/替换前先把旧连接完整标成断开。只 kill 子进程而不发 disconnected，renderer
  // 会一直停在 connected，useStartup 就没有机会重新 initialize/startSession/resume。
  // 同时先拒绝旧 RPC，避免它们在新 backend 上留下永远 pending 的 promise。
  const previousChild = child
  const previousClient = client
  if (previousChild || previousClient) {
    backendConnected = false
    currentTurnId = null
    pendingSubmissionTurnId = null
    sendEvent({ kind: 'connection', state: 'disconnected' })
    previousClient?.rejectAll('backend restarting')
  }

  // Kill previous child if any
  if (previousChild) {
    try {
      previousChild.kill()
    } catch {
      // ignore
    }
    child = null
  }
  client = null

  const { cmd, args } = resolveBackendCommand(process.env, defaultJarPath(os.homedir()), app.isPackaged ? { resourcesPath: process.resourcesPath } : undefined)

  const proc = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'pipe']
  }) as ChildProcessWithoutNullStreams

  child = proc

  // Create a new client bound to this child's stdin.
  const rpcClient = new JsonRpcClient((line) => {
    if (!proc.killed && proc.stdin.writable) {
      proc.stdin.write(line + '\n')
    }
  })
  client = rpcClient

  // Forward server-push notifications to renderer.
  // T12 防御性会话过滤:MULTI_SESSION_FILTER_ENABLED = false 时始终放行(v1 byte-identical)。
  // v1 会话 id 于 turn.completed 时从 sess_… 换为持久化 id(20260703T…),
  // 若门控开启将误丢弃 turn.completed 导致 turn 永卡 running。
  // 启用前须先在 turn.completed / resumeSession 处同步 currentSessionId 为持久化 id。
  // TODO(resume-sync): wraith:resumeSession 也需要在启用前将 currentSessionId 同步为持久化 id。
  rpcClient.onNotification((method, params) => {
    // 自动化审批红点:daemon 化(407e44f 移除本地 scheduler)后,挂起审批的红点推送随本地
    // 调度器一并丢失,只剩 30s pollAndNotify(仅终态 run)。这里在收到 daemon 的 approval.requested
    // 时补一次 pushBadge——badge 由 badgeVisible(runs) 从 automations.runs 现拉重算,仅当确有
    // waiting_approval 的自动化 run 才点亮,交互式审批(无对应自动化 run)不受影响。会话过滤仅决定
    // 是否转发给 renderer,红点属全局自动化态,故置于过滤门之前。
    if (method === 'approval.requested') pushBadge()
    updateActivityForNotification(method, params)
    if (!shouldForwardNotification(currentSessionId, params, MULTI_SESSION_FILTER_ENABLED)) return
    sendEvent({ kind: 'notification', method, params })
  })

  // Read child stdout line-by-line → JsonRpcClient.handleLine.
  const rl = readline.createInterface({ input: proc.stdout })
  rl.on('line', (line) => {
    rpcClient.handleLine(line)
  })

  // Route child stderr to main's stderr (never feed into handleLine).
  proc.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk)
  })

  // 首次启动可以立即宣布 connected;替换旧进程则留一个事件循环边界,确保 renderer
  // 先观察到 disconnected 再观察到 connected,从而触发唯一的重连 effect。
  const announceConnected = () => {
    if (client !== rpcClient) return
    backendConnected = true
    sendEvent({ kind: 'connection', state: 'connected' })
  }
  if (previousChild || previousClient) setImmediate(announceConnected)
  else announceConnected()

  // Disconnect handlers — all paths must reject pending + notify renderer.
  function handleDisconnect(): void {
    // Guard: only fire once per spawn.
    if (client !== rpcClient) return
    backendConnected = false
    currentTurnId = null
    pendingSubmissionTurnId = null
    client = null
    child = null
    updateActivity(() => activityStore.markStale('backend disconnected'))
    sendEvent({ kind: 'connection', state: 'disconnected' })
    rpcClient.rejectAll('backend disconnected')
  }

  proc.on('exit', handleDisconnect)
  proc.on('error', handleDisconnect)
  rl.on('close', handleDisconnect)
}

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------

function createWindow(): void {
  const preloadPath = path.join(__dirname, '../preload/index.cjs')

  // 首页开局铺满主显示器工作区(菜单栏下、Dock 上),与 splash 一致的"满屏"观感;
  // 仍是普通可缩放/可移动窗口(保留窗口控制)。E2E 用固定尺寸,避免受运行环境屏幕影响。
  const isE2E = process.env['WRAITH_E2E'] === '1'
  const wa = screen.getPrimaryDisplay().workArea
  const bounds = isE2E
    ? { width: 1200, height: 800 }
    : { x: wa.x, y: wa.y, width: wa.width, height: wa.height }

  mainWindow = new BrowserWindow({
    ...bounds,
    show: false,
    // dev: show WR icon instead of Electron atom; packaged macOS: dock icon comes from .icns
    icon: app.isPackaged ? undefined : path.join(__dirname, '../../build/icon-512.png'),
    ...mainWindowChrome(process.platform),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath,
      webviewTag: true
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // I-5: 重启后红点恢复——首帧加载完即按当前 runs 推一次 badge(pushBadge 内部已 try/catch)
  mainWindow.webContents.on('did-finish-load', () => pushBadge())

  // splash 何时散去要等主窗"内容真的画好了"(ready-to-show 是 Electron 专为"首帧渲染完、
  // 可无白屏地显示"设计的信号)。否则 splash 一散,揭开的是还没渲染的空毛玻璃主窗(灰屏、
  // 无 logo,重型 JS bundle 加载那几秒尤其明显)——即用户看到的"加载没 logo"。置 show:false
  // 让主窗在幕后画好,ready-to-show 后才允许散 splash,logo 就能一路陪到内容就绪再淡出。
  mainWindow.once('ready-to-show', () => { mainContentReady = true })

  // 窗口控制:自绘窗控(Windows 无边框)需要感知最大化状态切换,推给渲染层同步图标
  mainWindow.on('maximize', () => mainWindow?.webContents.send('wraith:win:maximizeChanged', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('wraith:win:maximizeChanged', false))

  // 关闭拦截:不直接 close,而是阻止默认行为 → 通知 renderer 决策(弹确认对话框或按已记住的 closeMode 直接执行)。
  // 例外:splash 阶段(主窗尚未 ready-to-show)、主窗已 hidden(挂后台中)、或 isQuitting(用户已确认退出)时放行。
  mainWindow.on('close', (e) => {
    if (isQuitting) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 主窗不可见(已挂后台)或内容未就绪(splash 阶段)时直接放行
    if (!mainWindow.isVisible() || !mainContentReady) return
    e.preventDefault()
    // 通知 renderer;若 closeMode 已记住非 ask,renderer 会直接回 execute,否则弹 modal
    try {
      mainWindow.webContents.send('wraith:close:request')
    } catch {
      // webContents 已销毁 → 兜底直接退出
      isQuitting = true
      mainWindow?.close()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

/** 显示主窗(幂等):splash 散去后调用。 */
function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    mainWindow.show()
  }
}

/**
 * 创建无边框启动窗:铺满主显示器工作区(菜单栏下、Dock 上),macOS 毛玻璃背景(vibrancy),
 * logo 居中。失败返回 null(绝不阻塞启动)。
 */
function createSplash(): BrowserWindow | null {
  try {
    const isMac = process.platform === 'darwin'
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea
    const win = new BrowserWindow({
      x, y, width, height,
      frame: false, roundedCorners: true,
      alwaysOnTop: true, hasShadow: false, resizable: false, movable: false,
      skipTaskbar: true, focusable: false,
      // macOS:毛玻璃(能透出模糊桌面);其它平台退回透明 + CSS 淡色
      ...(isMac
        ? { vibrancy: 'fullscreen-ui' as const, visualEffectState: 'active' as const }
        : { transparent: true, backgroundColor: '#00000000' }),
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    })
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildSplashHtml(SPLASH_LOGO_DATA_URI)))
    win.on('closed', () => { splashWindow = null })
    return win
  } catch {
    return null
  }
}

/** 在 ms 内把整窗透明度 1→0(逐帧 ~16ms,顺滑),然后关闭并回调(毛玻璃整窗淡出)。 */
function fadeOutAndClose(win: BrowserWindow, ms: number, onDone: () => void): void {
  const stepMs = 16
  const steps = Math.max(1, Math.round(ms / stepMs))
  let i = 0
  const timer = setInterval(() => {
    i++
    // ease-in-out 感:用平滑曲线而非线性,淡出更自然
    const p = i / steps
    const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2
    if (!win.isDestroyed()) win.setOpacity(Math.max(0, 1 - eased))
    if (i >= steps) {
      clearInterval(timer)
      if (!win.isDestroyed()) win.close()
      onDone()
    }
  }, stepMs)
}

/** 散去 splash(幂等):主窗先现身于 splash 之下 → logo 幽灵散去 + 整窗淡出 → 关闭。 */
let splashDismissed = false
function dismissSplash(): void {
  if (splashDismissed) return
  splashDismissed = true
  const s = splashWindow
  if (s && !s.isDestroyed()) {
    showMainWindow()   // 主窗在毛玻璃 splash 之下就位,随 splash 淡出被揭开
    s.webContents.executeJavaScript('window.__dismiss && window.__dismiss()').catch(() => {})
    fadeOutAndClose(s, SPLASH_EXIT_MS, () => startPetWindowOnce()) // 淡出完成后再建桌宠窗
  } else {
    showMainWindow()
    startPetWindowOnce()
  }
}

/**
 * 启动时建桌宠窗(全程仅一次):必须等 splash 淡出完成、主窗首帧稳定后再建。
 * 建窗是几十毫秒级的主线程开销(透明置顶 NSPanel + loadURL + ready-to-show→show +
 * setAlwaysOnTop/setVisibleOnAllWorkspaces 等原生同步调用),若与 splash 的逐帧
 * setOpacity 淡出(fadeOutAndClose 的 setInterval)撞车,会把淡出卡成"顿一下直接跳首页"、
 * 连 logo 幽灵散去都来不及播——这正是"开启宠物后加载动画不丝滑"的根因。故一律推迟到
 * 淡出回调里再建;deps 已在 whenReady 早处 initPetWindow 记好。再加 150ms 缓冲让主窗先稳住。
 */
let petStartScheduled = false
function startPetWindowOnce(): void {
  if (petStartScheduled) return
  petStartScheduled = true
  setTimeout(() => { void syncPetWindow(readPetConfig(app.getPath('userData'))) }, 150)
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------

// 窗口控制(Windows 无边框自绘窗控用;mac/Linux 调用无害)
ipcMain.handle(IPC.WRAITH_WIN_MINIMIZE, () => { mainWindow?.minimize() })
ipcMain.handle(IPC.WRAITH_WIN_TOGGLEMAXIMIZE, () => {
  if (!mainWindow) return
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
})
ipcMain.handle(IPC.WRAITH_WIN_CLOSE, () => { mainWindow?.close() })
ipcMain.handle(IPC.WRAITH_WIN_ISMAXIMIZED, () => !!mainWindow?.isMaximized())

// 关闭行为 IPC:
// - close:getMode: renderer 启动时读已记住的 closeMode,决定是否直接执行
// - close:execute: renderer 回传用户选择(弹 modal 后或直接按记住的 mode)
ipcMain.handle(IPC.WRAITH_CLOSE_GETMODE, () => {
  return readCloseMode(app.getPath('userData'))
})
ipcMain.handle(IPC.WRAITH_CLOSE_EXECUTE, async (_e, payload: CloseExecutePayload) => {
  const userData = app.getPath('userData')
  // 持久化 remember(仅当用户勾了「下次别问」)
  if (payload.remember === 'background' || payload.remember === 'quit') {
    writeCloseMode(userData, payload.remember)
  }
  if (payload.mode === 'background') {
    // 挂后台:hide 主窗 + 创建托盘;后端 Java / pty / 通知轮询全部继续运行
    try {
      mainWindow?.hide()
    } catch {
      // best-effort
    }
    if (!trayAlive()) {
      createTray(() => mainWindow)
    }
    return
  }
  // mode === 'quit':真正退出。设置 isQuitting 绕过 close 拦截,触发 will-quit 走原 cleanup。
  isQuitting = true
  app.quit()
})

// 设置面板「恢复询问」:把 closeMode 重置为 'ask',下次关窗重新弹确认框。
ipcMain.handle(IPC.WRAITH_CLOSE_RESETMODE, () => {
  writeCloseMode(app.getPath('userData'), 'ask')
})

// ── 输入历史:按会话持久化,供 Composer ↑/↓ 回显 ────────────────────────────
ipcMain.handle(IPC.WRAITH_INPUTHISTORY_GET, (_e, sessionId: string) => {
  return getSessionHistory(app.getPath('userData'), sessionId)
})

ipcMain.handle(IPC.WRAITH_INPUTHISTORY_ADD, (_e, sessionId: string, text: string) => {
  addToSessionHistory(app.getPath('userData'), sessionId, text)
})

ipcMain.handle(IPC.WRAITH_INPUTHISTORY_CLEAR, (_e, sessionId: string) => {
  clearSessionHistory(app.getPath('userData'), sessionId)
})

ipcMain.handle(IPC.WRAITH_INITIALIZE, async (_e, workspaceDir: string | null) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('initialize', { clientInfo: 'wraith-desktop', workspaceDir })
})

ipcMain.handle(IPC.WRAITH_STARTSESSION, async (_e, workspaceDir: string | null) => {
  if (!client) throw new Error('Backend not connected')
  const result = await client.request('session.start', { workspaceDir })
  const r = result as { sessionId: string }
  currentSessionId = r.sessionId
  currentSessionProjectPath = workspaceDir ?? ''
  return r
})

ipcMain.handle(IPC.WRAITH_SUBMITTURN, async (_e, input: string, attachments?: { path: string; kind: string }[], mode?: 'react' | 'plan' | 'team') => {
  if (!client) throw new Error('Backend not connected')
  const rpcClient = client
  return submitActivityTurn({
    store: activityStore,
    currentSessionId: () => currentSessionId,
    currentProjectPath: () => currentSessionProjectPath,
    request: (method, params, onResult) => rpcClient.request(method, params, onResult),
    setCurrentTurnId: turnId => { currentTurnId = turnId },
    setPendingTurnId: turnId => { pendingSubmissionTurnId = turnId },
    updateActivity,
  }, input, attachments, mode)
})

ipcMain.handle(IPC.WRAITH_PICKATTACHMENTS, async () => {
  // E2E 分支:WRAITH_E2E_ATTACH 是 JSON 数组 of paths,直接返回注入值。照 WRAITH_E2E_PICK 先例。
  if (process.env['WRAITH_E2E'] === '1' && process.env['WRAITH_E2E_ATTACH']) {
    let paths: string[] = []
    try { paths = JSON.parse(process.env['WRAITH_E2E_ATTACH']) as string[] } catch { /* 坏 JSON → 空 */ }
    const { attachmentKind } = await import('../shared/attachmentKind.js')
    return paths.map(p => ({
      path: p,
      name: path.basename(p),
      kind: attachmentKind(p)
    }))
  }
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
          { name: '文本 / 代码', extensions: ['txt', 'md', 'ts', 'tsx', 'js', 'jsx', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'sh', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
    : await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
          { name: '文本 / 代码', extensions: ['txt', 'md', 'ts', 'tsx', 'js', 'jsx', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'sh', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
  if (result.canceled || result.filePaths.length === 0) return []
  const { attachmentKind } = await import('../shared/attachmentKind.js')
  return result.filePaths.map(p => ({
    path: p,
    name: path.basename(p),
    kind: attachmentKind(p)
  }))
})

// 粘贴图片:renderer 只有内存 blob、无磁盘路径,先落临时文件再走附件通道。
let pastedImageSeq = 0
ipcMain.handle(IPC.WRAITH_SAVETEMPIMAGE, async (_e, base64: string, ext: string) => {
  const { validImageExt, tempImageName } = await import('./tempImage.js')
  const safeExt = validImageExt(ext)
  if (!safeExt) throw new Error('不支持的图片格式(支持 png/jpg/jpeg/gif/webp)')
  if (!base64 || typeof base64 !== 'string') throw new Error('剪贴板图片为空')
  const buf = Buffer.from(base64, 'base64')
  if (buf.length === 0) throw new Error('剪贴板图片解码为空')
  if (buf.length > 20 * 1024 * 1024) throw new Error('粘贴图片过大(超 20MB)')
  const dir = path.join(os.tmpdir(), 'wraith-paste')
  await fs.promises.mkdir(dir, { recursive: true })
  const name = tempImageName(safeExt, pastedImageSeq++, Date.now())
  const filePath = path.join(dir, name)
  await fs.promises.writeFile(filePath, buf)
  return { path: filePath, name, kind: 'image' }
})

// 附件缩略图:把磁盘图片读成 data: URL 供 renderer <img> 直接显示(无 CSP,data: 可用)。
ipcMain.handle(IPC.WRAITH_READIMAGEDATAURL, async (_e, filePath: string) => {
  const { validImageExt } = await import('./tempImage.js')
  const ext = validImageExt(path.extname(filePath))
  if (!ext) return null
  try {
    const buf = await fs.promises.readFile(filePath)
    if (buf.length === 0 || buf.length > 20 * 1024 * 1024) return null
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
})

// 宠物库:Petdex(只读,~/.codex/pets)与导入副本(userData/pets/imported)的窄 IPC 暴露面。
// 只经 petStore 的 5 个已校验函数;不透出任意文件读、目录列举或原始文件系统路径。
function petdexRoot(): string {
  // E2E 隔离:重定向到临时 fixture 目录,镜像上面 WRAITH_E2E_USERDATA 的写法——
  // 只看这一个变量是否设置,不读真实 ~/.codex/pets,也不读写真实用户 profile。
  // 未设置时(生产环境恒未设置)行为完全不变。
  return process.env['WRAITH_E2E_PETDEX_ROOT'] || path.join(os.homedir(), '.codex', 'pets')
}

// 只放行 petStore 自己抛出的、已确认不含文件系统路径的校验文案;其余一切
// (尤其是 Node fs 原生错误,如 ENOENT/ELOOP/EACCES——message 里会带 userData
// 下的绝对路径)一律折叠成通用文案。不透传原始 error.message,不把路径带进 renderer。
const SAFE_PET_IMPORT_ERRORS = new Set([
  '非法宠物 ID', '非法精灵图路径', '非法图片路径', '非法宠物路径',
  '宠物资源必须是普通文件', '宠物资源过大', 'pet.json 过大', '精灵图过大', '图片过大',
  '无效精灵布局', '不支持的图片格式', '无法读取图片尺寸', '图片尺寸超限',
  '缺少或无效 pet.json', '无效 pet.json', '无效宠物描述', '缺少精灵图',
  '精灵图与静态图片配置冲突', '精灵布局超出图片尺寸', '非法压缩包路径',
  '压缩包文件过多', '压缩包解压后过大', '压缩包包含不支持的文件',
  '仅支持宠物文件夹或 ZIP 包', '宠物包文件过多', '宠物包包含不支持的文件',
])
const PET_IMPORT_FALLBACK_ERROR = '导入失败:文件无效或过大'

function describePetImportError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return SAFE_PET_IMPORT_ERRORS.has(message) ? message : PET_IMPORT_FALLBACK_ERROR
}

async function importPetImageFromDialog(win: BrowserWindow | null, userDataDir: string): Promise<PetImportResult> {
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  }
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return { pet: null, error: null }
  try {
    const pet = await importStaticImage({ userDataDir, sourcePath: result.filePaths[0]! })
    return { pet, error: null }
  } catch (error) {
    return { pet: null, error: describePetImportError(error) }
  }
}

async function importPetPackageFromDialog(win: BrowserWindow | null, userDataDir: string): Promise<PetImportResult> {
  // 单个对话框同时允许选「.zip 文件」或「宠物文件夹」:macOS NSOpenPanel 支持
  // canChooseFiles + canChooseDirectories 并存——文件按 zip 后缀过滤,文件夹恒可选。
  // (旧版是"先弹 zip 选择器,取消再回落弹目录选择器";用户取消第一层时会莫名再弹
  // 一次目录选择器,观感就是"文件夹弹了两次"。合并成一个对话框根治该重复弹窗。)
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile', 'openDirectory'],
    filters: [{ name: 'ZIP 宠物包', extensions: ['zip'] }],
  }
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (result.canceled || result.filePaths.length === 0) return { pet: null, error: null }
  try {
    const pet = await importPackage({ userDataDir, sourcePath: result.filePaths[0]! })
    return { pet, error: null }
  } catch (error) {
    return { pet: null, error: describePetImportError(error) }
  }
}

ipcMain.handle(IPC.WRAITH_PETSLIST, async () => ({
  pets: await listPets({ userDataDir: app.getPath('userData'), petdexRoot: petdexRoot() }),
}))
// 导入/删除成功后桌宠窗可能需要现身/消失/换预览——统一在既有校验结果算出之后
// 追加同步,不改动 petStore 的任何校验逻辑。syncPetWindow/pushCurrentPetPreview
// 都是 best-effort(内部自吞异常),无条件调用即可,失败/取消(pet:null)时是
// 一次无害的重复检查。
ipcMain.handle(IPC.WRAITH_PETSIMPORTIMAGE, async () => {
  const result = await importPetImageFromDialog(mainWindow, app.getPath('userData'))
  const cfg = readPetConfig(app.getPath('userData'))
  void syncPetWindow(cfg)
  pushCurrentPetPreview(cfg)
  return result
})
ipcMain.handle(IPC.WRAITH_PETSIMPORTPACKAGE, async () => {
  const result = await importPetPackageFromDialog(mainWindow, app.getPath('userData'))
  const cfg = readPetConfig(app.getPath('userData'))
  void syncPetWindow(cfg)
  pushCurrentPetPreview(cfg)
  return result
})
ipcMain.handle(IPC.WRAITH_PETSREMOVE, async (_e, id: string, source: PetSource) => {
  await removePet({ userDataDir: app.getPath('userData'), petdexRoot: petdexRoot(), id, source })
  const cfg = readPetConfig(app.getPath('userData'))
  void syncPetWindow(cfg)
  pushCurrentPetPreview(cfg)
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_PETSPREVIEW, (_e, id: string) =>
  previewDataUrl({ userDataDir: app.getPath('userData'), petdexRoot: petdexRoot(), id })
)
// 应用内 Petdex 安装:跑 `npx petdex@latest install <名>`(名字白名单+定长参数+shell:false,见 petInstall.ts)。
// 过程 stdout/stderr 经 wraith:petsInstall-output 流式回推给发起的渲染进程(e.sender);装完(ok)照
// petsImport* 收尾——petdex 默认装进 ~/.codex/pets,syncPetWindow+pushCurrentPetPreview 让新宠物即时可用。
ipcMain.handle(IPC.WRAITH_PETSINSTALL, async (e, name: string) => {
  const result = await runPetdexInstall(name, {
    cwd: os.homedir(),
    onOutput: (chunk) => { try { e.sender.send('wraith:petsInstall-output', chunk) } catch { /* 渲染进程已销毁 */ } },
  })
  if (result.ok) {
    const cfg = readPetConfig(app.getPath('userData'))
    void syncPetWindow(cfg)
    pushCurrentPetPreview(cfg)
  }
  return result
})

// 桌宠配置:主窗与全局宠物窗共用同一份 settings.json 'pets' 键。
// 广播到 BrowserWindow.getAllWindows() 而非单一 mainWindow/petWin 引用,
// 因为发起变更的可能是主窗设置面板,也可能是宠物窗自己的右键菜单——
// 两边都要拿到最新配置,且窗口可能已销毁(try/catch 逐个吞掉)。
function broadcastPetConfig(config: PetConfig): void {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      w.webContents.send('pet:config', config)
    } catch {
      // 窗口已销毁
    }
  }
}

/**
 * 组装当前应展示的宠物 preview payload:优先 config.selectedId(须仍可用),
 * 否则回退第一个可用宠物——与 shouldShowPet(config, hasAvailablePet) 的
 * "只看是否存在任意可用宠物"口径一致,保证宠物窗一旦显示就总能配到一个 preview,
 * 不会因为 selectedId 恰好指向内置(恒不可用)而落空。无可用宠物时返回 null。
 */
async function assemblePetPreview(config: PetConfig): Promise<PetPreviewPayload | null> {
  const userDataDir = app.getPath('userData')
  const root = petdexRoot()
  const pets = await listPets({ userDataDir, petdexRoot: root })
  const pet = pets.find(p => p.id === config.selectedId && p.available) ?? pets.find(p => p.available) ?? null
  if (!pet) return null
  const previewUrl = await previewDataUrl({ userDataDir, petdexRoot: root, id: pet.id })
  return { id: pet.id, previewUrl, sprite: pet.sprite }
}

/** best-effort:组装失败(读盘/校验异常)不影响宠物窗其余状态,静默降级为无 preview。 */
function pushCurrentPetPreview(config: PetConfig): void {
  assemblePetPreview(config).then(pushPetPreview).catch(() => { /* best-effort */ })
}

// 宠物窗 ready 握手:渲染层挂载后经 window.wraithPet.ready() 发一次,主进程按当前
// 配置回推 config + preview,让宠物窗首帧就有得画(不必等下一次配置变更/事件)。
ipcMain.on('pet:ready', () => {
  const config = readPetConfig(app.getPath('userData'))
  pushPetConfig(config)
  pushCurrentPetPreview(config)
})

// 点击穿透(Task 8):renderer 侧逐像素 alpha 命中测试后,只在"穿透⇄捕获"翻转的
// 那一刻发这条 IPC——转手调 setIgnoreMouseEvents(ignore,{forward:true}),forward
// 保持为 true 才能在 ignore=true 时仍把 mousemove 转发给 renderer(否则下一次翻转
// 判定就没了输入)。getPetWindow() 可能是 null(窗口已关闭/尚未建好),?. 静默跳过。
ipcMain.on('pet:setIgnoreMouse', (_e, ignore: boolean) => {
  getPetWindow()?.setIgnoreMouseEvents(!!ignore, { forward: true })
})

ipcMain.handle(IPC.PET_GETCONFIG, () => readPetConfig(app.getPath('userData')))
ipcMain.handle(IPC.PET_SETCONFIG, (_e, patch: Partial<PetConfig>) => {
  const prev = readPetConfig(app.getPath('userData'))
  const next = writePetConfig(app.getPath('userData'), patch)
  broadcastPetConfig(next)
  void syncPetWindow(next)
  // scale 变化(含"关闭缩放开关→normalize 强制回最小")要联动 resize 窗口本身。
  if (next.scale !== prev.scale) petWindowResizeToScale(next.scale)
  if (next.selectedId !== prev.selectedId) pushCurrentPetPreview(next)
  return next
})

// 全身拖动(Task 9):renderer 按 grabDX/DY 算好目标屏幕原点后只发 x/y,真正的
// "夹到目标屏工作区 + setBounds" 全部留给 petWindow.ts 的 petWindowMoveTo——
// 拖动期间不落盘,落盘由 renderer pointerup 时另发一次 pet:setConfig({ position }) 完成。
// 拖动三段:偏移与落地位置都由主进程算(它才权威知道窗口在哪)。
ipcMain.on('pet:dragStart', (_e, px: number, py: number) => petWindowDragStart(px, py))
ipcMain.on('pet:dragMove', (_e, px: number, py: number) => petWindowDragMove(px, py))
ipcMain.on('pet:dragEnd', () => {
  const pos = petWindowDragEnd()
  if (pos) applyConfigChange({ position: pos })   // 落盘用实际落地的位置,不用渲染层猜的
})

// 滚轮缩放(Task 9):与 pet:setConfig 的通用路径分开,因为还要立刻 resize 窗口本身
// (setConfig 只管配置落盘 + 通知,不知道"缩放"还需要联动 setBounds)。
ipcMain.on('pet:setScale', (_e, scale: number) => {
  const c = writePetConfig(app.getPath('userData'), { scale })
  petWindowResizeToScale(c.scale)
  broadcastPetConfig(c)
  pushPetConfig(c)
})

/**
 * 右键菜单(Task 9)统一改配置入口:写盘 + 广播 + 推送 config + 按需增删窗口
 * + (selectedId 变化时)重推 preview——与 pet:setConfig handler 同一套动作,
 * 单独抽出来是因为菜单侧的多个 action(select/scale/close)都要复用它,
 * 而 pet:setConfig 是渲染层通用 invoke 入口,两边各自的调用点不适合硬耦合。
 */
function applyConfigChange(patch: Partial<PetConfig>): PetConfig {
  const userDataDir = app.getPath('userData')
  const prev = readPetConfig(userDataDir)
  const next = writePetConfig(userDataDir, patch)
  broadcastPetConfig(next)
  pushPetConfig(next)
  void syncPetWindow(next)
  // scale 变化(菜单选缩放预设,或切"启用缩放"导致 normalize 强制回最小)联动 resize 窗口。
  if (next.scale !== prev.scale) petWindowResizeToScale(next.scale)
  if (next.selectedId !== prev.selectedId) pushCurrentPetPreview(next)
  return next
}

/** 右键菜单(Task 9)各叶子 action 的落地:id 形如 `pet:select:<id>` / `pet:scale:<s>`
 * / `pet:reset-position` / `pet:close`,与 buildPetMenuTemplate(shared/petWindow.ts)
 * 产出的 PetMenuItem.id 一一对应。 */
function handlePetMenu(id: string): void {
  if (id === 'pet:open-main') {
    // 桌宠窗是 nonactivating panel,点击它不会激活应用——想"跳回 wraith"必须在这里
    // 显式把主窗拉到前台:主窗已关(macOS 关窗只置 null 不退出)则重建,再 show+focus,
    // 并 app.focus({steal}) 把 wraith 从后台真正切到最前(否则应用仍不是 active app)。
    if (!mainWindow || mainWindow.isDestroyed()) createWindow()
    mainWindow?.show()
    mainWindow?.focus()
    if (process.platform === 'darwin') app.focus({ steal: true })
    return
  }
  if (id.startsWith('pet:select:')) {
    applyConfigChange({ selectedId: id.slice('pet:select:'.length) })
    return
  }
  if (id.startsWith('pet:scale:')) {
    applyConfigChange({ scale: Number(id.slice('pet:scale:'.length)) }) // resize 由 applyConfigChange 在 scale 变化时联动
    return
  }
  if (id === 'pet:scale-enabled') {
    // 切换缩放开关(默认关闭);关闭时 normalize 把 scale 强制回最小,applyConfigChange 据 scale 变化联动 resize。
    applyConfigChange({ scaleEnabled: !readPetConfig(app.getPath('userData')).scaleEnabled })
    return
  }
  if (id === 'pet:lock') {
    // 切换锁定:锁定后 renderer 禁用拖动/缩放(防误触),右键菜单仍可用以解锁。
    applyConfigChange({ locked: !readPetConfig(app.getPath('userData')).locked })
    return
  }
  if (id === 'pet:reset-position') {
    const userDataDir = app.getPath('userData')
    const cfg = readPetConfig(userDataDir)
    petWindowResetPosition(cfg.scale) // 物理挪窗到默认位;返回值不落盘(见下)
    // 落盘写 null 而不是这一刻算出的具体夹紧坐标——对齐 brief 语义:null 代表
    // "跟随默认位"这件事本身,换了台显示器/分辨率后应当重新按新工作区推导默认位,
    // 而不是把这一次刚好算出的坐标当成"用户手动摆放过"的固定位置钉死。
    const next = writePetConfig(userDataDir, { position: null })
    broadcastPetConfig(next)
    pushPetConfig(next)
    return
  }
  if (id === 'pet:close') {
    applyConfigChange({ enabled: false }) // syncPetWindow 据此销毁窗口
    return
  }
}

// 原生右键菜单(Task 9):现查一次可用宠物列表 + 当前配置组模板,交给
// toElectronMenu 映射成 Electron 菜单项后 popup 到宠物窗上。窗口不存在时
// popup({ window: undefined }) 仍能弹出(退化为不依附特定窗口)。
ipcMain.on('pet:contextMenu', () => {
  void (async () => {
    try {
      const userDataDir = app.getPath('userData')
      const pets = await listPets({ userDataDir, petdexRoot: petdexRoot() })
      const cfg = readPetConfig(userDataDir)
      const template = toElectronMenu(buildPetMenuTemplate(pets, cfg), handlePetMenu)
      Menu.buildFromTemplate(template).popup({ window: getPetWindow() ?? undefined })
    } catch {
      // best-effort(与本文件其余风格一致):listPets 读盘失败等场景下菜单弹不出来,
      // 但绝不能让一次未捕获的 promise rejection 冒出去砸崩主进程。
    }
  })()
})

ipcMain.handle(
  IPC.WRAITH_RESPONDAPPROVAL,
  async (
    _e,
    approvalId: string,
    decision: string,
    opts: { modifiedArgs?: string; allowNetwork?: boolean } | null
  ) => {
    if (!client) throw new Error('Backend not connected')
    await client.request('approval.respond', {
      approvalId,
      decision,
      ...(opts?.modifiedArgs ? { modifiedArgs: opts.modifiedArgs } : {}),
      ...(opts?.allowNetwork ? { allowNetwork: true } : {})
    })
  }
)

ipcMain.handle(
  IPC.WRAITH_RESPONDCHOICE,
  async (_e, choiceId: string, cancelled: boolean, selectedIndex: number) => {
    if (!client) throw new Error('Backend not connected')
    await client.request('choice.respond', { choiceId, cancelled, selectedIndex })
  }
)

// Plan mode 审批响应:将用户决策(execute/supplement/cancel)透传给后端 plan.review.respond。
ipcMain.handle(IPC.WRAITH_RESPONDPLANREVIEW, async (_e, reviewId: string, decision: string, feedback: string | null) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('plan.review.respond', { reviewId, decision, ...(feedback ? { feedback } : {}) })
})

ipcMain.handle(IPC.WRAITH_INTERRUPT, async () => {
  if (!client) throw new Error('Backend not connected')
  // T11 硬化:resolveInterruptTurnId 确保早窗(currentTurnId 已清零)发 null,
  // 而非陈旧的上一 turn id。后端按线程中断不读 turnId,行为不变(纯防御性)。
  await client.request('turn.interrupt', {
    sessionId: currentSessionId,
    turnId: resolveInterruptTurnId(currentTurnId)
  })
  const interruptedSessionId = currentSessionId
  if (interruptedSessionId) updateActivity(() => activityStore.updateSession(interruptedSessionId, { status: 'interrupted' }))
})

/**
 * Startup workspace — NO dialog. Returns the persisted workspace (if it still
 * exists and is a directory), else the home directory. The user changes it via
 * the project switcher "添加项目" button or the composer's "重选目录" button
 * (both route to wraith:addProject), which is the only place a native dialog appears.
 */
ipcMain.handle(IPC.WRAITH_GETINITIALWORKSPACE, async () => {
  // E2E: startup workspace is injected directly (unset → null → backend default).
  if (process.env['WRAITH_E2E'] === '1') {
    return process.env['WRAITH_E2E_WORKSPACE'] ?? null
  }
  return resolvePersistedWorkspace(app.getPath('userData')) ?? os.homedir()
})

ipcMain.handle(IPC.WRAITH_LISTPROJECTS, async () => {
  return { projects: projectViews(app.getPath('userData')) }
})

/** 激活项目:目录校验 → upsert 刷 lastUsedAt → 持久化为当前 workspace。 */
ipcMain.handle(IPC.WRAITH_ACTIVATEPROJECT, async (_e, projectPath: string) => {
  try {
    if (!fs.statSync(projectPath).isDirectory()) return { ok: false }
  } catch {
    return { ok: false } // 不存在/不可达 → 前端刷新列表置灰
  }
  const ud = app.getPath('userData')
  upsertProject(ud, projectPath, Date.now())
  persistWorkspace(ud, projectPath)
  return { ok: true }
})

/** 添加项目:弹目录选择框,选中即入列表并激活(取消返回 null)。 */
ipcMain.handle(IPC.WRAITH_ADDPROJECT, async () => {
  const ud = app.getPath('userData')
  let picked: string | null
  if (process.env['WRAITH_E2E'] === '1') {
    picked = process.env['WRAITH_E2E_PICK'] ?? null // unset → null → 取消/no-op
  } else {
    const current = resolvePersistedWorkspace(ud) ?? os.homedir()
    // 模态:弹窗期间冻结渲染进程输入,防止 turn 运行中触发 session.start 换会话
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], defaultPath: current })
      : await dialog.showOpenDialog({ properties: ['openDirectory'], defaultPath: current })
    picked = result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]!
  }
  if (!picked) return null
  upsertProject(ud, picked, Date.now())
  persistWorkspace(ud, picked)
  return picked
})

ipcMain.handle(IPC.WRAITH_REMOVEPROJECT, async (_e, projectPath: string) => {
  removeProject(app.getPath('userData'), projectPath)
})

ipcMain.handle(IPC.WRAITH_RENAMEPROJECT, async (_e, projectPath: string, name: string) => {
  renameProject(app.getPath('userData'), projectPath, name)
})

ipcMain.handle(IPC.WRAITH_SETPROJECTSTARRED, async (_e, projectPath: string, starred: boolean) => {
  setProjectStarred(app.getPath('userData'), projectPath, starred)
})

ipcMain.handle(IPC.WRAITH_REORDERPROJECT, async (_e, projectPath: string, targetIndex: number) => {
  reorderProject(app.getPath('userData'), projectPath, targetIndex)
})

ipcMain.handle(IPC.WRAITH_PROJECTSUMMARY, async (_e, paths: string[]) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.projectSummary', { paths })
})

ipcMain.handle(IPC.WRAITH_LISTSESSIONSFORPROJECT, async (_e, path: string, limit?: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.listForProject', { path, ...(limit === undefined ? {} : { limit }) })
})

ipcMain.handle(IPC.WRAITH_SETSESSIONARCHIVED, async (_e, sessionId: string, archived: boolean, path?: string) => {
  if (!client) throw new Error('Backend not connected')
  // path 只在跨项目操作(设置 › 归档)时给;不给 → 后端走活跃项目
  return client.request('session.setArchived', { sessionId, archived, ...(path ? { path } : {}) })
})

ipcMain.handle(IPC.WRAITH_LISTARCHIVEDSESSIONS, async (_e, paths: string[], limit?: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.listArchived', { paths, ...(limit === undefined ? {} : { limit }) })
})

ipcMain.handle(IPC.WRAITH_ARCHIVEPROJECTSESSIONS, async (_e, path: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.archiveProject', { path })
})

ipcMain.handle(IPC.WRAITH_MCPLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.list', {})
})

ipcMain.handle(IPC.WRAITH_MCPENABLE, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.enable', { name })
})

ipcMain.handle(IPC.WRAITH_MCPDISABLE, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.disable', { name })
})

ipcMain.handle(IPC.WRAITH_MCPRESTART, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.restart', { name })
})

ipcMain.handle(IPC.WRAITH_MCPLOGS, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.logs', { name })
})

ipcMain.handle(IPC.WRAITH_MCPRESOURCES, async (_e, name: string | undefined) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.resources', name ? { name } : {})
})

ipcMain.handle(IPC.WRAITH_MCPPROMPTS, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.prompts', { name })
})

ipcMain.handle(IPC.WRAITH_MCPCONFIGUPSERT, async (_e, payload: unknown) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.config.upsert', payload as Record<string, unknown>)
})

ipcMain.handle(IPC.WRAITH_MCPTEST, async (_e, payload: unknown) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.test', payload as Record<string, unknown>)
})

ipcMain.handle(IPC.WRAITH_MCPCONFIGREMOVE, async (_e, scope: string, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('mcp.config.remove', { scope, name })
})

ipcMain.handle(IPC.WRAITH_RESTARTBACKEND, async () => {
  // 保留会话 ID，方便渲染进程在新后端连接成功后调用 session.resume 恢复原对话。
  currentTurnId = null
  spawnBackend()
  // Renderer is responsible for re-running initialize/startSession after restart.
})

ipcMain.handle(IPC.WRAITH_MODELLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('model.list', {})
})

ipcMain.handle(IPC.WRAITH_SETMODEL, async (_e, provider: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.setModel', { sessionId: currentSessionId, provider })
})

ipcMain.handle(IPC.WRAITH_SETDEFAULTPROVIDER, async (_e, provider: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setDefaultProvider', { provider })
})

ipcMain.handle(IPC.WRAITH_SETPROVIDER, async (_e, p: { id: string; apiKey: string; model?: string; baseUrl?: string; protocol?: string; label?: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setProvider', p)
})

ipcMain.handle(IPC.WRAITH_REMOVEPROVIDER, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.removeProvider', { id })
})

ipcMain.handle(IPC.WRAITH_TESTPROVIDER, async (_e, p: { id: string; apiKey?: string; model?: string; baseUrl?: string; protocol?: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.testProvider', p)
})

ipcMain.handle(IPC.WRAITH_SKILLSLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.list', {})
})

// 长期记忆查看/管理(转发 AppServer memory.* RPC)
ipcMain.handle(IPC.WRAITH_MEMORYLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.list', {})
})
ipcMain.handle(IPC.WRAITH_MEMORYSEARCH, async (_e, query: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.search', { query })
})
ipcMain.handle(IPC.WRAITH_MEMORYDELETE, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.delete', { id })
})
ipcMain.handle(IPC.WRAITH_MEMORYSAVE, async (_e, fact: string, scope: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.save', { fact, scope })
})
ipcMain.handle(IPC.WRAITH_MEMORYINITPROJECT, async (_e, force: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.initProject', { force: !!force })
})
ipcMain.handle(IPC.WRAITH_MEMORYCLEAR, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.clear', {})
})
ipcMain.handle(IPC.WRAITH_MEMORYPENDINGLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.pendingList', {})
})
ipcMain.handle(IPC.WRAITH_MEMORYPENDINGAPPROVE, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.pendingApprove', { id })
})
ipcMain.handle(IPC.WRAITH_MEMORYPENDINGAPPROVEREPLACING, async (_e, id: string, oldId: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.pendingApproveReplacing', { id, oldId })
})
ipcMain.handle(IPC.WRAITH_MEMORYPENDINGREJECT, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.pendingReject', { id })
})
ipcMain.handle(IPC.WRAITH_MEMORYPENDINGCLEAR, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.pendingClear', {})
})
ipcMain.handle(IPC.WRAITH_MEMORYEXTRACTNOW, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('memory.extractNow', {})
})

// side-git 快照时间线 + 恢复(转发 AppServer snapshot.* RPC)
ipcMain.handle(IPC.WRAITH_SNAPSHOTLIST, async (_e, limit?: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.list', { limit: limit ?? 0 })
})
ipcMain.handle(IPC.WRAITH_SNAPSHOTRESTORE, async (_e, offset: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.restore', { offset })
})
ipcMain.handle(IPC.WRAITH_SNAPSHOTRESTORECOMMIT, async (_e, commitId: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.restoreCommit', { commitId })
})
ipcMain.handle(IPC.WRAITH_SNAPSHOTCLEAN, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.clean', {})
})
// 快照开关。此前**关快照只有环境变量一条路**,桌面端没有任何入口 ——
// 因为没地方存(SnapshotConfig 只读 env + 系统属性)。现在多了 config.json 的 snapshot 节。
ipcMain.handle(IPC.WRAITH_SNAPSHOTSETTINGS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.settings', {})
})
// 写盘 + 立刻对本会话生效。只写盘的话本次会话仍在照旧存快照(SideGitManager 的 config
// 是构造时捕获的)—— 那是本仓库第八次 snapshot-vs-live。
ipcMain.handle(IPC.WRAITH_SNAPSHOTSETENABLED, async (_e, enabled: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('snapshot.setEnabled', { enabled })
})

// 手动压缩当前对话历史(转发 AppServer session.compact,后端后台线程跑)
ipcMain.handle(IPC.WRAITH_COMPACTHISTORY, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.compact', {})
})

// 上下文状态快照(启动/切会话时拉一次,修"发消息前空白")
ipcMain.handle(IPC.WRAITH_CONTEXTSTATE, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('context.state.get', {})
})

// 后台任务(转发 AppServer task.*;与 CLI /task 共享 ~/.wraith/tasks/tasks.db)
ipcMain.handle(IPC.WRAITH_TASKLIST, async (_e, limit: number) => {
  if (!client) throw new Error('Backend not connected')
  try {
    const result = await client.request('task.list', { limit: limit ?? 20 }) as { tasks?: DurableTaskView[] }
    clearActivitySourceStale('task')
    registerTaskActivities(result.tasks ?? [])
    return result
  } catch (e) {
    markActivitySourceStale('task', e)
    // 后端的 task.list 挂在 SessionRunner 上,会话建立前一律回 "no session"。
    // 但这是**轮询**接口(侧栏计数 / 完成提醒每 15s 拉一次),启动窗口内必然撞上 ——
    // 让它抛出去的话,Electron 会给每一次轮询打一整段 "Error occurred in handler" 栈,
    // 控制台被刷满。队列本身是全局的,"还没有会话"只是尚不可读,不是故障:
    // 回 enabled:false 表示"这次没数据",调用方据此跳过(**不能**回空数组 —— 那会被
    // 当成"确实没有任务"并完成播种,下次成功拉取时历史完成项会被全当成新完成的)。
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('no session')) return { enabled: false, tasks: [] }
    throw e
  }
})
ipcMain.handle(IPC.WRAITH_TASKADD, async (_e, prompt: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('task.add', { prompt })
})
ipcMain.handle(IPC.WRAITH_TASKGET, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  try {
    const result = await client.request('task.get', { id }) as DurableTaskView
    clearActivitySourceStale('task')
    registerTaskActivities([result])
    return result
  } catch (error) {
    markActivitySourceStale('task', error)
    throw error
  }
})
ipcMain.handle(IPC.WRAITH_TASKCANCEL, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  const result = await client.request('task.cancel', { id })
  // task.cancel is an { ok } acknowledgement, not a DurableTaskView. Polling
  // will ingest the authoritative canceled snapshot without creating task:undefined.
  if (isDurableTaskSnapshot(result)) registerTaskActivities([result])
  return result
})
ipcMain.handle(IPC.WRAITH_TASKDELETE, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('task.delete', { id })
})

// 安全策略状态 + 危险工具审计(只读,转发 AppServer policy.status / audit.list)
ipcMain.handle(IPC.WRAITH_POLICYSTATUS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('policy.status', {})
})
ipcMain.handle(IPC.WRAITH_AUDITLIST, async (_e, limit?: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('audit.list', { limit: limit ?? 20 })
})
ipcMain.handle(IPC.WRAITH_SANDBOXGET, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('sandbox.get', {})
})
ipcMain.handle(IPC.WRAITH_SANDBOXSET, async (_e, networkAllowed: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('sandbox.set', { networkAllowed: !!networkAllowed })
})

// 浏览器会话管理(转发 AppServer browser.* RPC;文本直通)
ipcMain.handle(IPC.WRAITH_BROWSERSTATUS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('browser.status', {})
})
ipcMain.handle(IPC.WRAITH_BROWSERCONNECT, async (_e, port?: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('browser.connect', { port: port ?? null })
})
ipcMain.handle(IPC.WRAITH_BROWSERDISCONNECT, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('browser.disconnect', {})
})
ipcMain.handle(IPC.WRAITH_BROWSERTABS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('browser.tabs', {})
})

// Embedding 后端配置 + RAG 检索 / 代码图谱(转发 config.*Embedding / rag.* RPC)
ipcMain.handle(IPC.WRAITH_CONFIGGETEMBEDDING, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.getEmbedding', {})
})
ipcMain.handle(IPC.WRAITH_CONFIGSETEMBEDDING, async (_e, cfg: { provider: string; model: string; baseUrl: string; apiKey: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setEmbedding', cfg)
})
// 「测试连接」:发一次真实 embedding 请求。传的是**表单草稿**(不写盘),apiKey 空=后端沿用已存。
// 后端那支是 dispatchAsync 的,所以这次请求不会占住 app-server 的 reader 线程。
ipcMain.handle(IPC.WRAITH_CONFIGGETRAGSCOPE, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.getRagScope', {})
})
// 只写配置,不动索引:重建是一次整库扫描(实测 bge-m3 18 分钟),不该由一次勾选触发
ipcMain.handle(IPC.WRAITH_CONFIGSETRAGSCOPE, async (_e, scope: { excludeTests: boolean; excludeDocs: boolean }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setRagScope', scope)
})
ipcMain.handle(IPC.WRAITH_CONFIGTESTEMBEDDING, async (_e, cfg: { provider: string; model: string; baseUrl: string; apiKey: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.testEmbedding', cfg)
})
// 搜索后端的实时状态(只读,不含 key)。「能力概览」那张卡片的角标靠它,
// 否则只能显示写死的「需配置」——配好了也永远是黄的。
ipcMain.handle(IPC.WRAITH_CONFIGGETSEARCH, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.getSearch', {})
})

// renderer 只拿真实仓库的只读视图，不接触通用 RPC；这样不会绕过 preload 的窄权限边界。
// 逐字段投影且不补默认值：null、空列表与 error 都必须如实到达，不能伪装成干净仓库。
ipcMain.handle(IPC.WRAITH_GITSTATUS, async () => {
  if (!client) throw new Error('Backend not connected')
  return requestGitStatus(client)
})
// 写搜索后端。此前**只有读没有写** —— 卡片只能指着 CLI 的 /config search,
// 用户问「这个不是必须要 cli 才能配置吧」。校验与落盘语义都在后端的 SearchConfigRules,
// 与 /config search 同一份(否则桌面能存进 CLI 认为非法的配置)。
ipcMain.handle(IPC.WRAITH_CONFIGSETSEARCH, async (_e, cfg: { provider: string; apiKey: string; baseUrl: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setSearch', cfg)
})
// 「测试连接」:发一次真实搜索。传的是**表单草稿**(不写盘),apiKey 空=后端沿用已存。
// 后端那支是 dispatchAsync 的,所以这次请求不会占住 app-server 的 reader 线程。
ipcMain.handle(IPC.WRAITH_CONFIGTESTSEARCH, async (_e, cfg: { provider: string; apiKey: string; baseUrl: string }) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.testSearch', cfg)
})
// 模型计价(转发 config.getPricing / config.setPricing RPC)
ipcMain.handle(IPC.WRAITH_CONFIGGETPRICING, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.getPricing', {})
})
ipcMain.handle(IPC.WRAITH_CONFIGSETPRICING, async (_e, entries: unknown[]) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('config.setPricing', { entries })
})
ipcMain.handle(IPC.WRAITH_RAGSTATUS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('rag.status', {})
})
ipcMain.handle(IPC.WRAITH_RAGINDEX, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('rag.index', {})
})
ipcMain.handle(IPC.WRAITH_RAGSEARCH, async (_e, query: string, topK?: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('rag.search', { query, topK: topK ?? 8 })
})
ipcMain.handle(IPC.WRAITH_RAGGRAPH, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('rag.graph', { name })
})

ipcMain.handle(IPC.WRAITH_SETSKILLENABLED, async (_e, name: string, enabled: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.setEnabled', { name, enabled })
})

ipcMain.handle(IPC.WRAITH_GETSKILL, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.get', { name })
})

ipcMain.handle(IPC.WRAITH_UPSERTSKILL, async (_e, payload: SkillUpsertPayload) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.upsert', payload)
})

ipcMain.handle(IPC.WRAITH_DELETESKILL, async (_e, scope: 'user' | 'project', name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.delete', { scope, name })
})

ipcMain.handle(IPC.WRAITH_SKILLEXISTSINSCOPE, async (_e, scope: 'user' | 'project', name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.existsInScope', { scope, name })
})

ipcMain.handle(IPC.WRAITH_TRANSCRIBE, async (_e, audioBase64: string, mime: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('stt.transcribe', { audioBase64, mime })
})

ipcMain.handle(IPC.WRAITH_FORKSKILL, async (_e, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('skills.fork', { name })
})

ipcMain.handle(IPC.WRAITH_SETAPPROVALMODE, async (_e, auto: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.setApprovalMode', {
    sessionId: currentSessionId,
    auto
  })
})

ipcMain.handle(IPC.WRAITH_LISTSESSIONS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.list', {})
})

ipcMain.handle(IPC.WRAITH_LISTBUILTINTOOLS, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('tools.list', {})
})

ipcMain.handle(IPC.WRAITH_RESUMESESSION, async (_e, sessionId: string) => {
  if (!client) throw new Error('Backend not connected')
  const result = await client.request('session.resume', { sessionId }) as { sessionId?: string }
  currentSessionId = result.sessionId ?? sessionId
  return result
})

ipcMain.handle(IPC.WRAITH_PEEKSESSION, async (_e, sessionId: string) => {
  if (!client) throw new Error('Backend not connected')
  // 只读预览:不更新 currentSessionId(这是运行中会话的活跃指针)。
  return client.request('session.peek', { sessionId })
})

ipcMain.handle(IPC.WRAITH_BRANCHSESSION, async (_e, sessionId: string) => {
  if (!client) throw new Error('Backend not connected')
  // 从源会话创建分支:不切换 currentSessionId(分支由 renderer 主动切换)。
  return client.request('session.branch', { sessionId })
})

ipcMain.handle(IPC.WRAITH_REWINDSESSION, async (_e, userOrdinal: number) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.rewind', { sessionId: currentSessionId, userOrdinal })
})

ipcMain.handle(IPC.WRAITH_SETSESSIONSTARRED, async (_e, sessionId: string, starred: boolean) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.setStarred', { sessionId, starred })
})

ipcMain.handle(IPC.WRAITH_RENAMESESSION, async (_e, sessionId: string, name: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.rename', { sessionId, name })
})

ipcMain.handle(IPC.WRAITH_DELETESESSION, async (_e, sessionId: string, path?: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('session.delete', { sessionId, ...(path ? { path } : {}) })
})

// ---------------------------------------------------------------------------
// Automation IPC handlers (Task 18: 全部路由到 daemon RPC)
// ---------------------------------------------------------------------------
// singular 前缀(automationList/Upsert/Remove/Runs)和 plural 前缀(automationsList/Upsert/Remove/Runs)
// 均代理到 client.request('automations.*')。renderer 继续调 singular 方法;
// Task 16 的 preload plural 方法也全部就绪。两套方法合一到同一 RPC 实现,无死代码。

/** 如果 task 携带旧 projectPath 但无 workspace,补填 workspace 后再发给 daemon。 */
function ensureWorkspace(task: AutomationTask): AutomationTask {
  if (!task.workspace && task.projectPath) {
    return { ...task, workspace: task.projectPath }
  }
  return task
}

// --- singular (renderer-facing, backward-compat) ---
ipcMain.handle(IPC.WRAITH_AUTOMATIONLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.list', {})
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONUPSERT, async (_e, task: AutomationTask) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.upsert', ensureWorkspace(task))
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONREMOVE, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  const res = await client.request('automations.remove', { id })
  pushBadge()
  return res
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONRUNNOW, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.runNow', { id })
})
// v1: 定时任务为进程内回合,不可中断 — UI 层不再暴露 STOP 按钮;此 handler 仅保留为存根。
ipcMain.handle(IPC.WRAITH_AUTOMATIONSTOP, async (_e, runId: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.stop', { runId })
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONRUNS, async () => {
  if (!client) throw new Error('Backend not connected')
  try {
    const result = await client.request('automations.runs', {}) as { runs?: AutomationRun[] }
    clearActivitySourceStale('automation')
    registerAutomationActivities(result.runs ?? [])
    return result
  } catch (error) {
    markActivitySourceStale('automation', error)
    throw error
  }
})
// Fix-B: param contract aligned to Fix-A — forwards { approvalId, decision } to daemon.
ipcMain.handle(IPC.WRAITH_AUTOMATIONRESPONDAPPROVAL, async (_e, approvalId: string, decision: 'approve' | 'reject') => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.respondApproval', { approvalId, decision })
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONPANELOPENED, async () => {
  writeLastPanelOpenedAt(app.getPath('userData'), Date.now())
  pushBadge()
  return { ok: true }
})

// --- plural (Task 16 preload channels) ---
ipcMain.handle(IPC.WRAITH_AUTOMATIONSLIST, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.list', {})
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONSUPSERT, async (_e, task: AutomationTask) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.upsert', ensureWorkspace(task))
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONSREMOVE, async (_e, id: string) => {
  if (!client) throw new Error('Backend not connected')
  const res = await client.request('automations.remove', { id })
  pushBadge()
  return res
})
ipcMain.handle(IPC.WRAITH_AUTOMATIONSRUNS, async (_e, taskId?: string) => {
  if (!client) throw new Error('Backend not connected')
  try {
    const result = await client.request('automations.runs', taskId ? { taskId } : {}) as { runs?: AutomationRun[] }
    clearActivitySourceStale('automation')
    registerAutomationActivities(result.runs ?? [])
    return result
  } catch (error) {
    markActivitySourceStale('automation', error)
    throw error
  }
})

registerActivityIpc({
  handle: ipcMain.handle.bind(ipcMain),
  snapshot: limit => activityStore.snapshot(limit),
  // The app-server git.status is scoped to its current workspace, so activity snapshots
  // resolve every referenced local project independently and only when the panel asks.
  listSnapshot: async limit => {
    await refreshActivitySources({
      store: activityStore,
      request: (method, params) => {
        if (!client) return Promise.reject(new Error('Backend not connected'))
        return client.request(method, params)
      },
      updateActivity,
    })
    const enriched = await enrichActivitySnapshot(activityStore.snapshot(limit))
    activityStore.mergeGitContext(enriched.activities)
    return enriched
  },
  request: (method, params) => {
    if (!client) return Promise.reject(new Error('Backend not connected'))
    return client.request(method, params)
  },
  currentSessionId: () => currentSessionId,
  sessionInterruptParams: item => ({
    sessionId: item.sessionId ?? '',
    // Other sessions cannot safely borrow the current turn id.
    turnId: item.sessionId === currentSessionId ? resolveInterruptTurnId(currentTurnId) : null,
  }),
})

ipcMain.handle(IPC.WRAITH_QQPENDING, async () => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.qqPending', {})
})
ipcMain.handle(IPC.WRAITH_QQPENDINGCLEAR, async (_e, id?: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('automations.qqPendingClear', id ? { id } : {})
})

// ---------------------------------------------------------------------------
// IM 网关(QQ)—— Phase F
// ---------------------------------------------------------------------------
ipcMain.handle(IPC.WRAITH_GATEWAYGETCONFIG, async (_e, platform?: string) => {
  if (!client) throw new Error('Backend not connected')
  return client.request('gateway.config.get', platform ? { platform } : {})
})
ipcMain.handle(IPC.WRAITH_GATEWAYSETFEISHUCONFIG, async (_e, fields: Record<string, string | undefined>) => {
  if (!client) throw new Error('Backend not connected')
  await client.request('gateway.config.set', { platform: 'feishu', ...fields })
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_GATEWAYSETWECOMCONFIG, async (_e, fields: Record<string, string | undefined>) => {
  if (!client) throw new Error('Backend not connected')
  await client.request('gateway.config.set', { platform: 'wecom', ...fields })
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_GATEWAYBINDWEIXINSTART, (_e, workspace?: string) => {
  gatewayManager?.bindWeixinStart(workspace)
})
ipcMain.handle(IPC.WRAITH_GATEWAYSETWEIXINCONFIG, async (_e, fields: Record<string, string | undefined>) => {
  if (!client) throw new Error('Backend not connected')
  await client.request('gateway.config.set', { platform: 'weixin', ...fields })
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_GATEWAYSETSECRET, async (_e, secret: string) => {
  if (!client) throw new Error('Backend not connected')
  await client.request('gateway.config.set', { clientSecret: secret })
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_GATEWAYSETWORKSPACE, async (_e, workspace: string) => {
  if (!client) throw new Error('Backend not connected')
  await client.request('gateway.config.set', { workspace })
  return { ok: true }
})
ipcMain.handle(IPC.WRAITH_GATEWAYPICKWORKSPACE, async () => {
  const res = mainWindow
    ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
    : await dialog.showOpenDialog({ properties: ['openDirectory'] })
  if (res.canceled || res.filePaths.length === 0) return null
  return res.filePaths[0]
})
ipcMain.handle(IPC.WRAITH_GATEWAYSTART, async () => { gatewayManager?.start(); return { ok: true } })
ipcMain.handle(IPC.WRAITH_GATEWAYSTOP, async () => { gatewayManager?.stop(); return { ok: true } })
ipcMain.handle(IPC.WRAITH_GATEWAYRESTART, async () => { gatewayManager?.restart(); return { ok: true } })
ipcMain.handle(IPC.WRAITH_GATEWAYSTATUS, async () => gatewayManager?.getStatus() ?? { state: 'stopped' })
ipcMain.handle(IPC.WRAITH_GATEWAYLOGS, async () => ({ lines: gatewayManager?.getLogs() ?? [] }))
ipcMain.handle(IPC.WRAITH_GATEWAYBINDSTART, async () => { gatewayManager?.bindStart(); return { ok: true } })
ipcMain.handle(IPC.WRAITH_GATEWAYBINDCANCEL, async () => { gatewayManager?.cancelBind(); return { ok: true } })

ipcMain.handle(IPC.WRAITH_APPINFO, () => ({
  version: app.getVersion(),
  repoUrl: 'https://github.com/JavaLyHn/wraith',
  dataDir: path.join(os.homedir(), '.wraith'),
}))

const RELEASES_URL = 'https://github.com/JavaLyHn/wraith/releases'
ipcMain.handle(IPC.WRAITH_CHECKUPDATE, async (_e, beta: boolean) => {
  const current = app.getVersion()
  try {
    const res = await fetch('https://api.github.com/repos/JavaLyHn/wraith/releases', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'wraith-desktop' },
    })
    if (!res.ok) {
      const error = describeHttpError(res.status, res.headers.get('x-ratelimit-remaining'), res.headers.get('x-ratelimit-reset'), Date.now())
      // 失败时给 Releases 页兜底,渲染层可让用户手动去看
      return { current, latest: null, hasUpdate: false, url: RELEASES_URL, isPrerelease: false, error }
    }
    const releases = (await res.json()) as GhRelease[]
    return computeUpdate(current, releases, !!beta)
  } catch (e) {
    return { current, latest: null, hasUpdate: false, url: RELEASES_URL, isPrerelease: false, error: (e as Error).message }
  }
})

ipcMain.handle(IPC.WRAITH_OPENEXTERNAL, (_e, url: string) => { void shell.openExternal(url) })
ipcMain.handle(IPC.WRAITH_OPENPATH, (_e, p: string) => shell.openPath(p))

ipcMain.handle(IPC.WRAITH_REVEALINFINDER, (_e, p: string) => { shell.showItemInFolder(p) })

// ── 「文档」面板:~/.wraith/documents/ 资料库 ──────────────────────────
// 入参一律是库内文件名而非路径 —— renderer 不该有能力指定任意路径,尤其对 remove。
function docsDir(): string { return documentsDir(os.homedir()) }

ipcMain.handle(IPC.WRAITH_DOCUMENTS_LIST, async () => {
  const dir = docsDir()
  await ensureDocumentsDir(dir)
  return listDocuments(dir)
})

ipcMain.handle(IPC.WRAITH_DOCUMENTS_ADD, async (_e, paths?: string[]) => {
  const dir = docsDir()
  let sources = paths
  if (!sources || sources.length === 0) {
    // 无参 = 走系统文件选择器(与既有 pickAttachments 同款降级写法)
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] })
      : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] })
    if (result.canceled) return { added: [], failed: [] }
    sources = result.filePaths
  }
  return addDocuments(dir, sources)
})

ipcMain.handle(IPC.WRAITH_DOCUMENTS_REMOVE, async (_e, name: string) => {
  await removeDocument(docsDir(), name)
})

ipcMain.handle(IPC.WRAITH_DOCUMENTS_OPEN, async (_e, name: string) => {
  const r = resolveInVault(docsDir(), name)
  if (r.status === 'missing') throw new Error('文件已不存在')
  const err = await shell.openPath(r.path)
  if (err) throw new Error(err)   // openPath 失败时返回非空错误串
})

ipcMain.handle(IPC.WRAITH_DOCUMENTS_REVEAL, (_e, name: string) => {
  const r = resolveInVault(docsDir(), name)
  if (r.status === 'missing') throw new Error('文件已不存在')
  shell.showItemInFolder(r.path)
})

// ---- wraith:fs:* 工作区文件树 + 只读预览 (全链路 withinWorkspace 守卫) ----
// workspace 路径必须动态读:用户可以在运行中切换项目,所以不能固化为启动时的值
const getWorkspaceRoot = (): string => {
  return readSettings(app.getPath('userData')).workspace ?? process.cwd()
}

ipcMain.handle(IPC.WRAITH_FS_TREE, async (_e, rootPath: string, opts?: { maxDepth?: number }) => {
  return fileX.listTree(rootPath, getWorkspaceRoot, opts)
})
ipcMain.handle(IPC.WRAITH_FS_READTEXT, async (_e, absPath: string, maxBytes?: number) => {
  return fileX.readText(absPath, getWorkspaceRoot, maxBytes)
})
ipcMain.handle(IPC.WRAITH_FS_STAT, async (_e, absPath: string) => {
  return fileX.statFile(absPath, getWorkspaceRoot)
})
ipcMain.handle(IPC.WRAITH_FS_REVEAL, async (_e, absPath: string) => {
  return fileX.revealInFolder(absPath, getWorkspaceRoot)
})
ipcMain.handle(IPC.WRAITH_FS_OPENEXTERNAL, async (_e, absPath: string) => {
  return fileX.openWithDefault(absPath, getWorkspaceRoot)
})

ipcMain.handle(IPC.WRAITH_DOWNLOADCOPY, async (_e, p: string): Promise<string> => {
  const downloads = path.join(os.homedir(), 'Downloads')
  await fs.promises.mkdir(downloads, { recursive: true })
  const existing = new Set(await fs.promises.readdir(downloads).catch(() => [] as string[]))
  const dest = path.join(downloads, uniqueDownloadName(existing, path.basename(p)))
  await fs.promises.copyFile(p, dest)
  shell.showItemInFolder(dest)
  return dest
})

let editorsCache: EditorApp[] | null = null

function computeEditors(): EditorApp[] {
  if (editorsCache) return editorsCache
  if (process.platform === 'win32') {
    editorsCache = detectWindowsEditors(process.env, fs.existsSync)
    return editorsCache
  }
  const dirs = ['/Applications', path.join(os.homedir(), 'Applications')]
  const appPaths: string[] = []
  for (const d of dirs) {
    try { for (const n of fs.readdirSync(d)) if (n.endsWith('.app')) appPaths.push(path.join(d, n)) }
    catch { /* 目录不存在,跳过 */ }
  }
  editorsCache = detectEditors(appPaths)
  return editorsCache
}

ipcMain.handle(IPC.WRAITH_OPENWITHAPP, (_e, p: string, appPath: string) => {
  if (!computeEditors().some(ed => ed.appPath === appPath)) throw new Error('无效的应用')
  const plan = resolveOpenWithPlan(process.platform, appPath, p)
  if (plan.kind === 'spawn') {
    spawn(plan.cmd, plan.args, { stdio: 'ignore', detached: true }).unref()
  } else {
    void shell.openPath(plan.target)
  }
})

ipcMain.handle(IPC.WRAITH_LISTEDITORS, (): EditorApp[] => computeEditors())

ipcMain.handle(IPC.WRAITH_UNDOFILEEDIT, async (_e, payload: { path: string; before: string; kind: 'created' | 'modified' }): Promise<{ ok: boolean; message?: string }> => {
  const ws = resolvePersistedWorkspace(app.getPath('userData'))
  return performUndo({ workspace: ws, path: payload.path, before: payload.before, kind: payload.kind })
})

ipcMain.handle(IPC.WRAITH_PTYCREATE, (_e, opts?: { cwd?: string; cols?: number; rows?: number; theme?: 'light' | 'dark' }) => ptyManager?.create(opts ?? {}) ?? { id: '' })
ipcMain.handle(IPC.WRAITH_PTYINPUT, (_e, id: string, data: string) => { ptyManager?.write(id, data) })
ipcMain.handle(IPC.WRAITH_PTYRESIZE, (_e, id: string, cols: number, rows: number) => { ptyManager?.resize(id, cols, rows) })
ipcMain.handle(IPC.WRAITH_PTYKILL, (_e, id: string) => { ptyManager?.kill(id) })

// 导出对话:渲染层把序列化好的 Markdown 传来,弹保存对话框写盘(纯 Electron 主进程,不经 Java 后端)
ipcMain.handle(IPC.WRAITH_SAVETEXTFILE, async (_e, defaultName: string, content: string) => {
  const opts = {
    defaultPath: defaultName,
    filters: [{ name: 'Markdown', extensions: ['md'] }, { name: '所有文件', extensions: ['*'] }],
  }
  const result = mainWindow ? await dialog.showSaveDialog(mainWindow, opts) : await dialog.showSaveDialog(opts)
  if (result.canceled || !result.filePath) return { ok: false }
  await fs.promises.writeFile(result.filePath, content, 'utf8')
  return { ok: true, path: result.filePath }
})

// ---------------------------------------------------------------------------
// Part C: 启动一次性迁移(legacy automations.json → daemon)
// ---------------------------------------------------------------------------

/** Marker file path for "migration already done". */
function migrationFlagPath(ud: string): string {
  return path.join(ud, 'automations-migrated')
}

async function runStartupMigration(ud: string): Promise<void> {
  if (!client) return  // daemon not ready; caller retries are not implemented — skip gracefully

  try {
    const flagFile = migrationFlagPath(ud)
    const alreadyMigrated = fs.existsSync(flagFile)

    // Read legacy tasks from the old local store (automations.json in userData)
    const legacyTasks = autoReadTasks(ud) as LegacyAutomationTask[]

    // Ask daemon for current task list
    const daemonRes = await client.request('automations.list', {}) as { tasks?: AutomationTask[] }
    const daemonTasks = daemonRes.tasks ?? []

    if (!needsMigration(daemonTasks, legacyTasks, alreadyMigrated)) return

    // Migrate each legacy task
    for (const legacy of legacyTasks) {
      try {
        await client.request('automations.upsert', mapLegacyTask(legacy))
      } catch (err) {
        console.warn('[automations] 迁移任务失败,跳过:', legacy.id, err)
      }
    }

    // Set the persistent migration flag (touch the marker file; keep legacy file intact as backup)
    try {
      fs.writeFileSync(flagFile, String(Date.now()), 'utf8')
    } catch (err) {
      console.warn('[automations] 迁移标志写入失败:', err)
    }

    console.info('[automations] 一次性迁移完成,已迁移', legacyTasks.length, '条任务')
  } catch (err) {
    // best-effort: migration failure must not crash the app
    console.warn('[automations] 一次性迁移失败(best-effort,不影响启动):', err)
  }
}

// ---------------------------------------------------------------------------
// Part D: 桌面通知轮询(每 30s 检查新终态 run 且 notifyDesktop=true)
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = new Set<string>(['success', 'failed', 'interrupted'])

async function pollAndNotify(): Promise<void> {
  if (!client) return

  try {
    const res = await client.request('automations.runs', {}) as { runs?: AutomationRun[] }
    const runs = res.runs ?? []
    clearActivitySourceStale('automation')
    registerAutomationActivities(runs)

    let maxEndedAt = notifyPollLastSeen
    let sawNew = false

    for (const run of runs) {
      if (!TERMINAL_STATUSES.has(run.status)) continue
      const endedAt = run.endedAt ?? 0
      if (endedAt <= notifyPollLastSeen) continue
      sawNew = true
      if (run.notifyDesktop) {
        const label = run.status === 'success' ? '完成' : run.status === 'failed' ? '失败' : '中断'
        notifyOS('Wraith 自动化任务' + label, run.summary ?? '')
      }
      if (endedAt > maxEndedAt) maxEndedAt = endedAt
    }

    if (maxEndedAt > notifyPollLastSeen) {
      notifyPollLastSeen = maxEndedAt
      // Also refresh badge after finding new terminal runs
      pushBadge()
    }
    if (sawNew) pushAutomation({ kind: 'runs-changed' })   // 触发 renderer 刷新会话/运行历史
  } catch (error) {
    markActivitySourceStale('automation', error)
  }
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

app.whenReady().then(() => {
  const ud = app.getPath('userData')
  const injected = process.env['WRAITH_E2E_PROJECTS']
  if (process.env['WRAITH_E2E'] === '1') {
    // E2E 只认注入,不跑迁移(未注入 USERDATA 的旧用例不该写真实 userData)
    if (injected) seedProjectsFromJson(ud, injected, Date.now())
  } else {
    seedProjectsIfEmpty(ud, Date.now())
  }
  // I-1: 崩溃/退出残留的非终态 run 清扫(本地 legacy 文件,best-effort)
  try {
    sweepNonTerminalRuns(app.getPath('userData'))
  } catch { /* best-effort:清扫失败不阻塞启动 */ }

  // dev: set WR dock icon to replace Electron atom (packaged macOS uses .icns)
  if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
    try { app.dock.setIcon(path.join(__dirname, '../../build/icon-512.png')) } catch { /* ignore */ }
  }

  gatewayManager = new GatewayManager(
    (evt) => pushGateway(evt),
    process.env,
    defaultJar,
    (url) => { void shell.openExternal(url) },
    app.isPackaged ? { resourcesPath: process.resourcesPath } : undefined
  )

  ptyManager = new PtyManager(
    (id, data) => { try { mainWindow?.webContents.send('wraith:pty-data', { id, data }) } catch { /* window destroyed — 静默降级 */ } },
    (id, code) => { try { mainWindow?.webContents.send('wraith:pty-exit', { id, code }) } catch { /* window destroyed — 静默降级 */ } },
    process.env,
    os.homedir(),
  )

  // 仅放行麦克风(媒体)权限,供语音听写用
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media')
  })

  // 内嵌浏览器(BrowserPane)的独立 partition:默认拒绝所有权限请求(地理位置/摄像头/通知等)——
  // 它是可访问任意站点的用户浏览器,不应默认放权。
  session.fromPartition('persist:wraith-browser').setPermissionRequestHandler((_wc, _permission, cb) => cb(false))

  // webview 客体禁止 window.open / target=_blank 弹新窗(兜底,不依赖单个 allowpopups 属性)
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    }
  })

  // 桌宠依赖装配放到 splash/主窗编排之前:initPetWindow 只记依赖(不建窗),
  // 真正建窗一律经 startPetWindowOnce 推迟到 splash 淡出之后,避免卡住加载动画。
  initPetWindow({
    userDataDir: () => app.getPath('userData'),
    petdexRoot: () => petdexRoot(),
    preloadPath: path.join(__dirname, '../preload/pet.cjs'),
    primaryWorkArea: () => screen.getPrimaryDisplay().workArea,
  })

  if (process.env['WRAITH_E2E'] === '1') {
    // E2E 绕过:不建 splash,立即显示主窗,避免 firstWindow() 拿到 splash 或窗口延迟显示干扰用例
    createWindow()
    showMainWindow()
    spawnBackend()
    startPetWindowOnce() // E2E 无 splash,直接建(Task 10 e2e 断言第二窗出现)
  } else {
    const splashStartedAt = Date.now()
    splashWindow = createSplash()
    try {
      createWindow()
      spawnBackend()

      if (!splashWindow) {
        // 无动画:直接显示主窗,不阻塞
        showMainWindow()
        startPetWindowOnce()
      } else {
        const splashTimer = setInterval(() => {
          // "就绪"= 后端已连 且 主窗内容已画好(ready-to-show);任一未满足就继续显示 logo,
          // 直到两者都齐(或到失败保险天花板)。这样 logo/闪光陪加载全程,散场时揭开的是完整首页。
          const ready = backendConnected && mainContentReady
          if (shouldDismissSplash(Date.now() - splashStartedAt, ready)) {
            clearInterval(splashTimer)
            dismissSplash()
          }
        }, 150)
      }
    } catch {
      // 启动编排异常安全:任何同步异常都必须保证主窗可见(splash 绝不阻塞启动)
      dismissSplash()
    }
  }

  // Part C: 启动一次性迁移(daemon 就绪后执行,defer 500ms 等 RPC 握手完成)
  if (process.env['WRAITH_E2E'] !== '1') {
    setTimeout(() => { void runStartupMigration(app.getPath('userData')) }, 500)
  }

  // Part D: 桌面通知轮询(30s,检查新终态 run 且 notifyDesktop=true)
  notifyPollTimer = setInterval(() => { void pollAndNotify() }, 30_000)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
      showMainWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Kill the backend child on actual quit so it doesn't linger.
// 'will-quit' fires on all platforms (unlike 'window-all-closed' which is
// skipped on macOS); this guarantees cleanup regardless of how the app exits.
app.on('will-quit', () => {
  try {
    child?.kill()
  } catch {
    // ignore — child may already be gone
  }
  try {
    if (notifyPollTimer !== null) clearInterval(notifyPollTimer)
  } catch {
    // best-effort
  }
  try {
    gatewayManager?.dispose()
  } catch {
    // best-effort
  }
  try {
    ptyManager?.killAll()
  } catch {
    // best-effort
  }
  try {
    destroyPetWindow()
  } catch {
    // best-effort
  }
  try {
    destroyTray()
  } catch {
    // best-effort
  }
})
