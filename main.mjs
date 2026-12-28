import { existsSync, readFileSync, watch as fsWatch } from 'node:fs'
import path from 'node:path'
import {
  MAX_PINNED_SLOTS,
  STORAGE_KEY,
  createDefaultState,
  detectUntouchedSampleLocale,
  inspectSyncFile,
  mergeLocalUsage,
  normalizeState,
  renderTemplate,
  reseedUntouchedState,
  resolvePinnedSlots,
  resolveSyncPath,
  syncContentSignature,
  toneToStatusBarTone,
  validateImportedStateObject,
  writeSyncFile
} from './src/store.mjs'
import {
  readClipboardText,
  runOrca,
  runOrcaJson,
  writeClipboardText
} from './src/worker-cli.mjs'
import {
  TARGET_DIRECT_SLOT_COUNT,
  loadEffectiveShortcuts,
  watchUserKeybindings
} from './src/keybindings.mjs'
import { createTranslator, resolveLocale } from './src/i18n.mjs'

let PLUGIN_VERSION = ''
try {
  const manifest = JSON.parse(readFileSync(new URL('./orca-plugin.json', import.meta.url), 'utf8'))
  if (typeof manifest?.version === 'string') PLUGIN_VERSION = manifest.version
} catch {
  // Ignore manifest read failure
}

let activeDeactivateCleanup = null

export async function deactivate() {
  if (typeof activeDeactivateCleanup === 'function') {
    activeDeactivateCleanup()
    activeDeactivateCleanup = null
  }
}

export default async function activate(orca) {
  let uiLocale = resolveLocale(process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'en')
  let hasConfirmedUiLocale = false
  let tr = createTranslator(uiLocale)

  function setUiLocale(raw, { confirmed = false } = {}) {
    if (confirmed) hasConfirmedUiLocale = true
    const next = resolveLocale(raw)
    if (next !== uiLocale) {
      uiLocale = next
      tr = createTranslator(uiLocale)
      return true
    }
    return false
  }

  let state = createDefaultState(uiLocale)
  const SELECTED_TARGETS_STORAGE_KEY = 'quick-prompts.selected-targets.v1'
  const TARGET_ORDER_STORAGE_KEY = 'quick-prompts.target-order.v1'
  const MAX_REMEMBERED_WORKSPACES = 100
  const MAX_REMEMBERED_TARGETS_PER_WS = 60
  const AGENT_SEND_TIMEOUT_MS = 26000
  let settings = {
    syncFilePath: '',
    steerRunningChat: false,
    composeOnlyMode: false,
    autoSelectNewTab: true,
    autoSelectRecentMultiTab: false,
    showStatusBarPins: true,
    statusBarMaxLength: 14
  }
  let panelVisible = false
  let cachedPluginKey = null
  const selectedTargetByWorkspace = new Map()
  const knownTargetKeysByWorkspace = new Map()
  const manualOverrideByWorkspace = new Map()
  const lastObservedActiveAgentSigByWorkspace = new Map()
  const lastFocusedTargetKeyByWorkspace = new Map()
  const resolvedEnvByWorkspace = new Map()
  const resolvedRemoteWorktreeByWsId = new Map()
  const seenTargetOrderByWorkspace = new Map()
  let loggedHostContextCapabilities = false
  let selectedTargetsLoaded = false
  let targetOrdersLoaded = false
  let targetsStateReadyPromise = null
  const cachedTargetBundleByWorkspace = new Map()
  const cachedRemoteAgentsSnapshotByEnv = new Map()
  const REMOTE_ENV_FAILURE_BACKOFF_MS = 15000
  const failedRemoteEnvUntil = new Map() // envId -> retryAfterMs
  let lastKnownOmittedRemoteEnvIds = []
  let disposed = false
  const knownAgentPaneKeys = new Set()
  const pendingStatusBarConfirm = new Map() // slotIndex -> { snippetId, timer }
  const inFlightSends = new Map() // snippetId -> { startedAt, label }
  const recentSends = new Map() // "<snippetId>\0<targetKey>" -> sentAt
  const DUPLICATE_SEND_COOLDOWN_MS = 1000
  const SENT_ACTIONS_WITH_COOLDOWN = new Set(['sent-chat', 'queued-chat', 'sent-terminal'])
  const lastStatusBarSlotJson = new Map()
  let cachedWorkspaceList = null // { workspaces, fetchedAt }
  let cachedLocalAgentsSnapshot = null // { agents, fetchedAt }
  let cachedLocalTerminalsSnapshot = null // { byHandle: Map, fetchedAt }
  let lastPostedTargetsJson = ''
  let lastLeadingAgentRefreshAt = 0
  let inFlightListTargets = null // { wsKey, promise }
  let targetListSeq = 0
  let lastAppliedTargetSeq = 0
  let targetFetchSeq = 0
  const latestAppliedFetchSeqByWs = new Map()
  let workspaceEpoch = 0
  let lastActiveWsKey = null
  let agentStatusDebounceTimer = null
  let activeProjectName = null
  let activeContext = null
  let effectiveShortcuts = loadEffectiveShortcuts()
  let lastShortcutsJson = JSON.stringify(effectiveShortcuts)
  let stopKeybindingsWatch = null
  let stopSettingsWatch = null
  let persistQueue = Promise.resolve()
  let syncConfigGeneration = 0
  let internalSyncSettingUpdateInFlight = false
  let syncFileWatcher = null
  let syncWatchDebounceTimer = null
  let watchedSyncFilePath = null
  let lastSelfSyncSig = ''
  let lastSelfSyncWriteAt = 0
  let syncStatus = {
    active: false,
    watching: false,
    filePath: null,
    lastSyncedAt: 0,
    error: null
  }
  function getSyncStatusSnapshot() {
    return {
      ...syncStatus,
      active: Boolean(settings.syncFilePath)
    }
  }

  function stopSyncWatcher() {
    if (syncWatchDebounceTimer) {
      clearTimeout(syncWatchDebounceTimer)
      syncWatchDebounceTimer = null
    }
    if (syncFileWatcher) {
      try {
        syncFileWatcher.close()
      } catch {
        // Ignore watcher close error
      }
      syncFileWatcher = null
    }
    watchedSyncFilePath = null
    syncStatus.watching = false
  }

  function writeSyncFileTracked(rawPath, targetState, options = {}) {
    const res = writeSyncFile(rawPath, targetState, options)
    if (res.synced) {
      lastSelfSyncSig = res.contentSig || syncContentSignature(targetState)
      lastSelfSyncWriteAt = Date.now()
      syncStatus.filePath = res.filePath
      syncStatus.lastSyncedAt = Date.now()
      syncStatus.error = null
    }
    return res
  }

  async function pullExternalSyncFileLocked(expectedSyncPath, startGen) {
    if (
      startGen !== syncConfigGeneration ||
      !settings.syncFilePath ||
      settings.syncFilePath !== expectedSyncPath
    ) {
      return { pulled: false }
    }
    const wasWatching = Boolean(syncStatus.watching)
    if (!syncFileWatcher) {
      ensureSyncWatcher()
    }
    const watcherChanged = Boolean(syncStatus.watching) !== wasWatching
    const inspected = inspectSyncFile(expectedSyncPath)
    if (inspected.status === 'invalid' || inspected.status === 'error') {
      syncStatus.filePath = inspected.filePath
      syncStatus.error = inspected.error || 'Sync file read error'
      return { pulled: false, statusError: true, watcherChanged }
    }
    if (inspected.status !== 'ok') return { pulled: false, watcherChanged }
    syncStatus.filePath = inspected.filePath
    syncStatus.error = null
    if (
      inspected.contentSig === lastSelfSyncSig &&
      Date.now() - lastSelfSyncWriteAt < 2000
    ) {
      return { pulled: false, watcherChanged }
    }
    const localSig = syncContentSignature(state)
    if (inspected.contentSig === localSig) {
      return { pulled: false, watcherChanged }
    }
    const isUntouched = detectUntouchedSampleLocale(state) !== null
    if (!isUntouched && inspected.state.updatedAt < state.updatedAt) {
      return { pulled: false, watcherChanged }
    }
    state = mergeLocalUsage(inspected.state, state)
    syncStatus.lastSyncedAt = Date.now()
    try {
      await orca.host.call('storage.set', { key: STORAGE_KEY, value: state })
    } catch (err) {
      orca.log(`external sync storage.set failed: ${err?.message || err}`)
    }
    return { pulled: true, filePath: inspected.filePath, watcherChanged }
  }

  async function pullExternalSyncFileIfNewer({ notifyPanel = true } = {}) {
    const startGen = syncConfigGeneration
    const expectedSyncPath = settings.syncFilePath
    if (!expectedSyncPath) return false
    const applied = await enqueueStateWrite(() =>
      pullExternalSyncFileLocked(expectedSyncPath, startGen)
    )
    if (applied.statusError || (!applied.pulled && applied.watcherChanged)) {
      if (notifyPanel) {
        try {
          orca.panels.post('sync.status', { syncStatus: getSyncStatusSnapshot() })
        } catch {
          // Panel closed
        }
      }
      return false
    }
    if (!applied.pulled) return false
    await syncStatusBar()
    if (notifyPanel) {
      try {
        orca.panels.post('state.changed', {
          state,
          settings,
          syncStatus: getSyncStatusSnapshot(),
          syncedFromExternal: true
        })
      } catch {
        // Panel closed
      }
    }
    orca.log(`Auto-synced external changes from ${applied.filePath}`)
    return true
  }

  function ensureSyncWatcher() {
    const resolved = resolveSyncPath(settings.syncFilePath)
    if (!resolved) {
      stopSyncWatcher()
      syncStatus.active = false
      syncStatus.filePath = null
      syncStatus.error = null
      return
    }
    syncStatus.active = true
    syncStatus.filePath = resolved
    if (watchedSyncFilePath === resolved && syncFileWatcher) {
      syncStatus.watching = true
      return
    }
    stopSyncWatcher()
    const dir = path.dirname(resolved)
    const base = path.basename(resolved)
    if (!existsSync(dir)) {
      syncStatus.watching = false
      return
    }
    try {
      syncFileWatcher = fsWatch(dir, { persistent: false }, (_eventType, filename) => {
        if (typeof filename === 'string' && filename && filename !== base && !filename.includes(base)) {
          return
        }
        if (syncWatchDebounceTimer) clearTimeout(syncWatchDebounceTimer)
        syncWatchDebounceTimer = setTimeout(() => {
          syncWatchDebounceTimer = null
          void pullExternalSyncFileIfNewer({ notifyPanel: true }).catch((err) => {
            orca.log(`sync watcher check failed: ${err?.message || err}`)
          })
        }, 350)
      })
      syncFileWatcher.on('error', (err) => {
        orca.log(`sync watcher error: ${err?.message || err}`)
        stopSyncWatcher()
      })
      watchedSyncFilePath = resolved
      syncStatus.watching = true
    } catch (err) {
      orca.log(`sync watch setup failed: ${err?.message || err}`)
      stopSyncWatcher()
    }
  }

  function refreshShortcuts(notify = false) {
    const next = loadEffectiveShortcuts({ pluginKey: cachedPluginKey || 'local.quick-prompts' })
    const sig = JSON.stringify(next)
    effectiveShortcuts = next
    if (sig !== lastShortcutsJson) {
      lastShortcutsJson = sig
      if (notify) {
        void syncStatusBar()
        try {
          orca.panels.post('shortcuts.changed', { shortcuts: effectiveShortcuts })
        } catch {
          // Panel closed
        }
      }
      return true
    }
    return false
  }

  activeDeactivateCleanup = () => {
    disposed = true
    for (const entry of pendingStatusBarConfirm.values()) {
      if (entry?.timer) clearTimeout(entry.timer)
    }
    pendingStatusBarConfirm.clear()
    inFlightSends.clear()
    recentSends.clear()
    failedRemoteEnvUntil.clear()
    lastKnownOmittedRemoteEnvIds = []
    if (agentStatusDebounceTimer) {
      clearTimeout(agentStatusDebounceTimer)
      agentStatusDebounceTimer = null
    }
    if (typeof stopKeybindingsWatch === 'function') {
      stopKeybindingsWatch()
      stopKeybindingsWatch = null
    }
    if (stopSettingsWatch) {
      if (typeof stopSettingsWatch.dispose === 'function') {
        stopSettingsWatch.dispose()
      } else if (typeof stopSettingsWatch === 'function') {
        stopSettingsWatch()
      }
      stopSettingsWatch = null
    }
    stopSyncWatcher()
  }

  function enqueueStateWrite(task) {
    const next = persistQueue.then(task, task)
    persistQueue = next.catch(() => {})
    return next
  }

  async function handleExternalSettingsChange() {
    if (internalSyncSettingUpdateInFlight) return
    const res = await enqueueStateWrite(async () => {
      if (internalSyncSettingUpdateInFlight) return { changed: false }
      const prev = { ...settings }
      const prevSig = JSON.stringify(prev)
      await loadSettings()
      if (JSON.stringify(settings) === prevSig) return { changed: false }

      if (settings.syncFilePath !== prev.syncFilePath) {
        syncConfigGeneration += 1
        if (!settings.syncFilePath) {
          stopSyncWatcher()
          syncStatus.active = false
          syncStatus.filePath = null
          syncStatus.error = null
        } else {
          ensureSyncWatcher()
          await pullExternalSyncFileLocked(settings.syncFilePath, syncConfigGeneration).catch(() => {})
        }
      }
      return {
        changed: true,
        autoMultiChanged: settings.autoSelectRecentMultiTab !== prev.autoSelectRecentMultiTab
      }
    })
    if (!res.changed) return

    await syncStatusBar()
    try {
      orca.panels.post('state.changed', {
        state,
        settings,
        syncStatus: getSyncStatusSnapshot()
      })
    } catch {
      // Panel closed
    }

    if (res.autoMultiChanged) {
      scheduleFreshTargetsRefresh(null, { syncBar: true, minStartedAt: Date.now() })
    }
  }

  async function loadSettings() {
    try {
      const res = await orca.host.call('settings.get')
      const s = res?.settings || {}
      settings = {
        syncFilePath: typeof s.syncFilePath === 'string' ? s.syncFilePath.trim() : '',
        steerRunningChat: Boolean(s.steerRunningChat),
        composeOnlyMode: Boolean(s.composeOnlyMode),
        autoSelectNewTab: s.autoSelectNewTab !== false,
        autoSelectRecentMultiTab: Boolean(s.autoSelectRecentMultiTab),
        showStatusBarPins: s.showStatusBarPins !== false,
        statusBarMaxLength:
          typeof s.statusBarMaxLength === 'number' && s.statusBarMaxLength >= 4
            ? Math.min(32, Math.floor(s.statusBarMaxLength))
            : 14
      }
    } catch (err) {
      orca.log(`settings.get failed: ${err?.message || err}`)
    }
    return settings
  }

  async function loadState(preferSyncFile = true) {
    return enqueueStateWrite(async () => {
      await loadSettings()
      let stored = null
      try {
        const res = await orca.host.call('storage.get', { key: STORAGE_KEY })
        if (res && res.value) {
          stored = normalizeState(res.value, uiLocale)
        }
      } catch (err) {
        orca.log(`storage.get failed: ${err?.message || err}`)
      }

      let next = stored || createDefaultState(uiLocale)
      let loadedFromSyncFile = false

      if (preferSyncFile && settings.syncFilePath) {
        const inspected = inspectSyncFile(settings.syncFilePath)
        if (inspected.status === 'ok') {
          syncStatus.filePath = inspected.filePath
          syncStatus.error = null
          const isUntouchedLocal = !stored || detectUntouchedSampleLocale(next) !== null
          if (isUntouchedLocal || inspected.state.updatedAt > (stored ? stored.updatedAt : 0)) {
            next = mergeLocalUsage(inspected.state, stored)
            loadedFromSyncFile = true
            syncStatus.lastSyncedAt = Date.now()
            try {
              await orca.host.call('storage.set', { key: STORAGE_KEY, value: next })
            } catch {
              // Ignore storage write error
            }
          }
        } else if (inspected.status === 'invalid' || inspected.status === 'error') {
          syncStatus.filePath = inspected.filePath
          syncStatus.error = inspected.error || 'Sync file read error'
          orca.log(`syncFile read error (${inspected.status}): ${syncStatus.error}`)
        }
      }

      if (hasConfirmedUiLocale && !loadedFromSyncFile) {
        const reseeded = stored ? reseedUntouchedState(next, uiLocale) : null
        if (reseeded) {
          next = reseeded
          try {
            await orca.host.call('storage.set', { key: STORAGE_KEY, value: next })
          } catch {
            // Ignore storage write error
          }
        } else if (!stored) {
          try {
            await orca.host.call('storage.set', { key: STORAGE_KEY, value: next })
          } catch {
            // Ignore initial seed error
          }
        }
      }

      if (preferSyncFile && settings.syncFilePath && !loadedFromSyncFile && (stored || hasConfirmedUiLocale)) {
        const existingFile = inspectSyncFile(settings.syncFilePath)
        if (existingFile.status === 'missing') {
          try {
            writeSyncFileTracked(settings.syncFilePath, next, { exclusive: true })
          } catch (err) {
            if (err?.code !== 'EEXIST') {
              syncStatus.error = err?.message || String(err)
              orca.log(`initial syncFile write failed: ${syncStatus.error}`)
            }
          }
        }
      }

      state = next
      ensureSyncWatcher()
      await syncStatusBar()
      return state
    })
  }

  async function persistStateLocked(
    nextRaw,
    { touchTimestamp = true, skipStatusBar = false, skipSyncFile = false, usageOnly = false } = {}
  ) {
    const normalized = normalizeState(nextRaw, uiLocale)
    if (touchTimestamp) {
      normalized.updatedAt = Date.now()
    }
    state = normalized
    await orca.host.call('storage.set', { key: STORAGE_KEY, value: state })
    let syncResult = { synced: false, filePath: null, error: null }
    if (!skipSyncFile && settings.syncFilePath) {
      try {
        syncResult = { ...writeSyncFileTracked(settings.syncFilePath, state), error: null }
        ensureSyncWatcher()
      } catch (err) {
        syncResult = { synced: false, filePath: settings.syncFilePath, error: err?.message || String(err) }
        syncStatus.error = syncResult.error
        orca.log(`syncFile write failed: ${syncResult.error}`)
      }
    }
    if (!skipStatusBar) {
      await syncStatusBar()
    }
    try {
      orca.panels.post('state.changed', {
        state,
        settings,
        syncResult,
        syncStatus: getSyncStatusSnapshot(),
        usageOnly: Boolean(usageOnly)
      })
    } catch {
      // No open panels
    }
    return { state, settings, syncResult, syncStatus: getSyncStatusSnapshot() }
  }

  async function persistState(nextRaw, options = {}) {
    return enqueueStateWrite(() => persistStateLocked(nextRaw, options))
  }

  function getPinnedSlots() {
    return resolvePinnedSlots(state.snippets, activeProjectName)
  }

  function truncateLabel(label, maxLen) {
    if (label.length <= maxLen) return label
    return label.slice(0, Math.max(1, maxLen - 1)) + '…'
  }

  async function loadSelectedTargets() {
    try {
      const res = await orca.host.call('storage.get', { key: SELECTED_TARGETS_STORAGE_KEY })
      const entries = res?.value
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [wsKey, rawVal] of Object.entries(entries)) {
          if (typeof wsKey !== 'string' || !wsKey || selectedTargetByWorkspace.has(wsKey)) continue
          const targetKey =
            typeof rawVal === 'string'
              ? rawVal
              : rawVal && typeof rawVal === 'object' && typeof rawVal.key === 'string'
                ? rawVal.key
                : ''
          if (targetKey && targetKey !== 'auto') {
            selectedTargetByWorkspace.set(wsKey, targetKey)
          }
        }
      }
      selectedTargetsLoaded = true
    } catch (err) {
      orca.log(`loadSelectedTargets failed: ${err?.message || err}`)
    }
  }

  function persistSelectedTargets() {
    if (!selectedTargetsLoaded) return
    while (selectedTargetByWorkspace.size > MAX_REMEMBERED_WORKSPACES) {
      const oldestKey = selectedTargetByWorkspace.keys().next().value
      if (oldestKey === undefined) break
      selectedTargetByWorkspace.delete(oldestKey)
    }
    const obj = {}
    for (const [k, v] of selectedTargetByWorkspace.entries()) {
      if (typeof v === 'string' && v && v !== 'auto') {
        obj[k] = v
      }
    }
    void orca.host.call('storage.set', { key: SELECTED_TARGETS_STORAGE_KEY, value: obj }).catch((err) => {
      orca.log(`persistSelectedTargets failed: ${err?.message || err}`)
    })
  }

  async function loadTargetOrders() {
    try {
      const res = await orca.host.call('storage.get', { key: TARGET_ORDER_STORAGE_KEY })
      const entries = res?.value
      if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
        for (const [wsKey, keys] of Object.entries(entries)) {
          if (typeof wsKey === 'string' && Array.isArray(keys) && !seenTargetOrderByWorkspace.has(wsKey)) {
            const seenMap = new Map()
            for (const k of keys) {
              if (typeof k === 'string' && k && !seenMap.has(k)) {
                seenMap.set(k, seenMap.size)
              }
            }
            if (seenMap.size > 0) {
              seenTargetOrderByWorkspace.set(wsKey, seenMap)
            }
          }
        }
      }
      targetOrdersLoaded = true
    } catch (err) {
      orca.log(`loadTargetOrders failed: ${err?.message || err}`)
    }
  }

  function persistTargetOrders() {
    if (!targetOrdersLoaded) return
    while (seenTargetOrderByWorkspace.size > MAX_REMEMBERED_WORKSPACES) {
      const oldestKey = seenTargetOrderByWorkspace.keys().next().value
      if (oldestKey === undefined) break
      seenTargetOrderByWorkspace.delete(oldestKey)
    }
    const obj = {}
    for (const [wsKey, seenMap] of seenTargetOrderByWorkspace.entries()) {
      const ordered = [...seenMap.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([k]) => k)
        .slice(-MAX_REMEMBERED_TARGETS_PER_WS)
      if (ordered.length > 0) obj[wsKey] = ordered
    }
    void orca.host.call('storage.set', { key: TARGET_ORDER_STORAGE_KEY, value: obj }).catch((err) => {
      orca.log(`persistTargetOrders failed: ${err?.message || err}`)
    })
  }

  function ensureTargetsStateReady() {
    if (!targetsStateReadyPromise) {
      targetsStateReadyPromise = Promise.all([loadSelectedTargets(), loadTargetOrders()])
    }
    return targetsStateReadyPromise
  }

  async function syncStatusBar() {
    const showPins = settings.showStatusBarPins !== false
    const pinned = showPins ? getPinnedSlots() : Array(MAX_PINNED_SLOTS).fill(null)
    const maxLen = settings.statusBarMaxLength || 14
    const tasks = []
    for (let i = 0; i < MAX_PINNED_SLOTS; i++) {
      const slotId = `slot-${i + 1}`
      const snippet = pinned[i]
      const pending = pendingStatusBarConfirm.get(i)
      let payload
      if (snippet) {
        const isSending = inFlightSends.has(snippet.id)
        const isConfirming = !isSending && pending && pending.snippetId === snippet.id
        const effectiveSbMode =
          settings.composeOnlyMode && (snippet.mode || 'send') === 'send'
            ? 'insert'
            : snippet.mode || 'send'
        const modeHint =
          effectiveSbMode === 'send'
            ? tr('sbModeSend')
            : effectiveSbMode === 'insert'
              ? tr('sbModeInsert')
              : tr('sbModeCopy')
        const shortcutHint = effectiveShortcuts?.slots?.[i]?.display || ''
        const metaParts = [modeHint]
        if (shortcutHint) metaParts.push(shortcutHint)
        const metaHint = metaParts.join(' · ')
        const slotNum = String(i + 1)
        const prefix = snippet.icon ? `${snippet.icon} ` : ''
        const previewText = truncateLabel(snippet.text.replace(/\s+/g, ' ').trim(), 240)
        payload = {
          id: slotId,
          text: isSending
            ? `${slotNum} ⏳ ${truncateLabel(snippet.label, Math.max(4, maxLen - 2))}`
            : isConfirming
              ? `⚠️ ${tr('sureQ')} ${truncateLabel(snippet.label, 8)}`
              : `${slotNum} ${prefix}${truncateLabel(snippet.label, maxLen)}`,
          tone: isSending
            ? 'accent'
            : isConfirming
              ? 'warning'
              : toneToStatusBarTone(snippet.tone || 'neutral'),
          tooltip: truncateLabel(
            isSending
              ? tr('sbSendingTooltip', { label: snippet.label })
              : isConfirming
                ? tr('sbConfirmTooltip', { text: previewText })
                : `${previewText} (${metaHint})`,
            250
          ),
          visible: true
        }
      } else {
        payload = {
          id: slotId,
          text: '',
          visible: false
        }
      }
      const sig = JSON.stringify(payload)
      if (lastStatusBarSlotJson.get(slotId) === sig) continue
      lastStatusBarSlotJson.set(slotId, sig)
      tasks.push(
        orca.host.call('statusBar.update', payload).catch((err) => {
          lastStatusBarSlotJson.delete(slotId)
          orca.log(`statusBar.update ${slotId} failed: ${err?.message || err}`)
        })
      )
    }
    if (tasks.length > 0) {
      await Promise.all(tasks)
    }
  }

  async function resolveOwnPluginKey() {
    if (cachedPluginKey) return cachedPluginKey
    try {
      const res = await runOrcaJson(['plugin', 'list'], 6000)
      const plugins = res?.result?.plugins || []
      const matches = plugins.filter(
        (p) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith('.quick-prompts')
      )
      const match = matches.find((p) => p.status === 'running') || matches[0]
      if (match) {
        cachedPluginKey = match.pluginKey
        return cachedPluginKey
      }
    } catch (err) {
      orca.log(`resolveOwnPluginKey failed: ${err?.message || err}`)
    }
    return 'local.quick-prompts'
  }

  function matchWorkspaceInList(ctx, allWs, workspacePath) {
    let matched =
      (ctx.workspaceId && allWs.find((w) => w.id === ctx.workspaceId)) ||
      (workspacePath && allWs.find((w) => w.path === workspacePath)) ||
      null
    if (!matched && ctx.displayName) {
      const nameCandidates = allWs.filter(
        (w) => w.name === ctx.displayName && (!ctx.branch || w.branch === ctx.branch)
      )
      if (nameCandidates.length === 1) {
        matched = nameCandidates[0]
      }
    }
    return matched
  }

  function buildWorkspaceMetaFromContext(ctx, allWs) {
    if (!ctx) {
      return { context: null, projectName: null, hostId: 'local', workspacePath: null, resolvedWorktreeId: null }
    }
    let projectName = null
    let hostId = 'local'
    let workspacePath = null
    let resolvedWorktreeId = null
    if (typeof ctx.workspaceId === 'string') {
      const rtMatch = ctx.workspaceId.match(/runtime:([a-zA-Z0-9-]+)/)
      if (rtMatch) {
        hostId = `runtime:${rtMatch[1]}`
      }
      const sepIdx = ctx.workspaceId.indexOf('::')
      if (sepIdx !== -1) {
        workspacePath = ctx.workspaceId.slice(sepIdx + 2)
        resolvedWorktreeId = ctx.workspaceId
      }
    }
    const matched = matchWorkspaceInList(ctx, allWs || [], workspacePath)
    if (matched) {
      if (matched.project) projectName = matched.project
      if (matched.hostId) hostId = matched.hostId
      if (matched.path) workspacePath = matched.path
    }
    if (ctx.workspaceId && !workspacePath && resolvedRemoteWorktreeByWsId.has(ctx.workspaceId)) {
      const cached = resolvedRemoteWorktreeByWsId.get(ctx.workspaceId)
      if (cached.worktreeId) resolvedWorktreeId = cached.worktreeId
      if (cached.workspacePath) workspacePath = cached.workspacePath
      if (cached.projectName && !projectName) projectName = cached.projectName
      if (cached.envId && hostId === 'local') hostId = `runtime:${cached.envId}`
    }
    return { context: ctx, projectName, hostId, workspacePath, resolvedWorktreeId }
  }

  async function resolveActiveWorkspaceMeta(ctxOverride = null, expectedEpoch = null) {
    const startEpoch = typeof expectedEpoch === 'number' ? expectedEpoch : workspaceEpoch
    let ctx = ctxOverride
    if (!ctx) {
      try {
        ctx = await orca.host.call('workspace.readContext')
      } catch {
        ctx = null
      }
    }
    if (startEpoch === workspaceEpoch) {
      activeContext = ctx
    }
    if (!ctx) {
      if (startEpoch === workspaceEpoch) {
        activeProjectName = null
      }
      return { context: null, projectName: null, hostId: 'local', workspacePath: null }
    }

    let allWs = cachedWorkspaceList?.workspaces || []
    const cacheStale = !cachedWorkspaceList || Date.now() - cachedWorkspaceList.fetchedAt > 30000
    const cacheHasMatch = !cacheStale && Boolean(matchWorkspaceInList(ctx, allWs, null))
    if (cacheStale || !cacheHasMatch) {
      try {
        const wsList = await orca.host.call('workspace.list', { includeStatus: false })
        allWs = wsList?.workspaces || []
        cachedWorkspaceList = { workspaces: allWs, fetchedAt: Date.now() }
      } catch {
        // workspace.list optional fallback
      }
    }

    const meta = buildWorkspaceMetaFromContext(ctx, allWs)
    if (startEpoch === workspaceEpoch) {
      const prevProject = activeProjectName
      activeProjectName = meta.projectName
      if (prevProject !== activeProjectName) {
        void syncStatusBar()
      }
    }
    return meta
  }

  function extractInstanceId(workspaceId) {
    if (typeof workspaceId !== 'string') return null
    const m = workspaceId.match(/^identity:wt2:[^:]+:([a-zA-Z0-9-]+)$/)
    return m ? m[1] : null
  }

  function pickProbeableRemoteEnvs(envIds) {
    if (!Array.isArray(envIds) || envIds.length === 0) return []
    const now = Date.now()
    const ready = envIds.filter((id) => (failedRemoteEnvUntil.get(id) || 0) <= now)
    return ready.length > 0 ? ready : envIds
  }

  function raceFirstMatch(items, worker) {
    if (!Array.isArray(items) || items.length === 0) return Promise.resolve(null)
    return new Promise((resolve) => {
      let pending = items.length
      let settled = false
      for (const item of items) {
        Promise.resolve()
          .then(() => worker(item))
          .then((res) => {
            if (!settled && res) {
              settled = true
              resolve(res)
            }
          })
          .catch(() => {})
          .finally(() => {
            pending -= 1
            if (!settled && pending === 0) {
              settled = true
              resolve(null)
            }
          })
      }
    })
  }

  function findCachedRemoteEnvForWorkspace(ctx, meta) {
    const now = Date.now()
    for (const [rEnvId, snap] of cachedRemoteAgentsSnapshotByEnv.entries()) {
      if ((failedRemoteEnvUntil.get(rEnvId) || 0) > now) continue
      if ((snap?.agents || []).some((a) => agentMatchesWorkspace(a, ctx, meta))) {
        return { envId: rEnvId, snap }
      }
    }
    return null
  }

  async function resolveRemoteWorktreeIdentity(ctx, envIds) {
    const wsId = ctx?.workspaceId
    if (!wsId) return null
    if (resolvedRemoteWorktreeByWsId.has(wsId)) {
      return resolvedRemoteWorktreeByWsId.get(wsId)
    }
    const instId = extractInstanceId(wsId)
    if (!instId || !envIds || envIds.length === 0) return null

    const probeEnvs = pickProbeableRemoteEnvs(envIds)
    const found = await raceFirstMatch(probeEnvs, async (rEnvId) => {
      try {
        const r = await runOrcaJson(['worktree', 'list', '--environment', rEnvId], 6000)
        if (!r || r.ok === false || !Array.isArray(r?.result?.worktrees)) {
          failedRemoteEnvUntil.set(rEnvId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
          return null
        }
        failedRemoteEnvUntil.delete(rEnvId)
        const hit = r.result.worktrees.find(
          (w) => w.instanceId === instId || w.identity?.instanceId === instId || (w.identity?.key && w.identity.key.endsWith(`:${instId}`))
        )
        if (!hit) return null
        const proj =
          typeof hit.projectId === 'string' && hit.projectId.includes('/')
            ? hit.projectId.split('/').pop()
            : null
        return {
          envId: rEnvId,
          worktreeId: hit.id || null,
          workspacePath: hit.path || null,
          projectName: proj
        }
      } catch {
        failedRemoteEnvUntil.set(rEnvId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
        return null
      }
    })
    if (found) {
      resolvedRemoteWorktreeByWsId.set(wsId, found)
      resolvedEnvByWorkspace.set(wsId, found.envId)
    }
    return found
  }

  function agentMatchesWorkspace(agentRow, ctx, meta) {
    if (!agentRow) return false
    const wtId = typeof agentRow.worktreeId === 'string' ? agentRow.worktreeId : ''
    if (meta.resolvedWorktreeId && wtId) {
      return wtId === meta.resolvedWorktreeId
    }
    if (meta.workspacePath && wtId) {
      return wtId === meta.workspacePath || wtId.endsWith(`::${meta.workspacePath}`)
    }
    if (ctx.workspaceId && wtId && wtId === ctx.workspaceId) return true
    if (agentRow.workspace && ctx.displayName && agentRow.workspace === ctx.displayName) {
      if (!meta.projectName || !agentRow.repo || agentRow.repo === meta.projectName) {
        return true
      }
    }
    return false
  }

  function hasActiveAgentApi(ctx) {
    return Boolean(ctx && Object.prototype.hasOwnProperty.call(ctx, 'activeAgent') && ctx.activeAgent !== undefined)
  }

  function activeAgentSignature(activeAgent) {
    if (!activeAgent) return 'none'
    return `${activeAgent.surface || ''}:${activeAgent.orcaSessionId || ''}:${activeAgent.terminalId || ''}`
  }

  function resolveFocusedTargetKey(activeAgent, targets) {
    if (!activeAgent || !Array.isArray(targets) || targets.length === 0) return null
    if (activeAgent.surface === 'chat') {
      if (activeAgent.orcaSessionId) {
        const hit = targets.find((t) => t.kind === 'chat' && t.id === activeAgent.orcaSessionId)
        if (hit) return hit.key
      }
      return null
    }
    if (activeAgent.surface === 'terminal') {
      if (activeAgent.terminalId) {
        const hit = targets.find((t) => t.kind === 'terminal' && t.id === activeAgent.terminalId)
        if (hit) return hit.key
      }
      if (activeAgent.orcaSessionId) {
        const hit = targets.find(
          (t) =>
            t.kind === 'terminal' &&
            (t.orcaSessionId === activeAgent.orcaSessionId || t.id === activeAgent.orcaSessionId)
        )
        if (hit) return hit.key
      }
      return null
    }
    return null
  }

  function computeTargetSelection(wsKey, targets, ctx = null) {
    const pickMostRecent = () => {
      let best = targets[0] || null
      for (const t of targets) {
        if ((t.updatedAt || 0) > (best?.updatedAt || 0)) {
          best = t
        }
      }
      return best
    }

    const chatTargets = targets.filter((t) => t.kind === 'chat')
    const cliAgentTerms = targets.filter((t) => t.kind === 'terminal' && t.agent && t.agent !== 'terminal')
    const singleChatWithPlainTerminals =
      chatTargets.length === 1 && cliAgentTerms.length === 0 ? chatTargets[0] : null
    const hostSupportsTabs = Array.isArray(ctx?.tabs)

    if (hasActiveAgentApi(ctx)) {
      const nextSig = activeAgentSignature(ctx.activeAgent)
      const prevSig = lastObservedActiveAgentSigByWorkspace.get(wsKey)
      if (prevSig !== undefined && prevSig !== nextSig) {
        manualOverrideByWorkspace.delete(wsKey)
      }
      lastObservedActiveAgentSigByWorkspace.set(wsKey, nextSig)

      const focusedKey = resolveFocusedTargetKey(ctx.activeAgent, targets)
      if (focusedKey) {
        lastFocusedTargetKeyByWorkspace.set(wsKey, focusedKey)
      }

      const rawManual = manualOverrideByWorkspace.get(wsKey)
      const validManualKey = rawManual && targets.some((t) => t.key === rawManual) ? rawManual : null
      if (rawManual && !validManualKey) {
        manualOverrideByWorkspace.delete(wsKey)
      }

      if (validManualKey) {
        return {
          selectedTargetKey: validManualKey,
          effectiveTargetKey: validManualKey,
          focusedTargetKey: focusedKey,
          hostSupportsActiveAgent: true,
          hostSupportsTabs
        }
      }

      if (focusedKey) {
        return {
          selectedTargetKey: 'auto',
          effectiveTargetKey: focusedKey,
          focusedTargetKey: focusedKey,
          hostSupportsActiveAgent: true,
          hostSupportsTabs
        }
      }

      const lastFocusedKey = lastFocusedTargetKeyByWorkspace.get(wsKey)
      const lastFocusedTarget = lastFocusedKey ? targets.find((t) => t.key === lastFocusedKey) || null : null
      const fallbackTarget =
        targets.length === 1
          ? targets[0]
          : singleChatWithPlainTerminals
            ? singleChatWithPlainTerminals
            : settings.autoSelectRecentMultiTab
              ? lastFocusedTarget || pickMostRecent()
              : null

      return {
        selectedTargetKey: 'auto',
        effectiveTargetKey: fallbackTarget ? fallbackTarget.key : null,
        focusedTargetKey: null,
        hostSupportsActiveAgent: true,
        hostSupportsTabs
      }
    }

    let savedKey = selectedTargetByWorkspace.get(wsKey) || 'auto'
    const hasSavedTarget = savedKey !== 'auto' && targets.some((t) => t.key === savedKey)
    if (savedKey !== 'auto' && !hasSavedTarget && targets.length > 0) {
      selectedTargetByWorkspace.delete(wsKey)
      persistSelectedTargets()
    }
    const activeSavedKey = hasSavedTarget ? savedKey : 'auto'

    const autoTarget =
      targets.length === 1
        ? targets[0]
        : singleChatWithPlainTerminals
          ? singleChatWithPlainTerminals
          : settings.autoSelectRecentMultiTab
            ? pickMostRecent()
            : null

    const effectiveTarget =
      activeSavedKey === 'auto'
        ? autoTarget
        : targets.find((t) => t.key === activeSavedKey) || autoTarget

    return {
      selectedTargetKey: activeSavedKey,
      effectiveTargetKey: effectiveTarget ? effectiveTarget.key : null,
      focusedTargetKey: null,
      hostSupportsActiveAgent: false,
      hostSupportsTabs
    }
  }

  function terminalIdsSignature(terminals) {
    return (terminals || []).map((t) => t.id).sort().join('|')
  }

  function tabsSignature(tabs) {
    if (!Array.isArray(tabs)) return null
    return tabs
      .map((t) => `${t?.kind || ''}:${t?.orcaSessionId || t?.terminalId || t?.title || ''}`)
      .join('|')
  }

  function detectAndSelectNewlyOpenedTarget(wsKey, targets, ctx = null) {
    const prevKeys = knownTargetKeysByWorkspace.get(wsKey)
    const nextKeys = new Set(targets.map((t) => t.key))
    knownTargetKeysByWorkspace.delete(wsKey)
    knownTargetKeysByWorkspace.set(wsKey, nextKeys)
    while (knownTargetKeysByWorkspace.size > MAX_REMEMBERED_WORKSPACES) {
      const oldestKey = knownTargetKeysByWorkspace.keys().next().value
      if (oldestKey === undefined) break
      knownTargetKeysByWorkspace.delete(oldestKey)
    }

    if (!prevKeys || settings.autoSelectNewTab === false) return
    const added = targets.filter((t) => !prevKeys.has(t.key))
    if (added.length !== 1) return

    const newTarget = added[0]
    if (hasActiveAgentApi(ctx)) {
      const focusedKey = resolveFocusedTargetKey(ctx.activeAgent, targets)
      if (!focusedKey || focusedKey === newTarget.key) {
        manualOverrideByWorkspace.delete(wsKey)
        if (!focusedKey && targets.length > 1) {
          lastObservedActiveAgentSigByWorkspace.set(wsKey, activeAgentSignature(ctx.activeAgent))
          manualOverrideByWorkspace.set(wsKey, newTarget.key)
        }
      }
      return
    }

    selectedTargetByWorkspace.delete(wsKey)
    selectedTargetByWorkspace.set(wsKey, newTarget.key)
    persistSelectedTargets()
  }

  function targetsUiSignature(bundle) {
    if (!bundle) return ''
    return JSON.stringify({
      workspace: bundle.workspace || null,
      selectedTargetKey: bundle.selectedTargetKey || null,
      effectiveTargetKey: bundle.effectiveTargetKey || null,
      focusedTargetKey: bundle.focusedTargetKey || null,
      hostSupportsActiveAgent: Boolean(bundle.hostSupportsActiveAgent),
      hostSupportsTabs: Boolean(bundle.hostSupportsTabs),
      targets: (bundle.targets || []).map((t) => ({
        key: t.key,
        kind: t.kind,
        sendVia: t.sendVia,
        id: t.id,
        title: t.title,
        agent: t.agent,
        state: t.state,
        envId: t.envId ?? null
      }))
    })
  }

  function postTargetsToPanel(bundle, { force = false } = {}) {
    if (!bundle) return false
    const sig = targetsUiSignature(bundle)
    if (!force && sig === lastPostedTargetsJson) return false
    lastPostedTargetsJson = sig
    void syncStatusBar()
    try {
      orca.panels.post('targets.changed', bundle)
      return true
    } catch {
      return false
    }
  }

  function recordAgentSnapshot(rawAgents, sourceEnvId) {
    if (disposed) return
    const list = Array.isArray(rawAgents) ? rawAgents : []
    if (sourceEnvId) {
      cachedRemoteAgentsSnapshotByEnv.set(sourceEnvId, { agents: list, fetchedAt: Date.now() })
    } else {
      cachedLocalAgentsSnapshot = { agents: list, fetchedAt: Date.now() }
    }
    if (knownAgentPaneKeys.size > 4000) {
      knownAgentPaneKeys.clear()
      for (const a of cachedLocalAgentsSnapshot?.agents || []) {
        if (a?.paneKey) knownAgentPaneKeys.add(a.paneKey)
      }
      for (const snap of cachedRemoteAgentsSnapshotByEnv.values()) {
        for (const a of snap.agents || []) {
          if (a?.paneKey) knownAgentPaneKeys.add(a.paneKey)
        }
      }
    }
    for (const a of list) {
      if (a?.paneKey) knownAgentPaneKeys.add(a.paneKey)
    }
  }

  function recordLocalTerminalsSnapshot(rawTerminals) {
    const list = Array.isArray(rawTerminals) ? rawTerminals : []
    const byHandle = new Map()
    for (const rt of list) {
      if (rt?.handle) byHandle.set(rt.handle, rt)
    }
    cachedLocalTerminalsSnapshot = { byHandle, fetchedAt: Date.now() }
    return byHandle
  }

  function disambiguateSplitTerminalTitles(targets) {
    if (!Array.isArray(targets) || targets.length < 2) return
    const groups = new Map()
    for (const t of targets) {
      if (t.kind !== 'terminal' || !t.tabId) continue
      const baseTitle = t.rawTitle ?? t.title ?? ''
      const groupKey = `${t.tabId}\u0000${baseTitle}`
      const list = groups.get(groupKey) || []
      list.push(t)
      groups.set(groupKey, list)
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue
      const stableGroup = [...group].sort((a, b) => a.key.localeCompare(b.key))
      stableGroup.forEach((t, idx) => {
        const baseTitle = t.rawTitle ?? t.title ?? 'Terminal'
        t.rawTitle = baseTitle
        t.title = `${baseTitle} (${idx + 1})`
      })
    }
  }

  function findTabBarIndex(target, ctxTabs, claimedIndices) {
    if (!Array.isArray(ctxTabs) || ctxTabs.length === 0) return -1
    if (target.kind === 'chat') {
      const idx = ctxTabs.findIndex(
        (tab, i) => !claimedIndices.has(i) && tab?.kind === 'chat' && tab.orcaSessionId && tab.orcaSessionId === target.id
      )
      if (idx !== -1) return idx
    }
    if (target.kind === 'terminal') {
      const byId = ctxTabs.findIndex(
        (tab, i) => !claimedIndices.has(i) && tab?.kind === 'terminal' && tab.terminalId && tab.terminalId === target.id
      )
      if (byId !== -1) return byId
      const matchTitle = target.rawTitle || target.title
      if (target.sendVia === 'terminal-cli' && matchTitle) {
        const titleMatches = []
        ctxTabs.forEach((tab, i) => {
          if (!claimedIndices.has(i) && tab?.kind === 'terminal' && tab.terminalId === null && tab.title === matchTitle) {
            titleMatches.push(i)
          }
        })
        if (titleMatches.length === 1) return titleMatches[0]
      }
    }
    return -1
  }

  function sortTargetsStable(wsKey, targets, ctxTabs = null) {
    let seenMap = seenTargetOrderByWorkspace.get(wsKey)
    if (!seenMap) {
      seenMap = new Map()
      seenTargetOrderByWorkspace.set(wsKey, seenMap)
    } else {
      // Refresh LRU position
      seenTargetOrderByWorkspace.delete(wsKey)
      seenTargetOrderByWorkspace.set(wsKey, seenMap)
    }
    // Seed unseen terminals first (matches Orca's default leftmost terminal tab), then unseen chats
    const unseen = targets.filter((t) => !seenMap.has(t.key))
    if (unseen.length > 0) {
      unseen.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'terminal' ? -1 : 1
        return (a.order ?? 0) - (b.order ?? 0)
      })
      let nextIdx = 0
      for (const v of seenMap.values()) {
        if (v >= nextIdx) nextIdx = v + 1
      }
      for (const t of unseen) {
        seenMap.set(t.key, nextIdx++)
      }
      persistTargetOrders()
    }
    targets.sort((a, b) => {
      const sa = seenMap.get(a.key) ?? 9999
      const sb = seenMap.get(b.key) ?? 9999
      if (sa !== sb) return sa - sb
      return a.key.localeCompare(b.key)
    })

    if (Array.isArray(ctxTabs) && ctxTabs.length > 0 && targets.length > 1) {
      const claimed = new Set()
      const tabIndexByKey = new Map()
      const tabIndexByTabId = new Map()
      let matchedAny = false
      for (const t of targets) {
        const idx = findTabBarIndex(t, ctxTabs, claimed)
        if (idx !== -1) {
          claimed.add(idx)
          tabIndexByKey.set(t.key, idx)
          if (t.tabId && !tabIndexByTabId.has(t.tabId)) {
            tabIndexByTabId.set(t.tabId, idx)
          }
          matchedAny = true
        }
      }
      // Keep sibling split panes grouped at their parent tab's bar position.
      if (tabIndexByTabId.size > 0) {
        for (const t of targets) {
          if (!tabIndexByKey.has(t.key) && t.tabId && tabIndexByTabId.has(t.tabId)) {
            tabIndexByKey.set(t.key, tabIndexByTabId.get(t.tabId))
          }
        }
      }
      if (matchedAny) {
        const stableOrder = new Map(targets.map((t, i) => [t.key, i]))
        targets.sort((a, b) => {
          const ta = tabIndexByKey.has(a.key) ? tabIndexByKey.get(a.key) : Number.MAX_SAFE_INTEGER
          const tb = tabIndexByKey.has(b.key) ? tabIndexByKey.get(b.key) : Number.MAX_SAFE_INTEGER
          if (ta !== tb) return ta - tb
          return (stableOrder.get(a.key) ?? 0) - (stableOrder.get(b.key) ?? 0)
        })
      }
    }
  }

  function buildInstantTargetBundleFromCache(ctx) {
    if (!ctx) return null
    activeContext = ctx
    const wsKey = ctx.workspaceId || ctx.displayName || 'default'
    const meta = buildWorkspaceMetaFromContext(ctx, cachedWorkspaceList?.workspaces || [])
    if (meta.projectName !== activeProjectName) {
      activeProjectName = meta.projectName
      void syncStatusBar()
    }
    const localTerminalCount = (ctx.terminals || []).length
    let envId =
      meta.hostId && meta.hostId.startsWith('runtime:')
        ? meta.hostId.slice('runtime:'.length)
        : resolvedEnvByWorkspace.get(wsKey) || null

    let snap = envId ? cachedRemoteAgentsSnapshotByEnv.get(envId) : cachedLocalAgentsSnapshot
    if (!envId && localTerminalCount === 0) {
      const localHasMatch = (snap?.agents || []).some((a) => agentMatchesWorkspace(a, ctx, meta))
      if (!localHasMatch) {
        const cachedRemote = findCachedRemoteEnvForWorkspace(ctx, meta)
        if (cachedRemote) {
          envId = cachedRemote.envId
          snap = cachedRemote.snap
        }
      }
    }
    const cachedEntry = cachedTargetBundleByWorkspace.get(wsKey)
    if (!snap && !cachedEntry) return null

    const targets = []
    const terminalMetaById = new Map()
    const terminalMetaByPaneKey = new Map()
    if (snap) {
      const matched = (snap.agents || []).filter((a) => agentMatchesWorkspace(a, ctx, meta))
      matched.forEach((a, order) => {
        if (a.kind === 'chat' && a.orcaSessionId) {
          targets.push({
            key: `chat:${a.orcaSessionId}`,
            kind: 'chat',
            sendVia: 'agent-cli',
            id: a.orcaSessionId,
            title: a.title || `${a.agent || 'Agent'} Chat`,
            agent: a.agent || 'chat',
            state: a.state || 'done',
            updatedAt: Number.isFinite(a.updatedAt) ? a.updatedAt : 0,
            order,
            envId
          })
        } else {
          if (a.terminalId) terminalMetaById.set(a.terminalId, { ...a, order })
          if (a.paneKey) terminalMetaByPaneKey.set(a.paneKey, { ...a, order })
        }
      })
    } else if (cachedEntry) {
      for (const t of cachedEntry.bundle.targets || []) {
        if (t.kind === 'chat') targets.push(t)
      }
    }

    const localTermByHandle = !envId ? cachedLocalTerminalsSnapshot?.byHandle || null : null
    for (const [idx, t] of (ctx.terminals || []).entries()) {
      const rt = localTermByHandle?.get(t.id) || null
      if (rt && (rt.writable === false || rt.connected === false)) continue
      const paneKey = rt?.tabId && rt?.leafId ? `${rt.tabId}:${rt.leafId}` : null
      const info =
        terminalMetaById.get(t.id) || (paneKey ? terminalMetaByPaneKey.get(paneKey) : null)
      const baseTitle =
        t.title || rt?.paneTitle || rt?.title || info?.title || rt?.agentIdentity || 'Terminal'
      targets.push({
        key: `term:${t.id}`,
        kind: 'terminal',
        sendVia: 'terminal-host',
        id: t.id,
        orcaSessionId: info?.orcaSessionId || null,
        tabId: rt?.tabId || null,
        rawTitle: baseTitle,
        title: baseTitle,
        agent: info?.agent || rt?.agentIdentity || 'terminal',
        state: info?.state || 'idle',
        updatedAt: Number.isFinite(info?.updatedAt)
          ? info.updatedAt
          : rt?.agentIdentity && Number.isFinite(rt?.lastOutputAt)
            ? rt.lastOutputAt
            : 0,
        order: info?.order ?? (1000 + idx),
        envId
      })
    }

    if (localTerminalCount === 0 && envId && cachedEntry) {
      for (const t of cachedEntry.bundle.targets || []) {
        if (t.kind === 'terminal' && t.sendVia === 'terminal-cli') {
          targets.push({ ...t })
        }
      }
    }

    // Avoid flashing an empty target state before remote paired hosts have been probed for a newly visited workspace.
    if (
      targets.length === 0 &&
      !envId &&
      !cachedEntry &&
      (lastKnownOmittedRemoteEnvIds.length > 0 || cachedRemoteAgentsSnapshotByEnv.size > 0)
    ) {
      return null
    }

    sortTargetsStable(wsKey, targets, ctx.tabs)
    disambiguateSplitTerminalTitles(targets)
    const selection = computeTargetSelection(wsKey, targets, ctx)
    return {
      workspace: {
        id: wsKey,
        displayName: ctx.displayName,
        branch: ctx.branch,
        projectName: meta.projectName,
        hostId: meta.hostId
      },
      targets,
      ...selection
    }
  }

  async function listTargets({
    forceFresh = false,
    bypassInFlight = false,
    minStartedAt = 0,
    ctxOverride = null,
    expectedEpoch = null
  } = {}) {
    const requestedWsKey = ctxOverride
      ? ctxOverride.workspaceId || ctxOverride.displayName || 'default'
      : null
    const requestedTabsSig = ctxOverride ? tabsSignature(ctxOverride.tabs) : null
    const reqEpoch = typeof expectedEpoch === 'number' ? expectedEpoch : workspaceEpoch
    if (!bypassInFlight && inFlightListTargets) {
      const candidate = inFlightListTargets
      const sameWorkspace =
        requestedWsKey !== null
          ? candidate.wsKey === requestedWsKey
          : !lastActiveWsKey || candidate.wsKey === lastActiveWsKey
      const freshEnough =
        !forceFresh ||
        (candidate.epoch === reqEpoch &&
          candidate.startedAt >= minStartedAt &&
          Date.now() - candidate.startedAt < 400)
      if (sameWorkspace && freshEnough) {
        const reused = await candidate.promise
        if (!ctxOverride) {
          return reused
        }
        const reusedTermSig =
          typeof reused.rawLocalTerminalSig === 'string'
            ? reused.rawLocalTerminalSig
            : terminalIdsSignature(
                (reused.targets || []).filter((t) => t.kind === 'terminal' && t.sendVia === 'terminal-host')
              )
        const desiredTermSig = terminalIdsSignature(ctxOverride.terminals)
        const tabsMatch = candidate.tabsSig === requestedTabsSig
        const activeMissing = Boolean(
          ctxOverride.activeAgent &&
            !resolveFocusedTargetKey(ctxOverride.activeAgent, reused.targets || [])
        )
        if (reusedTermSig === desiredTermSig && tabsMatch && !activeMissing) {
          const nextTargets = [...(reused.targets || [])]
          sortTargetsStable(requestedWsKey, nextTargets, ctxOverride.tabs)
          const selection = computeTargetSelection(requestedWsKey, nextTargets, ctxOverride)
          return {
            ...reused,
            targets: nextTargets,
            workspace: reused.workspace
              ? {
                  ...reused.workspace,
                  displayName: ctxOverride.displayName ?? reused.workspace.displayName,
                  branch: ctxOverride.branch ?? reused.workspace.branch
                }
              : reused.workspace,
            ...selection
          }
        }
      }
    }
    const entry = {
      wsKey: requestedWsKey,
      tabsSig: requestedTabsSig,
      epoch: reqEpoch,
      startedAt: Date.now(),
      promise: null
    }
    const run = listTargetsUncached({
      ctxOverride,
      expectedEpoch,
      onMetaResolved: ({ wsKey: resolvedKey, tabsSig: resolvedTabsSig }) => {
        entry.wsKey = resolvedKey
        entry.tabsSig = resolvedTabsSig
      }
    }).finally(() => {
      if (inFlightListTargets === entry) {
        inFlightListTargets = null
      }
    })
    entry.promise = run
    inFlightListTargets = entry
    return run
  }

  async function listTargetsUncached({
    ctxOverride = null,
    expectedEpoch = null,
    onMetaResolved = null
  } = {}) {
    const startEpoch = typeof expectedEpoch === 'number' ? expectedEpoch : workspaceEpoch
    const fetchSeq = ++targetFetchSeq
    await ensureTargetsStateReady()
    const meta = await resolveActiveWorkspaceMeta(ctxOverride, startEpoch)
    const ctx = meta.context
    if (!ctx) {
      return { workspace: null, targets: [], selectedTargetKey: null, effectiveTargetKey: null }
    }

    const targets = []
    const terminalMetaById = new Map()
    const terminalMetaByPaneKey = new Map()
    const wsKey = ctx.workspaceId || ctx.displayName || 'default'
    if (typeof onMetaResolved === 'function') {
      onMetaResolved({ wsKey, tabsSig: tabsSignature(ctx.tabs) })
    }
    const localTerminalCount = (ctx.terminals || []).length
    const envFromHostId = Boolean(meta.hostId && meta.hostId.startsWith('runtime:'))
    let envId = envFromHostId
      ? meta.hostId.slice('runtime:'.length)
      : resolvedEnvByWorkspace.get(wsKey) || null

    // 1. Native Chat + Agent metadata via Orca CLI (supports local and paired remote hosts)
    const cliAgentTerminals = []
    const collectAgents = (rawAgents, sourceEnvId) => {
      const matched = (rawAgents || []).filter((a) => agentMatchesWorkspace(a, ctx, meta))
      matched.forEach((a, order) => {
        if (a.kind === 'chat' && a.orcaSessionId) {
          targets.push({
            key: `chat:${a.orcaSessionId}`,
            kind: 'chat',
            sendVia: 'agent-cli',
            id: a.orcaSessionId,
            title: a.title || `${a.agent || 'Agent'} Chat`,
            agent: a.agent || 'chat',
            state: a.state || 'done',
            updatedAt: Number.isFinite(a.updatedAt) ? a.updatedAt : 0,
            order,
            envId: sourceEnvId
          })
        } else {
          if (a.terminalId) terminalMetaById.set(a.terminalId, { ...a, order })
          if (a.paneKey) terminalMetaByPaneKey.set(a.paneKey, { ...a, order })
          if (!a.terminalId && a.orcaSessionId) {
            cliAgentTerminals.push({ ...a, order, envId: sourceEnvId })
          }
        }
      })
      return matched.length
    }

    // Start local Host API agents.list + local terminal liveness/paneKey probe in parallel with CLI probes
    const hostAgentsPromise = orca.host.call('agents.list').catch(() => null)
    const localTermListPromise =
      localTerminalCount > 0
        ? runOrcaJson(['terminal', 'list'], 6000).catch((err) => {
            orca.log(`local terminal list failed: ${err?.message || err}`)
            return null
          })
        : Promise.resolve(null)
    let prefetchedRemoteTermRes = null
    let prefetchedRemoteTermEnvId = null
    let agentListFailed = false

    try {
      let matchedCount = 0
      let omittedHostIds = []

      if (envId) {
        if (!meta.resolvedWorktreeId && !meta.workspacePath && extractInstanceId(ctx.workspaceId)) {
          const resolved = await resolveRemoteWorktreeIdentity(ctx, [envId])
          if (resolved) {
            meta.resolvedWorktreeId = resolved.worktreeId
            meta.workspacePath = resolved.workspacePath
            if (resolved.projectName && !meta.projectName) {
              meta.projectName = resolved.projectName
              if (startEpoch === workspaceEpoch) {
                activeProjectName = resolved.projectName
              }
            }
          }
        }
        const wtArgs = meta.resolvedWorktreeId ? ['--worktree', `id:${meta.resolvedWorktreeId}`] : []
        const agentReq = runOrcaJson(['agent', 'list', '--environment', envId], 8000)
        const termReq =
          localTerminalCount === 0
            ? runOrcaJson(['terminal', 'list', '--environment', envId, ...wtArgs], 6000).catch((err) => {
                orca.log(`remote terminal list failed: ${err?.message || err}`)
                return null
              })
            : Promise.resolve(null)
        const [res, termRes] = await Promise.all([agentReq, termReq])
        prefetchedRemoteTermRes = termRes
        prefetchedRemoteTermEnvId = envId
        if (!res || res.ok === false || !Array.isArray(res?.result?.agents)) {
          agentListFailed = true
          failedRemoteEnvUntil.set(envId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
        } else {
          failedRemoteEnvUntil.delete(envId)
          recordAgentSnapshot(res.result.agents, envId)
        }
        matchedCount = collectAgents(res?.result?.agents, envId)
        if (!envFromHostId && !agentListFailed && matchedCount === 0 && !(termRes?.result?.terminals?.length > 0)) {
          resolvedEnvByWorkspace.delete(wsKey)
          envId = null
          prefetchedRemoteTermRes = null
          prefetchedRemoteTermEnvId = null
        }
      }

      if (!envFromHostId && matchedCount === 0 && !prefetchedRemoteTermRes) {
        const localRes = await runOrcaJson(['agent', 'list'], 8000)
        if (!localRes || localRes.ok === false || !Array.isArray(localRes?.result?.agents)) {
          agentListFailed = true
        } else {
          recordAgentSnapshot(localRes.result.agents, null)
        }
        matchedCount = collectAgents(localRes?.result?.agents, null)
        omittedHostIds = localRes?.result?.hostScope?.omittedHostIds || []

        // Paired remote workspaces are omitted from default `agent list`; resolve identity & probe omitted runtimes
        if (matchedCount === 0 && omittedHostIds.length > 0) {
          const remoteEnvIds = omittedHostIds
            .filter((h) => typeof h === 'string' && h.startsWith('runtime:'))
            .map((h) => h.slice('runtime:'.length))
          lastKnownOmittedRemoteEnvIds = remoteEnvIds

          if (!meta.resolvedWorktreeId && !meta.workspacePath && extractInstanceId(ctx.workspaceId)) {
            const resolved = await resolveRemoteWorktreeIdentity(ctx, remoteEnvIds)
            if (resolved) {
              meta.resolvedWorktreeId = resolved.worktreeId
              meta.workspacePath = resolved.workspacePath
              if (resolved.projectName && !meta.projectName) {
                meta.projectName = resolved.projectName
                if (startEpoch === workspaceEpoch) {
                  activeProjectName = resolved.projectName
                }
              }
              envId = resolved.envId
              const wtArgs = meta.resolvedWorktreeId ? ['--worktree', `id:${meta.resolvedWorktreeId}`] : []
              const [r, termRes] = await Promise.all([
                runOrcaJson(['agent', 'list', '--environment', resolved.envId], 6000),
                localTerminalCount === 0
                  ? runOrcaJson(['terminal', 'list', '--environment', resolved.envId, ...wtArgs], 6000).catch(() => null)
                  : Promise.resolve(null)
              ])
              prefetchedRemoteTermRes = termRes
              prefetchedRemoteTermEnvId = resolved.envId
              if (Array.isArray(r?.result?.agents)) {
                failedRemoteEnvUntil.delete(resolved.envId)
                recordAgentSnapshot(r.result.agents, resolved.envId)
              } else {
                failedRemoteEnvUntil.set(resolved.envId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
              }
              matchedCount = collectAgents(r?.result?.agents || [], resolved.envId)
            }
          }

          if (matchedCount === 0 && !prefetchedRemoteTermRes && remoteEnvIds.length > 0) {
            const probeOneRemoteEnv = async (rEnvId) => {
              const startedAt = Date.now()
              try {
                const r = await runOrcaJson(['agent', 'list', '--environment', rEnvId], 6000)
                if (disposed) return null
                if (!r || r.ok === false || !Array.isArray(r?.result?.agents)) {
                  failedRemoteEnvUntil.set(rEnvId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
                  return null
                }
                failedRemoteEnvUntil.delete(rEnvId)
                const existing = cachedRemoteAgentsSnapshotByEnv.get(rEnvId)
                if (!existing || existing.fetchedAt <= startedAt) {
                  recordAgentSnapshot(r.result.agents, rEnvId)
                }
                const agents = r.result.agents
                return agents.some((a) => agentMatchesWorkspace(a, ctx, meta))
                  ? { rEnvId, agents }
                  : null
              } catch {
                if (!disposed) {
                  failedRemoteEnvUntil.set(rEnvId, Date.now() + REMOTE_ENV_FAILURE_BACKOFF_MS)
                }
                return null
              }
            }

            // Order any cached-matching env first, and race concurrently so an offline peer never stalls discovery.
            const cachedHint = findCachedRemoteEnvForWorkspace(ctx, meta)
            const probeEnvs = pickProbeableRemoteEnvs(remoteEnvIds)
            if (cachedHint && probeEnvs.includes(cachedHint.envId)) {
              probeEnvs.splice(probeEnvs.indexOf(cachedHint.envId), 1)
              probeEnvs.unshift(cachedHint.envId)
            }
            const hit = await raceFirstMatch(probeEnvs, probeOneRemoteEnv)
            if (hit) {
              const count = collectAgents(hit.agents, hit.rEnvId)
              if (count > 0) {
                resolvedEnvByWorkspace.set(wsKey, hit.rEnvId)
                envId = hit.rEnvId
                matchedCount += count
              }
            }
          }
        }
      }
    } catch (err) {
      agentListFailed = true
      orca.log(`orca agent list failed: ${err?.message || err}`)
    }

    // 2. Host API agents.list + local terminal metadata (already awaited in parallel)
    const [agentRes, localTermRes] = await Promise.all([hostAgentsPromise, localTermListPromise])
    const localTermListOk = Boolean(
      localTermRes && localTermRes.ok !== false && Array.isArray(localTermRes?.result?.terminals)
    )
    const localTermListFailed = localTerminalCount > 0 && !localTermListOk
    const localTermByHandle = localTermListOk
      ? recordLocalTerminalsSnapshot(localTermRes.result.terminals)
      : cachedLocalTerminalsSnapshot?.byHandle ?? null
    for (const a of agentRes?.agents || []) {
      if (a.terminalId && !terminalMetaById.has(a.terminalId)) {
        terminalMetaById.set(a.terminalId, {
          agent: a.agent,
          state: a.state,
          title: a.title,
          updatedAt: Number.isFinite(a.stateStartedAt) ? a.stateStartedAt : 0,
          order: 999
        })
      }
    }

    if (!loggedHostContextCapabilities) {
      loggedHostContextCapabilities = true
      orca.log(
        `Host context API: activeAgent=${hasActiveAgentApi(ctx)} tabs=${Array.isArray(ctx.tabs)}`
      )
    }

    // 3. Terminals in focused workspace (filter out exited/unwritable local tabs via terminal list)
    for (const [idx, t] of (ctx.terminals || []).entries()) {
      const rt = localTermByHandle?.get(t.id) || null
      if (rt && (rt.writable === false || rt.connected === false)) continue
      const paneKey = rt?.tabId && rt?.leafId ? `${rt.tabId}:${rt.leafId}` : null
      const idInfo = terminalMetaById.get(t.id) || null
      const paneInfo = paneKey ? terminalMetaByPaneKey.get(paneKey) : null
      const info =
        idInfo || paneInfo
          ? {
              ...(paneInfo || {}),
              ...(idInfo || {}),
              orcaSessionId: paneInfo?.orcaSessionId || idInfo?.orcaSessionId || null,
              agent: idInfo?.agent || paneInfo?.agent || null,
              state: idInfo?.state || paneInfo?.state || null,
              title: idInfo?.title || paneInfo?.title || null,
              updatedAt:
                Math.max(
                  Number.isFinite(idInfo?.updatedAt) ? idInfo.updatedAt : 0,
                  Number.isFinite(paneInfo?.updatedAt) ? paneInfo.updatedAt : 0
                ) || undefined,
              order: paneInfo?.order ?? idInfo?.order
            }
          : null
      const baseTitle =
        t.title || rt?.paneTitle || rt?.title || info?.title || rt?.agentIdentity || 'Terminal'
      targets.push({
        key: `term:${t.id}`,
        kind: 'terminal',
        sendVia: 'terminal-host',
        id: t.id,
        orcaSessionId: info?.orcaSessionId || null,
        tabId: rt?.tabId || null,
        rawTitle: baseTitle,
        title: baseTitle,
        agent: info?.agent || rt?.agentIdentity || 'terminal',
        state: info?.state || 'idle',
        updatedAt: Number.isFinite(info?.updatedAt)
          ? info.updatedAt
          : rt?.agentIdentity && Number.isFinite(rt?.lastOutputAt)
            ? rt.lastOutputAt
            : 0,
        order: info?.order ?? (1000 + idx),
        envId
      })
    }

    // 4. Remote (paired) live terminals via `orca terminal list --environment <envId>`
    if (localTerminalCount === 0 && envId) {
      try {
        let termRes = prefetchedRemoteTermEnvId === envId ? prefetchedRemoteTermRes : null
        if (!termRes) {
          const wtArgs = meta.resolvedWorktreeId ? ['--worktree', `id:${meta.resolvedWorktreeId}`] : []
          termRes = await runOrcaJson(['terminal', 'list', '--environment', envId, ...wtArgs], 6000)
        }
        const remoteTerms = (termRes?.result?.terminals || []).filter((rt) => {
          if (!rt?.handle || rt.writable === false || rt.connected === false) return false
          if (meta.resolvedWorktreeId && rt.worktreeId) return rt.worktreeId === meta.resolvedWorktreeId
          if (meta.workspacePath && rt.worktreePath) return rt.worktreePath === meta.workspacePath
          return true
        })
        remoteTerms.forEach((rt, idx) => {
          const paneKey = rt.tabId && rt.leafId ? `${rt.tabId}:${rt.leafId}` : null
          const info =
            terminalMetaById.get(rt.handle) || (paneKey ? terminalMetaByPaneKey.get(paneKey) : null)
          const baseTitle =
            rt.paneTitle || rt.title || info?.title || `${rt.agentIdentity || 'Terminal'}`
          targets.push({
            key: `rterm:${rt.handle}`,
            kind: 'terminal',
            sendVia: 'terminal-cli',
            id: rt.handle,
            orcaSessionId: info?.orcaSessionId || null,
            tabId: rt.tabId || null,
            rawTitle: baseTitle,
            title: baseTitle,
            agent: info?.agent || rt.agentIdentity || 'terminal',
            state: info?.state || 'idle',
            updatedAt: Number.isFinite(info?.updatedAt)
              ? info.updatedAt
              : rt.agentIdentity && Number.isFinite(rt.lastOutputAt)
                ? rt.lastOutputAt
                : 0,
            order: info?.order ?? (1000 + idx),
            envId
          })
        })
      } catch (err) {
        orca.log(`remote terminal list failed: ${err?.message || err}`)
      }
    }

    // 5. Sleeping/unattached remote terminal agents fallback (copy-only only when no chat or live terminal exists)
    if (targets.length === 0 && cliAgentTerminals.length > 0) {
      for (const a of cliAgentTerminals) {
        targets.push({
          key: `agent-term:${a.orcaSessionId}`,
          kind: 'terminal',
          sendVia: 'copy-only',
          id: a.orcaSessionId,
          orcaSessionId: a.orcaSessionId,
          title: a.title || `${a.agent || 'Agent'} Terminal`,
          agent: a.agent || 'terminal',
          state: a.state || 'done',
          order: a.order,
          envId: a.envId ?? envId
        })
      }
    }

    // Keep desktop tab bar order when Orca exposes `tabs`, else stable UI chip order per workspace
    sortTargetsStable(wsKey, targets, ctx.tabs)
    disambiguateSplitTerminalTitles(targets)

    const prevAppliedSeq = latestAppliedFetchSeqByWs.get(wsKey) || 0
    const isLatestForWs = startEpoch === workspaceEpoch && fetchSeq > prevAppliedSeq
    if (isLatestForWs && !agentListFailed && !localTermListFailed) {
      detectAndSelectNewlyOpenedTarget(wsKey, targets, ctx)
    }

    if (targets.length === 0) {
      orca.log(
        `targets empty: ws=${ctx.displayName || ''} id=${ctx.workspaceId || ''} host=${meta.hostId} proj=${meta.projectName || ''}`
      )
    }

    const selection = computeTargetSelection(wsKey, targets, ctx)
    const rawLocalTerminalSig = terminalIdsSignature(ctx.terminals)
    const bundle = {
      workspace: {
        id: wsKey,
        displayName: ctx.displayName,
        branch: ctx.branch,
        projectName: meta.projectName,
        hostId: meta.hostId
      },
      targets,
      ...selection,
      agentListFailed,
      rawLocalTerminalSig
    }
    if (isLatestForWs && !agentListFailed && !localTermListFailed) {
      latestAppliedFetchSeqByWs.set(wsKey, fetchSeq)
      cachedTargetBundleByWorkspace.set(wsKey, {
        bundle,
        fetchedAt: Date.now(),
        localTerminalSig: rawLocalTerminalSig,
        tabsSig: tabsSignature(ctx.tabs)
      })
      void syncStatusBar()
    }
    return bundle
  }

  async function resolveTargetsFast(preferredTargetKey) {
    const startEpoch = workspaceEpoch
    let ctx = null
    try {
      ctx = await orca.host.call('workspace.readContext')
    } catch {
      ctx = null
    }
    if (!ctx) {
      return { targetBundle: await listTargets({ expectedEpoch: startEpoch }), usedCache: false }
    }
    const wsKey = ctx.workspaceId || ctx.displayName || 'default'
    const cached = cachedTargetBundleByWorkspace.get(wsKey)
    const sig = terminalIdsSignature(ctx.terminals)
    const curTabsSig = tabsSignature(ctx.tabs)
    const tabsChanged = Boolean(cached && cached.tabsSig !== curTabsSig)
    const activeAgentMissingFromCache = Boolean(
      cached &&
        ctx.activeAgent &&
        !resolveFocusedTargetKey(ctx.activeAgent, cached.bundle.targets)
    )
    const cacheAgeMs = cached ? Date.now() - cached.fetchedAt : Infinity
    const hasPendingAgentStatus = agentStatusDebounceTimer !== null
    const buildCachedFallback = () => {
      const nextTargets = [...cached.bundle.targets]
      sortTargetsStable(wsKey, nextTargets, ctx.tabs)
      const selection = computeTargetSelection(wsKey, nextTargets, ctx)
      return {
        targetBundle: {
          ...cached.bundle,
          targets: nextTargets,
          workspace: {
            ...cached.bundle.workspace,
            displayName: ctx.displayName ?? cached.bundle.workspace.displayName,
            branch: ctx.branch ?? cached.bundle.workspace.branch
          },
          ...selection
        },
        usedCache: true
      }
    }
    if (
      cached &&
      !tabsChanged &&
      !activeAgentMissingFromCache &&
      !hasPendingAgentStatus &&
      cached.localTerminalSig === sig &&
      cached.bundle.targets.length > 0 &&
      cacheAgeMs < 30000
    ) {
      return buildCachedFallback()
    }
    const freshBundle = await listTargets({
      forceFresh: hasPendingAgentStatus,
      ctxOverride: ctx,
      expectedEpoch: startEpoch
    })
    // Never downgrade a chat-bearing workspace to terminal-only targets when `orca agent list` fails transiently.
    if (
      freshBundle?.agentListFailed &&
      cached &&
      !tabsChanged &&
      cached.localTerminalSig === sig &&
      cached.bundle.targets.some((t) => t.kind === 'chat')
    ) {
      return buildCachedFallback()
    }
    return {
      targetBundle: freshBundle,
      usedCache: false
    }
  }

  async function renderSnippetText(rawText, workspaceMeta) {
    const needsClipboard = /\{\{\s*clipboard\s*\}\}/i.test(rawText)
    const clipboard = needsClipboard ? await readClipboardText() : ''
    return renderTemplate(rawText, {
      branch: workspaceMeta?.branch || '',
      workspace: workspaceMeta?.displayName || '',
      clipboard
    })
  }

  function recordUsageInBackground(snippetId) {
    void enqueueStateWrite(async () => {
      const idx = state.snippets.findIndex((s) => s.id === snippetId)
      if (idx === -1) return
      const nextSnippets = state.snippets.map((s, i) =>
        i === idx ? { ...s, useCount: (s.useCount || 0) + 1, lastUsedAt: Date.now() } : s
      )
      state = { ...state, snippets: nextSnippets }
      await orca.host.call('storage.set', { key: STORAGE_KEY, value: state })
      try {
        orca.panels.post('state.changed', {
          state,
          settings,
          syncStatus: getSyncStatusSnapshot(),
          usageOnly: true
        })
      } catch {
        // Panel closed
      }
    }).catch((err) => {
      orca.log(`recordUsage failed: ${err?.message || err}`)
    })
  }

  function isStaleTargetCliError(sendRes) {
    if (!sendRes || sendRes.ok !== false) return false
    if (sendRes.error?.data?.effectsApplied === true) return false
    const code = typeof sendRes.error?.code === 'string' ? sendRes.error.code.toLowerCase() : ''
    return (
      !code ||
      code.includes('unknown') ||
      code.includes('stale') ||
      code.includes('not_found') ||
      code.includes('closed')
    )
  }

  function isAgentPromptBlockedError(sendRes, err) {
    const code = String(
      sendRes?.error?.code || sendRes?.result?.send?.refusedReason || sendRes?.result?.send?.reason || err?.code || ''
    ).toLowerCase()
    const msg = String(
      sendRes?.error?.message || sendRes?.result?.send?.message || err?.message || ''
    ).toLowerCase()
    return (
      code === 'permission' ||
      code === 'approval-unseen' ||
      code.includes('agent_prompt_blocked') ||
      msg.includes('agent_prompt_blocked') ||
      msg.includes('terminal_guard_permission') ||
      msg.includes('terminal_guard_approval_unseen')
    )
  }

  function matchChatClearRefusal(rendered, sendRes, err) {
    const m = typeof rendered === 'string' ? rendered.trim().match(/^\/(clear|new)$/i) : null
    if (!m) return null
    const cmd = m[0].toLowerCase()
    const msg = String(
      sendRes?.error?.message || sendRes?.result?.message || err?.message || ''
    ).toLowerCase()
    if (msg.includes(`can't run ${cmd}`) || msg.includes('clear the conversation')) {
      return cmd
    }
    return null
  }

  async function deliverToTarget(target, rendered, snippet, mode, options) {
    if (target.sendVia === 'copy-only') {
      const copied = await writeClipboardText(rendered)
      if (!copied) {
        return {
          ok: false,
          action: 'copy-failed',
          targetTitle: target.title,
          message: tr('copyFailed')
        }
      }
      recordUsageInBackground(snippet.id)
      const pasteKey = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
      return {
        ok: true,
        action: 'copied-for-chat',
        targetTitle: target.title,
        message: tr('copiedRemoteTerm', { key: pasteKey })
      }
    }

    // Prevent unintended immediate execution when inserting multiline text into a plain shell (raw LF executes line 1).
    if (
      target.kind === 'terminal' &&
      (target.sendVia === 'terminal-host' || target.sendVia === 'terminal-cli') &&
      mode === 'insert' &&
      (!target.agent || target.agent === 'terminal') &&
      /[\r\n]/.test(rendered)
    ) {
      const copied = await writeClipboardText(rendered)
      if (!copied) {
        return {
          ok: false,
          action: 'copy-failed',
          targetTitle: target.title,
          message: tr('copyFailed')
        }
      }
      recordUsageInBackground(snippet.id)
      const pasteKey = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
      return {
        ok: true,
        action: 'copied-for-shell-multiline',
        targetTitle: target.title,
        message: tr('copiedShellMultiline', { key: pasteKey })
      }
    }

    // Route TUI agent sends (`enter: true`) through `orca terminal send` so Orca's settled agentPrompt pipeline
    // handles bracketed paste, render-quiet wait, permission-prompt guard, and Windows agy prompt staging.
    // Guard OS argv limits (Windows ~32K chars, Linux ~128KiB per arg) by falling back to host IPC for huge payloads.
    const withinCliArgLimit =
      process.platform === 'win32'
        ? rendered.length <= 16000
        : Buffer.byteLength(rendered, 'utf8') <= 120000
    const useTerminalCli =
      target.kind === 'terminal' &&
      (target.sendVia === 'terminal-cli' ||
        (target.sendVia === 'terminal-host' &&
          mode === 'send' &&
          withinCliArgLimit &&
          Boolean(target.agent && target.agent !== 'terminal')))

    if (useTerminalCli) {
      const enter = mode === 'send'
      const args = ['terminal', 'send', '--terminal', target.id, `--text=${rendered}`]
      if (enter) args.push('--enter')
      if (target.sendVia === 'terminal-cli' && target.envId) {
        args.push('--environment', target.envId)
      }
      const termTimeoutMs =
        typeof options.timeoutMs === 'number' && options.timeoutMs > 0
          ? Math.min(15000, Math.floor(options.timeoutMs))
          : 15000
      let sendRes
      try {
        sendRes = await runOrcaJson(args, termTimeoutMs)
      } catch (err) {
        const blocked = isAgentPromptBlockedError(null, err)
        const errMsg = blocked ? tr('agentPromptBlocked') : err?.message || tr('termSendFailed')
        orca.log(`terminal cli send error: ${err?.message || err}`)
        return {
          ok: false,
          staleRetryable: false,
          action: blocked ? 'send-blocked' : 'send-failed',
          targetTitle: target.title,
          message: blocked ? errMsg : tr('sendFailed', { msg: errMsg })
        }
      }
      const remoteSendAccepted = sendRes?.result?.send?.accepted
      if (!sendRes?.ok || remoteSendAccepted === false) {
        const blocked = isAgentPromptBlockedError(sendRes, null)
        const errMsg = blocked
          ? tr('agentPromptBlocked')
          : sendRes?.result?.send?.message ||
            sendRes?.result?.send?.refusedReason ||
            sendRes?.result?.send?.reason ||
            sendRes?.error?.message ||
            tr('termSendFailed')
        orca.log(`terminal cli send rejected: ${errMsg}`)
        return {
          ok: false,
          staleRetryable:
            blocked || remoteSendAccepted === false ? false : isStaleTargetCliError(sendRes),
          action: blocked ? 'send-blocked' : 'send-failed',
          targetTitle: target.title,
          message: blocked ? errMsg : tr('sendFailed', { msg: errMsg })
        }
      }
      recordUsageInBackground(snippet.id)
      return {
        ok: true,
        action: enter ? 'sent-terminal' : 'inserted-terminal',
        targetTitle: target.title,
        message: enter
          ? tr('sentTerminal', { title: target.title })
          : tr('insertedTerminal', { title: target.title })
      }
    }

    if (target.kind === 'terminal' && target.sendVia === 'terminal-host') {
      const enter = mode === 'send'
      let hostRes
      try {
        hostRes = await orca.host.call('terminal.sendText', {
          terminalId: target.id,
          text: rendered,
          enter
        })
      } catch (err) {
        const errMsg = err?.message || tr('termSendFailed')
        orca.log(`local terminal send error: ${errMsg}`)
        return { ok: false, staleRetryable: true, action: 'send-failed', targetTitle: target.title, message: tr('sendFailed', { msg: errMsg }) }
      }
      if (hostRes && (hostRes.accepted === false || hostRes.ok === false)) {
        const errMsg = hostRes.message || hostRes.reason || tr('termSendFailed')
        orca.log(`local terminal send rejected: ${errMsg}`)
        return {
          ok: false,
          staleRetryable: false,
          action: 'send-failed',
          targetTitle: target.title,
          message: tr('sendFailed', { msg: errMsg })
        }
      }
      recordUsageInBackground(snippet.id)
      if (!enter) {
        // Return focus from the sidebar panel so the user can keep typing right after inserting.
        void orca.host.call('terminal.focus', { terminalId: target.id }).catch(() => {})
      }
      return {
        ok: true,
        action: enter ? 'sent-terminal' : 'inserted-terminal',
        targetTitle: target.title,
        message: enter
          ? tr('sentTerminal', { title: target.title })
          : tr('insertedTerminal', { title: target.title })
      }
    }

    // Native Chat via `orca agent send`
    if (mode === 'insert') {
      const copied = await writeClipboardText(rendered)
      if (!copied) {
        return {
          ok: false,
          action: 'copy-failed',
          targetTitle: target.title,
          message: tr('copyFailed')
        }
      }
      recordUsageInBackground(snippet.id)
      const pasteKey = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
      return {
        ok: true,
        action: 'copied-for-chat',
        targetTitle: target.title,
        message: tr('copiedForChat', { key: pasteKey })
      }
    }

    const args = ['agent', 'send', '--id', `orca_session_id:${target.id}`, `--text=${rendered}`]
    const steer =
      typeof options.steerRunningChat === 'boolean'
        ? options.steerRunningChat
        : settings.steerRunningChat
    const isBareCompact = /^\/compact\s*$/i.test(rendered)
    const isAwaitingUser =
      target.state === 'blocked' || target.state === 'waiting' || target.state === 'permission'
    // Orca handles `--now` safely on both idle and working chats; omit for bare `/compact` (#61703) or pending prompts.
    if (steer && !isBareCompact && !isAwaitingUser) {
      args.push('--now')
    }
    if (target.envId) {
      args.push('--environment', target.envId)
    }

    const sendTimeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? Math.min(AGENT_SEND_TIMEOUT_MS, Math.floor(options.timeoutMs))
        : AGENT_SEND_TIMEOUT_MS
    let sendRes
    try {
      sendRes = await runOrcaJson(args, sendTimeoutMs)
    } catch (err) {
      const clearCmd = matchChatClearRefusal(rendered, null, err)
      const errMsg = clearCmd
        ? tr('chatClearUnsupported', { cmd: clearCmd })
        : err?.message || tr('chatSendFailed')
      orca.log(`agent send error: ${err?.message || err}`)
      return {
        ok: false,
        staleRetryable: false,
        action: clearCmd ? 'send-refused' : 'send-failed',
        targetTitle: target.title,
        message: clearCmd ? errMsg : tr('sendFailed', { msg: errMsg })
      }
    }
    if (!sendRes?.ok) {
      const clearCmd = matchChatClearRefusal(rendered, sendRes, null)
      const errMsg = clearCmd
        ? tr('chatClearUnsupported', { cmd: clearCmd })
        : sendRes?.error?.message || tr('chatSendFailed')
      orca.log(`agent send error: ${sendRes?.error?.message || errMsg}`)
      return {
        ok: false,
        staleRetryable: clearCmd ? false : isStaleTargetCliError(sendRes),
        action: clearCmd ? 'send-refused' : 'send-failed',
        targetTitle: target.title,
        message: clearCmd ? errMsg : tr('sendFailed', { msg: errMsg })
      }
    }
    if (sendRes?.result?.status === 'refused') {
      const clearCmd = matchChatClearRefusal(rendered, sendRes, null)
      const reason = clearCmd
        ? tr('chatClearUnsupported', { cmd: clearCmd })
        : sendRes.result.message || sendRes.result.code || tr('sessionRefused')
      orca.log(`agent send refused: ${reason}`)
      return {
        ok: false,
        action: 'send-refused',
        targetTitle: target.title,
        message: clearCmd ? reason : tr('refusedMsg', { msg: reason })
      }
    }

    recordUsageInBackground(snippet.id)
    const receiptDelivery = sendRes?.result?.receipt?.delivery ?? sendRes?.result?.receipt?.state
    const queued = receiptDelivery === 'admitted_queued' && !args.includes('--now')
    return {
      ok: true,
      action: queued ? 'queued-chat' : 'sent-chat',
      targetTitle: target.title,
      message: queued
        ? tr('queuedChat', { title: target.title })
        : tr('sentChat', { title: target.title })
    }
  }

  function isRecentlySent(snippetId, targetKey, now = Date.now()) {
    const key = `${snippetId}\0${targetKey}`
    const sentAt = recentSends.get(key)
    if (!sentAt) return false
    if (now - sentAt < DUPLICATE_SEND_COOLDOWN_MS) return true
    recentSends.delete(key)
    return false
  }

  function recordRecentSend(snippetId, targetKey) {
    const now = Date.now()
    recentSends.set(`${snippetId}\0${targetKey}`, now)
    if (recentSends.size > 32) {
      for (const [key, at] of recentSends.entries()) {
        if (now - at >= DUPLICATE_SEND_COOLDOWN_MS) recentSends.delete(key)
      }
    }
  }

  async function executeSnippet(snippet, options = {}) {
    let mode = options.modeOverride || snippet.mode || 'send'
    if (!options.modeOverride && settings.composeOnlyMode && mode === 'send') {
      mode = 'insert'
    }

    if (mode === 'copy') {
      let wsMeta = activeContext
      if (/\{\{\s*(branch|workspace)\s*\}\}/i.test(snippet.text)) {
        try {
          wsMeta = await orca.host.call('workspace.readContext')
        } catch {
          // Keep last known context
        }
      }
      const rendered = await renderSnippetText(snippet.text, wsMeta)
      const copied = await writeClipboardText(rendered)
      if (!copied) {
        return {
          ok: false,
          action: 'copy-failed',
          message: tr('copyFailed')
        }
      }
      recordUsageInBackground(snippet.id)
      return {
        ok: true,
        action: 'copied',
        message: tr('copiedLabel', { label: snippet.label })
      }
    }

    if (inFlightSends.has(snippet.id)) {
      return {
        ok: true,
        action: 'already-sending',
        duplicateSkipped: true,
        message: tr('alreadySending', { label: snippet.label })
      }
    }

    const invokedAt = Date.now()
    inFlightSends.set(snippet.id, { startedAt: invokedAt, label: snippet.label })
    void syncStatusBar()
    try {
      orca.panels.post('action.sending', {
        snippetId: snippet.id,
        label: snippet.label,
        sending: true
      })
    } catch {
      // Panel closed
    }

    let finalOk = false
    const startEpoch = workspaceEpoch
    const sendDeadlineAt = Date.now() + AGENT_SEND_TIMEOUT_MS
    const remainingSendTimeoutMs = () => sendDeadlineAt - Date.now()
    try {
      const { targetBundle, usedCache } = await resolveTargetsFast(options.targetKey)
      const rendered = await renderSnippetText(snippet.text, targetBundle.workspace)

      const pickTarget = (bundle) => {
        const chosenKey =
          bundle.targets.length > 1
            ? bundle.effectiveTargetKey
            : options.targetKey && options.targetKey !== 'auto'
              ? options.targetKey
              : bundle.effectiveTargetKey
        if (!chosenKey && bundle.targets.length > 1) {
          return { needsPick: true, target: null }
        }
        const target = chosenKey
          ? bundle.targets.find((t) => t.key === chosenKey) || null
          : bundle.targets[0] || null
        return { needsPick: false, target }
      }

      let picked = pickTarget(targetBundle)
      if (picked.needsPick) {
        postTargetsToPanel(targetBundle, { force: true })
        return {
          ok: false,
          action: 'needs-target-selection',
          message: tr('multiTabNeedsPick', { count: targetBundle.targets.length })
        }
      }

      if (!picked.target) {
        const copied = await writeClipboardText(rendered)
        return {
          ok: false,
          action: copied ? 'copied-fallback' : 'copy-failed',
          message: copied ? tr('noOpenTargetCopied') : tr('copyFailed')
        }
      }

      if (mode === 'send' && isRecentlySent(snippet.id, picked.target.key, invokedAt)) {
        return {
          ok: true,
          action: 'recently-sent',
          duplicateSkipped: true,
          targetTitle: picked.target.title,
          message: tr('recentlySent', { label: snippet.label })
        }
      }

      // If `orca agent list` failed, never auto-route a prompt into an unselected terminal.
      if (
        !usedCache &&
        targetBundle.agentListFailed &&
        picked.target.kind === 'terminal' &&
        targetBundle.selectedTargetKey === 'auto' &&
        targetBundle.focusedTargetKey !== picked.target.key
      ) {
        return {
          ok: false,
          action: 'send-failed',
          targetTitle: picked.target.title,
          message: tr('sendFailed', { msg: tr('chatSendFailed') })
        }
      }

      const initialBudgetMs = remainingSendTimeoutMs()
      if (initialBudgetMs < 1500) {
        return {
          ok: false,
          action: 'send-failed',
          targetTitle: picked.target.title,
          message: tr('sendFailed', { msg: tr('chatSendFailed') })
        }
      }

      const res = await deliverToTarget(picked.target, rendered, snippet, mode, {
        ...options,
        timeoutMs: initialBudgetMs
      })
      if (!res.ok && res.staleRetryable && usedCache) {
        if (targetBundle.workspace?.id) {
          cachedTargetBundleByWorkspace.delete(targetBundle.workspace.id)
        }
        if (startEpoch !== workspaceEpoch || remainingSendTimeoutMs() < 2000) {
          finalOk = false
          return res
        }
        const freshBundle = await listTargets({
          forceFresh: true,
          bypassInFlight: true,
          expectedEpoch: startEpoch
        })
        const switchedWorkspace = Boolean(
          startEpoch !== workspaceEpoch ||
            (targetBundle.workspace?.id &&
              freshBundle.workspace?.id &&
              freshBundle.workspace.id !== targetBundle.workspace.id)
        )
        if (switchedWorkspace) {
          finalOk = false
          return res
        }
        postTargetsToPanel(freshBundle, { force: true })
        // Only auto-retry when the exact same logical session reattached under a new handle.
        // Never redirect a failed send to a different terminal/chat tab.
        const reattachedTarget =
          picked.target.orcaSessionId
            ? freshBundle.targets.find(
                (t) =>
                  t.kind === picked.target.kind &&
                  t.orcaSessionId === picked.target.orcaSessionId &&
                  t.key !== picked.target.key
              ) || null
            : null
        const retryBudgetMs = remainingSendTimeoutMs()
        if (reattachedTarget && retryBudgetMs >= 1500) {
          const retryRes = await deliverToTarget(reattachedTarget, rendered, snippet, mode, {
            ...options,
            timeoutMs: retryBudgetMs
          })
          finalOk = Boolean(retryRes?.ok)
          if (finalOk && SENT_ACTIONS_WITH_COOLDOWN.has(retryRes.action)) {
            recordRecentSend(snippet.id, picked.target.key)
            recordRecentSend(snippet.id, reattachedTarget.key)
          }
          return retryRes
        }
        if (!freshBundle.effectiveTargetKey && freshBundle.targets.length > 1) {
          return {
            ok: false,
            action: 'needs-target-selection',
            message: tr('multiTabNeedsPick', { count: freshBundle.targets.length })
          }
        }
      }
      finalOk = Boolean(res?.ok)
      if (finalOk && SENT_ACTIONS_WITH_COOLDOWN.has(res.action)) {
        recordRecentSend(snippet.id, picked.target.key)
      }
      return res
    } finally {
      inFlightSends.delete(snippet.id)
      void syncStatusBar()
      try {
        orca.panels.post('action.sending', {
          snippetId: snippet.id,
          label: snippet.label,
          sending: false,
          ok: finalOk
        })
      } catch {
        // Panel closed
      }
    }
  }

  async function runPinnedSlot(slotIndex, { modeOverride = undefined } = {}) {
    const pinned = getPinnedSlots()
    const snippet = pinned[slotIndex]
    if (!snippet) {
      orca.log(`run-slot-${slotIndex + 1} ignored: empty slot`)
      return tr('slotEmpty', { num: slotIndex + 1 })
    }

    const effectiveMode = modeOverride || (settings.composeOnlyMode && (snippet.mode || 'send') === 'send' ? 'insert' : snippet.mode || 'send')

    if (effectiveMode !== 'copy' && inFlightSends.has(snippet.id)) {
      orca.log(`run-slot-${slotIndex + 1} skipped: already sending "${snippet.label}"`)
      const feedback = {
        ok: true,
        action: 'already-sending',
        duplicateSkipped: true,
        message: tr('alreadySending', { label: snippet.label })
      }
      try {
        orca.panels.post('action.feedback', feedback)
      } catch {
        // Panel closed
      }
      if (!panelVisible && settings.showStatusBarPins === false) {
        await orca.host.call('notifications.show', { title: 'Quick Prompts', body: feedback.message }).catch(() => {})
      }
      return ''
    }

    // Two-click confirmation guard for status bar / shortcut when confirm === true and actually sending
    if (snippet.confirm && effectiveMode === 'send') {
      const existing = pendingStatusBarConfirm.get(slotIndex)
      if (!existing || existing.snippetId !== snippet.id) {
        if (existing?.timer) clearTimeout(existing.timer)
        const timer = setTimeout(() => {
          pendingStatusBarConfirm.delete(slotIndex)
          void syncStatusBar()
        }, 3500)
        pendingStatusBarConfirm.set(slotIndex, { snippetId: snippet.id, timer })
        await syncStatusBar()
        return tr('slotConfirmGuard', { label: snippet.label })
      }
      clearTimeout(existing.timer)
      pendingStatusBarConfirm.delete(slotIndex)
      await syncStatusBar()
    }

    const startedAt = Date.now()
    orca.log(`run-slot-${slotIndex + 1} start: label="${snippet.label}" mode=${effectiveMode}`)
    try {
      const res = await executeSnippet(snippet, { modeOverride })
      orca.log(
        `run-slot-${slotIndex + 1} done (${Date.now() - startedAt}ms): ok=${res.ok} action=${res.action} target=${res.targetTitle || '-'}`
      )
      const shouldNotifyHiddenCopy =
        res.ok &&
        !panelVisible &&
        (res.action === 'copied-for-chat' ||
          res.action === 'copied-for-shell-multiline' ||
          res.action === 'copied')
      const shouldNotifyHiddenAlreadySending =
        (res.action === 'already-sending' || res.action === 'recently-sent') &&
        !panelVisible &&
        settings.showStatusBarPins === false
      if (!res.ok || shouldNotifyHiddenCopy || shouldNotifyHiddenAlreadySending) {
        await orca.host.call('notifications.show', { title: 'Quick Prompts', body: res.message }).catch(() => {})
      }
      try {
        orca.panels.post('action.feedback', res)
      } catch {
        // Panel closed
      }
      return res.ok ? '' : res.message
    } catch (err) {
      const msg = tr('failedPrefix', { msg: err?.message || err })
      orca.log(`run-slot-${slotIndex + 1} error (${Date.now() - startedAt}ms): ${msg}`)
      await orca.host.call('notifications.show', { title: 'Quick Prompts', body: msg }).catch(() => {})
      return msg
    }
  }

  // Load persisted target selection/order before registering panel handlers & events
  // so an early targets.list or workspace.changed cannot overwrite saved order with empty maps.
  await ensureTargetsStateReady()

  // Register commands: toggle-panel + slot 1..8
  async function togglePanelCommand() {
    try {
      if (panelVisible) {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        panelVisible = false
        return ''
      }
      const pluginKey = await resolveOwnPluginKey()
      await runOrca(['plugin', 'open', pluginKey, '--panel', 'main'], 6000)
      panelVisible = true
      return ''
    } catch (err) {
      orca.log(`toggle-panel failed: ${err?.message || err}`)
      // Fallback: toggle right sidebar
      try {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
      } catch {
        // Ignore
      }
      return tr('toggleError', { msg: err?.message || err })
    }
  }

  orca.commands.register('toggle-panel', togglePanelCommand)

  for (let i = 0; i < MAX_PINNED_SLOTS; i++) {
    const idx = i
    orca.commands.register(`run-slot-${idx + 1}`, async () => runPinnedSlot(idx))
    orca.commands.register(`insert-slot-${idx + 1}`, async () => runPinnedSlot(idx, { modeOverride: 'insert' }))
  }

  async function selectTargetByCommand({ delta = 0, directIndex = null } = {}) {
    await ensureTargetsStateReady()
    const bundle = await listTargets()
    const list = Array.isArray(bundle?.targets) ? bundle.targets : []
    if (list.length === 0) {
      const msg = tr('targetSwitchNoTargets')
      const feedback = { ok: false, action: 'target-select-error', message: msg }
      try {
        orca.panels.post('action.feedback', feedback)
      } catch {
        // Panel closed
      }
      if (!panelVisible) {
        await orca.host.call('notifications.show', { title: 'Quick Prompts', body: msg }).catch(() => {})
      }
      return msg
    }

    let nextIdx = -1
    if (Number.isInteger(directIndex)) {
      if (directIndex < 0 || directIndex >= list.length) {
        const msg = tr('targetSlotOutOfRange', { num: directIndex + 1, count: list.length })
        const feedback = { ok: false, action: 'target-select-error', message: msg }
        try {
          orca.panels.post('action.feedback', feedback)
        } catch {
          // Panel closed
        }
        if (!panelVisible) {
          await orca.host.call('notifications.show', { title: 'Quick Prompts', body: msg }).catch(() => {})
        }
        return msg
      }
      nextIdx = directIndex
    } else {
      const activeKey =
        bundle.selectedTargetKey && bundle.selectedTargetKey !== 'auto'
          ? bundle.selectedTargetKey
          : bundle.effectiveTargetKey
      const curIdx = activeKey ? list.findIndex((t) => t.key === activeKey) : -1
      const step = delta < 0 ? -1 : 1
      if (curIdx === -1) {
        nextIdx = step > 0 ? 0 : list.length - 1
      } else if (list.length === 1) {
        nextIdx = 0
      } else {
        nextIdx = (curIdx + step + list.length) % list.length
      }
    }

    const chosen = list[nextIdx]
    const wsKey = bundle.workspace?.id || bundle.workspace?.name || activeContext?.workspaceId || lastActiveWsKey || 'default'
    workspaceEpoch += 1
    targetListSeq += 1
    lastAppliedTargetSeq = targetListSeq
    targetFetchSeq += 1
    latestAppliedFetchSeqByWs.set(wsKey, targetFetchSeq)
    lastActiveWsKey = wsKey
    selectedTargetByWorkspace.delete(wsKey)
    selectedTargetByWorkspace.set(wsKey, chosen.key)
    if (hasActiveAgentApi(activeContext)) {
      lastObservedActiveAgentSigByWorkspace.set(wsKey, activeAgentSignature(activeContext.activeAgent))
      manualOverrideByWorkspace.set(wsKey, chosen.key)
    }
    persistSelectedTargets()

    const selection = computeTargetSelection(wsKey, list, activeContext)
    const updated = { ...bundle, ...selection }
    cachedTargetBundleByWorkspace.set(wsKey, {
      bundle: updated,
      fetchedAt: Date.now(),
      localTerminalSig: terminalIdsSignature(activeContext?.terminals),
      tabsSig: tabsSignature(activeContext?.tabs)
    })
    lastPostedTargetsJson = targetsUiSignature(updated)
    void syncStatusBar()

    try {
      orca.panels.post('targets.changed', updated)
    } catch {
      // Panel closed
    }

    const agentName = chosen.agent || (chosen.kind === 'terminal' ? 'Terminal' : 'Chat')
    const rawLabel = chosen.title && chosen.title !== agentName ? `${agentName} · ${chosen.title}` : chosen.title || agentName
    const msg = tr('targetSwitchedToast', {
      num: nextIdx + 1,
      total: list.length,
      target: truncateLabel(rawLabel, 36)
    })
    const feedback = { ok: true, action: 'target-selected', message: msg, targetKey: chosen.key }
    try {
      orca.panels.post('action.feedback', feedback)
    } catch {
      // Panel closed
    }
    if (!panelVisible) {
      await orca.host.call('notifications.show', { title: 'Quick Prompts', body: msg }).catch(() => {})
    }
    return ''
  }

  orca.commands.register('target-prev', async () => selectTargetByCommand({ delta: -1 }))
  orca.commands.register('target-next', async () => selectTargetByCommand({ delta: 1 }))
  for (let i = 0; i < TARGET_DIRECT_SLOT_COUNT; i++) {
    const idx = i
    orca.commands.register(`select-target-${idx + 1}`, async () => selectTargetByCommand({ directIndex: idx }))
  }

  // Panel RPC handlers
  orca.panels.handle('state.get', async (input) => {
    if (input && typeof input.locale === 'string' && input.locale.trim()) {
      setUiLocale(input.locale.trim(), { confirmed: true })
    }
    refreshShortcuts(false)
    await loadState(true)
    return {
      state,
      settings,
      pluginVersion: PLUGIN_VERSION,
      shortcuts: effectiveShortcuts,
      syncStatus: getSyncStatusSnapshot()
    }
  })

  orca.panels.handle('locale.sync', async (input) => {
    if (input && typeof input.locale === 'string' && input.locale.trim()) {
      const changed = setUiLocale(input.locale.trim(), { confirmed: true })
      const reseeded = reseedUntouchedState(state, uiLocale)
      if (reseeded) {
        await persistState(reseeded)
      } else if (changed) {
        await syncStatusBar()
      }
    }
    return { locale: uiLocale }
  })

  orca.panels.handle('command.run', async (input) => {
    const cmd = input?.command
    if (cmd === 'toggle-panel') {
      await togglePanelCommand()
      return { ok: true }
    }
    if (cmd === 'run-slot' && Number.isInteger(input?.slotIndex) && input.slotIndex >= 0 && input.slotIndex < MAX_PINNED_SLOTS) {
      const msg = await runPinnedSlot(input.slotIndex)
      return { ok: true, message: msg || '' }
    }
    if (cmd === 'insert-slot' && Number.isInteger(input?.slotIndex) && input.slotIndex >= 0 && input.slotIndex < MAX_PINNED_SLOTS) {
      const msg = await runPinnedSlot(input.slotIndex, { modeOverride: 'insert' })
      return { ok: true, message: msg || '' }
    }
    if (cmd === 'target-prev') {
      const msg = await selectTargetByCommand({ delta: -1 })
      return { ok: !msg, message: msg || '' }
    }
    if (cmd === 'target-next') {
      const msg = await selectTargetByCommand({ delta: 1 })
      return { ok: !msg, message: msg || '' }
    }
    if (cmd === 'select-target' && Number.isInteger(input?.targetIndex) && input.targetIndex >= 0 && input.targetIndex < TARGET_DIRECT_SLOT_COUNT) {
      const msg = await selectTargetByCommand({ directIndex: input.targetIndex })
      return { ok: !msg, message: msg || '' }
    }
    return { ok: false }
  })

  orca.panels.handle('state.save', async (input) => {
    return persistState(input?.state)
  })

  orca.panels.handle('targets.list', async (input) => {
    if (input?.forceFresh) {
      failedRemoteEnvUntil.clear()
    }
    const bundle = await listTargets({ forceFresh: Boolean(input?.forceFresh) })
    lastPostedTargetsJson = targetsUiSignature(bundle)
    return bundle
  })

  orca.panels.handle('targets.select', async (input) => {
    await ensureTargetsStateReady()
    workspaceEpoch += 1
    targetListSeq += 1
    lastAppliedTargetSeq = targetListSeq
    let ctx = null
    try {
      ctx = await orca.host.call('workspace.readContext')
    } catch {
      ctx = null
    }
    const wsKey = ctx?.workspaceId || ctx?.displayName || activeContext?.workspaceId || input?.workspaceId || 'default'
    targetFetchSeq += 1
    latestAppliedFetchSeqByWs.set(wsKey, targetFetchSeq)
    lastActiveWsKey = wsKey
    const key = typeof input?.targetKey === 'string' ? input.targetKey : 'auto'
    const ctxForSelect = ctx || activeContext
    if (hasActiveAgentApi(ctxForSelect)) {
      lastObservedActiveAgentSigByWorkspace.set(wsKey, activeAgentSignature(ctxForSelect.activeAgent))
    }
    if (key === 'auto') {
      selectedTargetByWorkspace.delete(wsKey)
      manualOverrideByWorkspace.delete(wsKey)
    } else {
      selectedTargetByWorkspace.delete(wsKey)
      selectedTargetByWorkspace.set(wsKey, key)
      if (hasActiveAgentApi(ctxForSelect)) {
        manualOverrideByWorkspace.set(wsKey, key)
      }
    }
    persistSelectedTargets()
    const cached = cachedTargetBundleByWorkspace.get(wsKey)
    if (cached && cached.bundle.targets.length > 0) {
      const selection = computeTargetSelection(wsKey, cached.bundle.targets, ctxForSelect)
      const updated = { ...cached.bundle, ...selection }
      cached.bundle = updated
      lastPostedTargetsJson = targetsUiSignature(updated)
      void syncStatusBar()
      return updated
    }
    const fresh = await listTargets({ forceFresh: true })
    lastPostedTargetsJson = targetsUiSignature(fresh)
    void syncStatusBar()
    return fresh
  })

  orca.panels.handle('targets.reorder', async (input) => {
    await ensureTargetsStateReady()
    const orderedKeys = Array.isArray(input?.orderedKeys)
      ? input.orderedKeys.filter((k) => typeof k === 'string' && k)
      : []
    if (orderedKeys.length === 0) {
      return listTargets()
    }
    workspaceEpoch += 1
    targetListSeq += 1
    lastAppliedTargetSeq = targetListSeq
    let ctx = null
    try {
      ctx = await orca.host.call('workspace.readContext')
    } catch {
      ctx = null
    }
    const wsKey = ctx?.workspaceId || ctx?.displayName || activeContext?.workspaceId || input?.workspaceId || 'default'
    targetFetchSeq += 1
    latestAppliedFetchSeqByWs.set(wsKey, targetFetchSeq)
    const prevMap = seenTargetOrderByWorkspace.get(wsKey)
    const nextMap = new Map()
    for (const k of orderedKeys) {
      if (!nextMap.has(k)) nextMap.set(k, nextMap.size)
    }
    if (prevMap) {
      const rest = [...prevMap.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k)
      for (const k of rest) {
        if (!nextMap.has(k)) nextMap.set(k, nextMap.size)
      }
    }
    seenTargetOrderByWorkspace.delete(wsKey)
    seenTargetOrderByWorkspace.set(wsKey, nextMap)
    persistTargetOrders()

    const cached = cachedTargetBundleByWorkspace.get(wsKey)
    if (cached && cached.bundle.targets.length > 0) {
      const nextTargets = cached.bundle.targets.map((t) => ({ ...t }))
      sortTargetsStable(wsKey, nextTargets)
      disambiguateSplitTerminalTitles(nextTargets)
      const selection = computeTargetSelection(wsKey, nextTargets, ctx || activeContext)
      const updated = { ...cached.bundle, targets: nextTargets, ...selection }
      cached.bundle = updated
      lastPostedTargetsJson = targetsUiSignature(updated)
      return updated
    }
    const fresh = await listTargets({ forceFresh: true })
    lastPostedTargetsJson = targetsUiSignature(fresh)
    return fresh
  })

  orca.panels.handle('snippet.run', async (input) => {
    const snippet = state.snippets.find((s) => s.id === input?.snippetId)
    if (!snippet) {
      throw Object.assign(new Error(tr('snippetNotFound')), { code: 'invalid_params' })
    }
    return executeSnippet(snippet, {
      modeOverride: input?.modeOverride,
      targetKey: input?.targetKey,
      steerRunningChat: input?.steerRunningChat
    })
  })

  orca.panels.handle('panel.visibility', async (input) => {
    panelVisible = Boolean(input?.visible)
    if (panelVisible && settings.syncFilePath) {
      void pullExternalSyncFileIfNewer({ notifyPanel: true }).catch(() => {})
    }
    return { visible: panelVisible }
  })

  orca.panels.handle('settings.update', async (input) => {
    if (input && typeof input.key === 'string') {
      if (input.key === 'syncFilePath') {
        const rawPath = typeof input.value === 'string' ? input.value.trim() : ''
        const strategy = input.syncStrategy === 'pull' || input.syncStrategy === 'push' ? input.syncStrategy : null

        if (!rawPath) {
          return enqueueStateWrite(async () => {
            syncConfigGeneration += 1
            internalSyncSettingUpdateInFlight = true
            try {
              await orca.host.call('settings.set', { key: 'syncFilePath', value: '' })
              await loadSettings()
            } finally {
              internalSyncSettingUpdateInFlight = false
            }
            stopSyncWatcher()
            syncStatus.active = false
            syncStatus.filePath = null
            syncStatus.error = null
            await syncStatusBar()
            return {
              ok: true,
              settings,
              state,
              syncAction: 'disabled',
              syncStatus: getSyncStatusSnapshot()
            }
          })
        }

        return enqueueStateWrite(async () => {
          const prevSyncPath = settings.syncFilePath
          const inspected = inspectSyncFile(rawPath)
          if (inspected.status === 'invalid' || inspected.status === 'error') {
            return {
              ok: false,
              error: inspected.error || 'Sync file read error',
              filePath: inspected.filePath,
              settings,
              state,
              syncStatus: getSyncStatusSnapshot()
            }
          }

          const saveSyncSetting = async (nextVal) => {
            internalSyncSettingUpdateInFlight = true
            try {
              await orca.host.call('settings.set', { key: 'syncFilePath', value: nextVal })
              await loadSettings()
            } finally {
              internalSyncSettingUpdateInFlight = false
            }
          }

          if (inspected.status === 'ok') {
            const isIdentical = inspected.contentSig === syncContentSignature(state)
            const isUntouched = detectUntouchedSampleLocale(state) !== null
            if (!isIdentical && !isUntouched && !strategy) {
              return {
                ok: true,
                needsResolution: true,
                conflict: {
                  rawPath,
                  filePath: inspected.filePath,
                  fileCount: inspected.state.snippets.length,
                  fileUpdatedAt: inspected.state.updatedAt,
                  localCount: state.snippets.length,
                  localUpdatedAt: state.updatedAt
                },
                settings,
                state,
                syncStatus: getSyncStatusSnapshot()
              }
            }
            let syncAction = 'connected'
            syncConfigGeneration += 1
            if (isIdentical) {
              await saveSyncSetting(rawPath)
              syncStatus.filePath = inspected.filePath
              syncStatus.lastSyncedAt = Date.now()
              syncStatus.error = null
            } else if (isUntouched || strategy === 'pull') {
              await saveSyncSetting(rawPath)
              await persistStateLocked(mergeLocalUsage(inspected.state, state), {
                touchTimestamp: false,
                skipSyncFile: true
              })
              syncStatus.filePath = inspected.filePath
              syncStatus.lastSyncedAt = Date.now()
              syncStatus.error = null
              syncAction = 'pulled'
            } else {
              // Persist setting first so a settings.set failure never overwrites the target file;
              // re-check file before overwriting and roll back setting on conflict or write failure.
              await saveSyncSetting(rawPath)
              const latestBeforePush = inspectSyncFile(rawPath)
              if (latestBeforePush.status === 'ok' && latestBeforePush.contentSig !== inspected.contentSig) {
                await saveSyncSetting(prevSyncPath).catch(() => {})
                return {
                  ok: true,
                  needsResolution: true,
                  conflict: {
                    rawPath,
                    filePath: latestBeforePush.filePath,
                    fileCount: latestBeforePush.state.snippets.length,
                    fileUpdatedAt: latestBeforePush.state.updatedAt,
                    localCount: state.snippets.length,
                    localUpdatedAt: state.updatedAt
                  },
                  settings,
                  state,
                  syncStatus: getSyncStatusSnapshot()
                }
              }
              try {
                writeSyncFileTracked(rawPath, state)
              } catch (err) {
                const errMsg = err?.message || String(err)
                orca.log(`syncFile push failed: ${errMsg}`)
                await saveSyncSetting(prevSyncPath).catch(() => {})
                return {
                  ok: false,
                  error: errMsg,
                  filePath: inspected.filePath,
                  settings,
                  state,
                  syncStatus: getSyncStatusSnapshot()
                }
              }
              syncAction = 'pushed'
            }
            ensureSyncWatcher()
            await syncStatusBar()
            return {
              ok: true,
              settings,
              state,
              syncAction,
              filePath: inspected.filePath,
              syncStatus: getSyncStatusSnapshot()
            }
          }

          syncConfigGeneration += 1
          await saveSyncSetting(rawPath)
          let written
          try {
            written = writeSyncFileTracked(rawPath, state, { exclusive: true })
          } catch (err) {
            const resolved = resolveSyncPath(rawPath)
            await saveSyncSetting(prevSyncPath).catch(() => {})
            if (err?.code === 'EEXIST') {
              const raced = inspectSyncFile(rawPath)
              if (raced.status === 'ok') {
                return {
                  ok: true,
                  needsResolution: true,
                  conflict: {
                    rawPath,
                    filePath: raced.filePath,
                    fileCount: raced.state.snippets.length,
                    fileUpdatedAt: raced.state.updatedAt,
                    localCount: state.snippets.length,
                    localUpdatedAt: state.updatedAt
                  },
                  settings,
                  state,
                  syncStatus: getSyncStatusSnapshot()
                }
              }
            }
            const errMsg = err?.message || String(err)
            orca.log(`syncFile create failed: ${errMsg}`)
            return {
              ok: false,
              error: errMsg,
              filePath: resolved,
              settings,
              state,
              syncStatus: getSyncStatusSnapshot()
            }
          }
          ensureSyncWatcher()
          await syncStatusBar()
          return {
            ok: true,
            settings,
            state,
            syncAction: 'created',
            filePath: written.filePath,
            syncStatus: getSyncStatusSnapshot()
          }
        })
      }

      return enqueueStateWrite(async () => {
        internalSyncSettingUpdateInFlight = true
        try {
          await orca.host.call('settings.set', { key: input.key, value: input.value })
          await loadSettings()
        } finally {
          internalSyncSettingUpdateInFlight = false
        }
        await syncStatusBar()
        return { ok: true, settings, state, syncStatus: getSyncStatusSnapshot() }
      })
    }
    return { ok: true, settings, state, syncStatus: getSyncStatusSnapshot() }
  })

  orca.panels.handle('sync.now', async () => {
    return enqueueStateWrite(async () => {
      await loadSettings()
      if (!settings.syncFilePath) {
        return { ok: false, message: tr('syncPathNotConfigured'), syncStatus: getSyncStatusSnapshot() }
      }
      const inspected = inspectSyncFile(settings.syncFilePath)
      if (inspected.status === 'invalid' || inspected.status === 'error') {
        syncStatus.filePath = inspected.filePath
        syncStatus.error = inspected.error || 'Sync file read error'
        return {
          ok: false,
          message: tr('syncInvalidFile', { msg: syncStatus.error }),
          syncStatus: getSyncStatusSnapshot()
        }
      }
      if (inspected.status === 'ok') {
        syncStatus.filePath = inspected.filePath
        syncStatus.error = null
        if (inspected.contentSig === syncContentSignature(state)) {
          syncStatus.lastSyncedAt = Date.now()
          ensureSyncWatcher()
          return {
            ok: true,
            direction: 'unchanged',
            message: tr('syncAlreadyUpToDate'),
            syncStatus: getSyncStatusSnapshot()
          }
        }
        const isUntouched = detectUntouchedSampleLocale(state) !== null
        if (isUntouched || inspected.state.updatedAt > state.updatedAt) {
          await persistStateLocked(mergeLocalUsage(inspected.state, state), {
            touchTimestamp: false,
            skipSyncFile: true
          })
          syncStatus.lastSyncedAt = Date.now()
          ensureSyncWatcher()
          return {
            ok: true,
            direction: 'pulled',
            message: tr('syncLoadedFrom', { path: inspected.filePath }),
            state,
            syncStatus: getSyncStatusSnapshot()
          }
        }
      }
      let res
      try {
        res = writeSyncFileTracked(settings.syncFilePath, state)
      } catch (err) {
        const errMsg = err?.message || String(err)
        syncStatus.error = errMsg
        orca.log(`sync.now write failed: ${errMsg}`)
        return {
          ok: false,
          message: tr('syncWriteFailed', { msg: errMsg }),
          syncStatus: getSyncStatusSnapshot()
        }
      }
      ensureSyncWatcher()
      return {
        ok: true,
        direction: 'pushed',
        message: tr('syncSavedTo', { path: res.filePath }),
        syncStatus: getSyncStatusSnapshot()
      }
    })
  })

  orca.panels.handle('import.json', async (input) => {
    const parsed = typeof input?.raw === 'string' ? JSON.parse(input.raw) : input?.raw
    const validation = validateImportedStateObject(parsed)
    if (!validation.ok) {
      throw Object.assign(new Error(validation.error), { code: 'invalid_params' })
    }
    const normalized = normalizeState(parsed, uiLocale)
    return persistState(normalized, { touchTimestamp: true })
  })

  // Events
  function scheduleFreshTargetsRefresh(
    ctxOverride = null,
    { syncBar = false, epoch = workspaceEpoch, minStartedAt = 0 } = {}
  ) {
    const seq = ++targetListSeq
    void (async () => {
      try {
        const targetBundle = await listTargets({
          forceFresh: true,
          ctxOverride,
          expectedEpoch: epoch,
          minStartedAt
        })
        if (epoch !== workspaceEpoch || seq <= lastAppliedTargetSeq) return
        lastAppliedTargetSeq = seq
        postTargetsToPanel(targetBundle)
        if (syncBar) {
          void syncStatusBar()
        }
      } catch {
        // Panel closed or refresh failed
      }
    })()
  }

  orca.events.on('workspace.changed', (payload) => {
    const epoch = ++workspaceEpoch
    const ctx = payload?.context || null
    const nextWsKey = ctx?.workspaceId || ctx?.displayName || null
    if (nextWsKey) {
      lastActiveWsKey = nextWsKey
    }
    if (ctx) {
      const instant = buildInstantTargetBundleFromCache(ctx)
      if (instant) {
        postTargetsToPanel(instant)
      }
    }
    scheduleFreshTargetsRefresh(ctx, { syncBar: true, epoch, minStartedAt: Date.now() })
  })

  orca.events.on('agent.status.changed', (payload) => {
    const paneKey = typeof payload?.paneKey === 'string' && payload.paneKey ? payload.paneKey : null
    const isNewPane = Boolean(paneKey && !knownAgentPaneKeys.has(paneKey))
    if (paneKey) knownAgentPaneKeys.add(paneKey)

    const now = Date.now()
    if (isNewPane && now - lastLeadingAgentRefreshAt >= 150) {
      lastLeadingAgentRefreshAt = now
      scheduleFreshTargetsRefresh(null, { minStartedAt: now })
      return
    }

    if (agentStatusDebounceTimer) clearTimeout(agentStatusDebounceTimer)
    const eventTs = now
    agentStatusDebounceTimer = setTimeout(() => {
      agentStatusDebounceTimer = null
      scheduleFreshTargetsRefresh(null, { minStartedAt: eventTs })
    }, 150)
  })

  // Startup initialization
  stopKeybindingsWatch = watchUserKeybindings(() => refreshShortcuts(true))
  if (typeof orca.settings?.onDidChange === 'function') {
    stopSettingsWatch = orca.settings.onDidChange(() => {
      void handleExternalSettingsChange().catch((err) => {
        orca.log(`settings.onDidChange handler failed: ${err?.message || err}`)
      })
    })
  }
  const initMeta = await resolveActiveWorkspaceMeta()
  if (initMeta?.context) {
    lastActiveWsKey = initMeta.context.workspaceId || initMeta.context.displayName || null
  }
  refreshShortcuts(false)
  await loadState(true)
  void listTargets({ forceFresh: true }).catch(() => {})
  orca.log('Quick Prompts worker activated')
}
