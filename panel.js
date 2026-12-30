'use strict'

;(function () {
  const MAX_PINNED = 8
  const i18nApi = window.FT_I18N || {
    resolveLocale: () => 'en',
    createTranslator: () => Object.assign((k) => k, { locale: 'en', dict: {}, isCjk: false })
  }
  let currentLocale = i18nApi.resolveLocale(window.orca?.locale || navigator.language || 'en')
  let tr = i18nApi.createTranslator(currentLocale)
  const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '')

  let state = { version: 1, updatedAt: 0, ui: { viewMode: 'tile', smartTop: false, collapsedFolders: [] }, folders: [], snippets: [] }
  let settings = {
    syncFilePath: '',
    steerRunningChat: false,
    composeOnlyMode: false,
    autoSelectNewTab: true,
    autoSelectRecentMultiTab: false,
    showStatusBarPins: true,
    statusBarMaxLength: 14
  }
  let workspace = null
  let targets = []
  let selectedTargetKey = 'auto'
  let effectiveTargetKey = null
  let focusedTargetKey = null
  let hostSupportsActiveAgent = false
  let hostSupportsTabs = false
  let lastTargetsUpdatedAt = 0
  let lastTargetsRenderSig = ''
  let softRefreshInFlight = false
  let draggingTargetKey = null
  let targetChipJustDraggedUntil = 0
  let pendingTargetSelectPromise = Promise.resolve()
  let shortcuts = createDefaultShortcuts()

  function createDefaultShortcuts() {
    const modAltPrefix = isMac ? '⌥⌘' : 'Ctrl+Alt'
    const pinPrefix = isMac ? '⌃⇧' : 'Ctrl+Shift'
    const insertPrefix = isMac ? '⌥⇧⌘' : 'Ctrl+Alt+Shift'
    const sep = isMac ? '' : '+'
    return {
      platform: isMac ? 'darwin' : 'linux',
      toggle: { raw: ['Mod+Alt+Y'], display: `${modAltPrefix}${sep}Y` },
      slots: Array.from({ length: MAX_PINNED }, (_, i) => ({
        slot: i + 1,
        raw: [`Ctrl+Shift+${i + 1}`],
        display: `${pinPrefix}${sep}${i + 1}`
      })),
      insertSlots: Array.from({ length: MAX_PINNED }, (_, i) => ({
        slot: i + 1,
        raw: [`Mod+Alt+Shift+${i + 1}`],
        display: `${insertPrefix}${sep}${i + 1}`
      })),
      targetPrev: { raw: ['Mod+Alt+Comma'], display: `${modAltPrefix}${sep},` },
      targetNext: { raw: ['Mod+Alt+Period'], display: `${modAltPrefix}${sep}.` },
      targetSlots: Array.from({ length: 8 }, (_, i) => ({
        slot: i + 1,
        raw: [`Mod+Alt+${i + 1}`],
        display: `${modAltPrefix}${sep}${i + 1}`
      })),
      uniformPinPattern: {
        isUniform: true,
        prefixDisplay: pinPrefix,
        displayRangeEn: `${pinPrefix}${sep}1–8`,
        displayRangeKo: `${pinPrefix}${sep}1~8`,
        displayFirst: `${pinPrefix}${sep}1`,
        displayLast: `${pinPrefix}${sep}8`
      },
      uniformInsertPattern: {
        isUniform: true,
        prefixDisplay: insertPrefix,
        displayRangeEn: `${insertPrefix}${sep}1–8`,
        displayRangeKo: `${insertPrefix}${sep}1~8`,
        displayFirst: `${insertPrefix}${sep}1`,
        displayLast: `${insertPrefix}${sep}8`
      },
      uniformTargetPattern: {
        isUniform: true,
        prefixDisplay: modAltPrefix,
        displayRangeEn: `${modAltPrefix}${sep}1–8`,
        displayRangeKo: `${modAltPrefix}${sep}1~8`,
        displayFirst: `${modAltPrefix}${sep}1`,
        displayLast: `${modAltPrefix}${sep}8`
      },
      allSlotsUnbound: false,
      allInsertSlotsUnbound: false,
      allTargetSlotsUnbound: false
    }
  }

  // Inline confirm guards: id -> timer
  const confirmingMap = new Map()
  const snippetDeleteConfirmMap = new Map()
  const folderDeleteConfirmMap = new Map()
  const sendingSnippetIds = new Set()
  const sendingToastTimers = new Map()
  let activeSendingToastSnippetId = ''
  let toastTimer = null
  let pickAlertTimer = null
  let cardTooltipTimer = null
  let cardTooltipSkipUntil = 0
  let cardMenuState = {
    snippetId: null,
    cardEl: null,
    anchorEl: null,
    deleteArmed: false,
    deleteTimer: null
  }
  let draggingSnippetId = null
  let draggingFolderId = null
  let pinnedOnly = false
  let justDraggedUntil = 0
  let lastReportedVisible = null

  const els = {
    targetBar: document.getElementById('targetBar'),
    targetKindBadge: document.getElementById('targetKindBadge'),
    targetAgentIcon: document.getElementById('targetAgentIcon'),
    targetHeaderLabel: document.getElementById('targetHeaderLabel'),
    targetSingleLabel: document.getElementById('targetSingleLabel'),
    targetChips: document.getElementById('targetChips'),
    composeToggleBtn: document.getElementById('composeToggleBtn'),
    steerToggleBtn: document.getElementById('steerToggleBtn'),
    refreshTargetsBtn: document.getElementById('refreshTargetsBtn'),
    searchInput: document.getElementById('searchInput'),
    viewTileBtn: document.getElementById('viewTileBtn'),
    viewListBtn: document.getElementById('viewListBtn'),
    pinFilterBtn: document.getElementById('pinFilterBtn'),
    settingsBtn: document.getElementById('settingsBtn'),
    addSnippetBtn: document.getElementById('addSnippetBtn'),
    contentArea: document.getElementById('contentArea'),
    footerHint: document.getElementById('footerHint'),
    pinSummary: document.getElementById('pinSummary'),
    toast: document.getElementById('toast'),
    cardTooltip: document.getElementById('cardTooltip'),
    cardTooltipText: document.getElementById('cardTooltipText'),
    cardTooltipMeta: document.getElementById('cardTooltipMeta'),
    cardContextMenu: document.getElementById('cardContextMenu'),

    // Snippet modal
    snippetModal: document.getElementById('snippetModal'),
    snippetModalTitle: document.getElementById('snippetModalTitle'),
    closeSnippetModalBtn: document.getElementById('closeSnippetModalBtn'),
    snippetForm: document.getElementById('snippetForm'),
    fSnippetId: document.getElementById('fSnippetId'),
    fLabel: document.getElementById('fLabel'),
    fIcon: document.getElementById('fIcon'),
    emojiPresets: document.getElementById('emojiPresets'),
    customEmojiBar: document.getElementById('customEmojiBar'),
    customEmojiPreview: document.getElementById('customEmojiPreview'),
    customEmojiInput: document.getElementById('customEmojiInput'),
    addCustomEmojiBtn: document.getElementById('addCustomEmojiBtn'),
    fText: document.getElementById('fText'),
    fFolder: document.getElementById('fFolder'),
    folderChips: document.getElementById('folderChips'),
    inlineFolderBar: document.getElementById('inlineFolderBar'),
    inlineFolderInput: document.getElementById('inlineFolderInput'),
    addInlineFolderBtn: document.getElementById('addInlineFolderBtn'),
    fScope: document.getElementById('fScope'),
    scopeChips: document.getElementById('scopeChips'),
    fMode: document.getElementById('fMode'),
    modeChips: document.getElementById('modeChips'),
    fTone: document.getElementById('fTone'),
    toneSwatches: document.getElementById('toneSwatches'),
    customColorBar: document.getElementById('customColorBar'),
    customColorPicker: document.getElementById('customColorPicker'),
    customColorInput: document.getElementById('customColorInput'),
    addCustomColorBtn: document.getElementById('addCustomColorBtn'),
    customColorNote: document.getElementById('customColorNote'),
    pinSlotKeyBadge: document.getElementById('pinSlotKeyBadge'),
    fPinPos: document.getElementById('fPinPos'),
    pinSlotChips: document.getElementById('pinSlotChips'),
    pinSlotHint: document.getElementById('pinSlotHint'),
    fConfirm: document.getElementById('fConfirm'),
    deleteSnippetBtn: document.getElementById('deleteSnippetBtn'),
    cancelSnippetBtn: document.getElementById('cancelSnippetBtn'),
    saveSnippetBtn: document.getElementById('saveSnippetBtn'),

    // Settings modal
    settingsModal: document.getElementById('settingsModal'),
    closeSettingsModalBtn: document.getElementById('closeSettingsModalBtn'),
    settingsTabBtns: Array.from(document.querySelectorAll('[data-settings-tab]')),
    settingsTabPanels: Array.from(document.querySelectorAll('[data-settings-panel]')),
    autoSelectNewTabCheck: document.getElementById('autoSelectNewTabCheck'),
    autoMultiTabCheck: document.getElementById('autoMultiTabCheck'),
    activeTabRoadmapNote: document.getElementById('activeTabRoadmapNote'),
    showStatusBarPinsCheck: document.getElementById('showStatusBarPinsCheck'),
    smartTopCheck: document.getElementById('smartTopCheck'),
    hoverPreviewCheck: document.getElementById('hoverPreviewCheck'),
    folderManagerList: document.getElementById('folderManagerList'),
    newFolderName: document.getElementById('newFolderName'),
    addFolderBtn: document.getElementById('addFolderBtn'),
    syncPathInput: document.getElementById('syncPathInput'),
    saveSyncPathBtn: document.getElementById('saveSyncPathBtn'),
    syncStatusBadge: document.getElementById('syncStatusBadge'),
    syncConflictBox: document.getElementById('syncConflictBox'),
    syncConflictText: document.getElementById('syncConflictText'),
    syncConflictPullBtn: document.getElementById('syncConflictPullBtn'),
    syncConflictPushBtn: document.getElementById('syncConflictPushBtn'),
    syncConflictCancelBtn: document.getElementById('syncConflictCancelBtn'),
    syncNowBtn: document.getElementById('syncNowBtn'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    importJsonBtn: document.getElementById('importJsonBtn'),
    importFileInput: document.getElementById('importFileInput'),
    shortcutsHelpText: document.getElementById('shortcutsHelpText'),
    pluginVersionBadge: document.getElementById('pluginVersionBadge'),
    bugReportBtn: document.getElementById('bugReportBtn'),
    featureRequestBtn: document.getElementById('featureRequestBtn'),
    githubRepoBtn: document.getElementById('githubRepoBtn')
  }

  let syncStatus = { active: false, watching: false, filePath: null, lastSyncedAt: 0, error: null }
  let pendingSyncConflict = null

  function renderSyncUi() {
    if (els.syncStatusBadge) {
      els.syncStatusBadge.classList.remove('is-live', 'is-error')
      if (!settings.syncFilePath && !syncStatus?.active) {
        els.syncStatusBadge.textContent = ''
        els.syncStatusBadge.title = ''
      } else if (syncStatus?.error) {
        els.syncStatusBadge.textContent = tr('syncStatusError')
        els.syncStatusBadge.title = syncStatus.error
        els.syncStatusBadge.classList.add('is-error')
      } else if (syncStatus?.watching) {
        els.syncStatusBadge.textContent = `● ${tr('syncStatusWatching')}`
        els.syncStatusBadge.title = syncStatus.filePath || settings.syncFilePath || ''
        els.syncStatusBadge.classList.add('is-live')
      } else {
        els.syncStatusBadge.textContent = `● ${tr('syncStatusConnected')}`
        els.syncStatusBadge.title = syncStatus?.filePath || settings.syncFilePath || ''
        els.syncStatusBadge.classList.add('is-live')
      }
    }
    if (els.syncConflictBox) {
      if (pendingSyncConflict) {
        els.syncConflictText.textContent = tr('syncConflictPrompt', {
          fileCount: pendingSyncConflict.fileCount,
          localCount: pendingSyncConflict.localCount
        })
        els.syncConflictBox.classList.remove('hidden')
      } else {
        els.syncConflictBox.classList.add('hidden')
      }
    }
  }

  function applyStaticI18n() {
    document.documentElement.lang = currentLocale
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n')
      if (key) el.textContent = tr(key)
    })
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder')
      if (key) el.setAttribute('placeholder', tr(key))
    })
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title')
      if (key) el.setAttribute('title', tr(key))
    })

    const modSave = isMac ? '⌘↵' : 'Ctrl+Enter'
    els.saveSnippetBtn.textContent = tr('saveWithMod', { mod: modSave })
    renderRoadmapNote()
    renderShortcutHints()
    renderSyncUi()
  }

  function renderRoadmapNote() {
    if (!els.activeTabRoadmapNote) return
    if (hostSupportsActiveAgent && hostSupportsTabs) {
      els.activeTabRoadmapNote.classList.add('hidden')
      syncSettingsModalHeight()
      return
    }
    els.activeTabRoadmapNote.classList.remove('hidden')
    const activePrUrl = 'https://github.com/stablyai/orca/pull/64859'
    const tabsPrUrl = 'https://github.com/stablyai/orca/pull/64861'
    const issueUrl = 'https://github.com/stablyai/orca/issues/55425'
    const linkHtml =
      `<span class="roadmap-links">` +
      `<button type="button" class="inline-link-btn" data-external-url="${activePrUrl}">PR #64859</button>` +
      `<span class="roadmap-sep">·</span>` +
      `<button type="button" class="inline-link-btn" data-external-url="${tabsPrUrl}">PR #64861</button>` +
      `<span class="roadmap-sep">·</span>` +
      `<button type="button" class="inline-link-btn" data-external-url="${issueUrl}">Issue #55425</button>` +
      `</span>`
    els.activeTabRoadmapNote.innerHTML = tr('roadmapNoteHtml', { link: linkHtml })
    syncSettingsModalHeight()
  }

  function renderShortcutHints() {
    const sc = shortcuts || createDefaultShortcuts()
    const modSettings = isMac ? '⌘,' : 'Ctrl+,'
    const toggleDisplay = sc.toggle?.display || ''
    const uniform = sc.uniformPinPattern
    const uniformInsert = sc.uniformInsertPattern
    const slots = Array.isArray(sc.slots) ? sc.slots : []

    const footerParts = []
    if (toggleDisplay) {
      footerParts.push(tr('footerToggle', { key: toggleDisplay }))
    }
    if (uniform?.isUniform) {
      const range = tr.isCjk ? uniform.displayRangeKo : uniform.displayRangeEn
      footerParts.push(tr('footerPinsRange', { range }))
    } else if (sc.allSlotsUnbound) {
      footerParts.push(tr('footerPinsOff'))
    } else {
      footerParts.push(tr('footerPinsCustom'))
    }
    els.footerHint.textContent = footerParts.join(' · ')

    const tooltipLines = [
      tr('tooltipTogglePanel', { key: toggleDisplay || tr('unbound') })
    ]
    for (const s of slots) {
      tooltipLines.push(tr('tooltipPinSlot', { slot: s.slot, key: s.display || tr('unbound') }))
    }
    const targetPrevDisplay = sc.targetPrev?.display || ''
    const targetNextDisplay = sc.targetNext?.display || ''
    const uniformTarget = sc.uniformTargetPattern
    if (targetPrevDisplay || targetNextDisplay || uniformTarget?.isUniform) {
      const cycleLine = tr('tooltipTargetSwitch', {
        prev: targetPrevDisplay || tr('unbound'),
        next: targetNextDisplay || tr('unbound')
      })
      const targetRange = uniformTarget?.isUniform
        ? tr.isCjk
          ? uniformTarget.displayRangeKo
          : uniformTarget.displayRangeEn
        : ''
      tooltipLines.push(targetRange ? `${cycleLine} · ${targetRange}` : cycleLine)
    }
    if (uniformInsert?.isUniform) {
      const insertRange = tr.isCjk ? uniformInsert.displayRangeKo : uniformInsert.displayRangeEn
      tooltipLines.push(tr('tooltipComposeRange', { range: insertRange }))
    }
    els.footerHint.title = tooltipLines.join('\n')

    const toggleKeysHtml = toggleDisplay
      ? `<code>${escapeHtml(toggleDisplay)}</code>`
      : `<span>${escapeHtml(tr('unbound'))}</span>`

    const targetPrevHtml = targetPrevDisplay
      ? `<code>${escapeHtml(targetPrevDisplay)}</code>`
      : `<span>${escapeHtml(tr('unbound'))}</span>`
    const targetNextHtml = targetNextDisplay
      ? `<code>${escapeHtml(targetNextDisplay)}</code>`
      : `<span>${escapeHtml(tr('unbound'))}</span>`

    const rangeSep = tr.isCjk ? '~' : '–'
    let pinsRowHtml = ''
    if (uniform?.isUniform) {
      const keys = `<code>${escapeHtml(uniform.displayFirst)}</code><span>${rangeSep}</span><code>${escapeHtml(uniform.displayLast)}</code>`
      pinsRowHtml = `<div class="shortcut-row"><div class="shortcut-keys">${keys}</div><div class="shortcut-desc">${escapeHtml(tr('scDescPins'))}</div></div>`
    } else {
      const cells = slots
        .map((s) => {
          const badge = s.display
            ? `<code>${escapeHtml(s.display)}</code>`
            : `<span class="shortcut-slot-off">${escapeHtml(tr('off'))}</span>`
          return `<div class="shortcut-slot-item"><span class="shortcut-slot-num">${escapeHtml(tr('pinNumLabel', { slot: s.slot }))}</span>${badge}</div>`
        })
        .join('')
      pinsRowHtml = `<div class="shortcut-row shortcut-row-stack"><div class="shortcut-desc">${escapeHtml(tr('scDescPins'))}</div><div class="shortcut-grid shortcut-subgrid">${cells}</div></div>`
    }

    const boundTargetSlots = (Array.isArray(sc.targetSlots) ? sc.targetSlots : []).filter((s) => s.display)
    let targetDirectRowHtml = ''
    if (uniformTarget?.isUniform) {
      const keys = `<code>${escapeHtml(uniformTarget.displayFirst)}</code><span>${rangeSep}</span><code>${escapeHtml(uniformTarget.displayLast)}</code>`
      targetDirectRowHtml = `<div class="shortcut-row"><div class="shortcut-keys">${keys}</div><div class="shortcut-desc">${escapeHtml(tr('scDescTargetDirect'))}</div></div>`
    } else {
      const directTargetsHtml =
        boundTargetSlots.length > 0
          ? boundTargetSlots
              .map((s) => `${s.slot}:<code>${escapeHtml(s.display)}</code>`)
              .join(' ')
          : `<span>${escapeHtml(tr('unbound'))}</span>`
      targetDirectRowHtml = `<div class="shortcut-row shortcut-row-stack"><div class="shortcut-desc">${escapeHtml(tr('scDescTargetDirect'))}</div><div class="shortcut-keys">${directTargetsHtml}</div></div>`
    }

    const targetCycleRowHtml = `<div class="shortcut-row"><div class="shortcut-keys">${targetPrevHtml}<span>/</span>${targetNextHtml}</div><div class="shortcut-desc">${escapeHtml(tr('scDescTargetCycle'))}</div></div>`

    const shiftClickCode = `<code>${escapeHtml(tr('scKeyShiftClick'))}</code>`
    const insertKeysHtml = uniformInsert?.isUniform
      ? `<code>${escapeHtml(uniformInsert.displayFirst)}</code><span>${rangeSep}</span><code>${escapeHtml(uniformInsert.displayLast)}</code><span>/</span>${shiftClickCode}`
      : shiftClickCode
    const insertRowHtml = `<div class="shortcut-row"><div class="shortcut-keys">${insertKeysHtml}</div><div class="shortcut-desc">${escapeHtml(tr('scDescInsert'))}</div></div>`

    const toggleRowHtml = `<div class="shortcut-row"><div class="shortcut-keys">${toggleKeysHtml}</div><div class="shortcut-desc">${escapeHtml(tr('scDescToggle'))}</div></div>`

    const issueUrl = 'https://github.com/stablyai/orca/issues/55425'
    const activePrUrl = 'https://github.com/stablyai/orca/pull/64859'
    const tabsPrUrl = 'https://github.com/stablyai/orca/pull/64861'
    const autoTabLinkHtml =
      `<button type="button" class="inline-link-btn" data-external-url="${activePrUrl}">PR #64859</button>` +
      ` · <button type="button" class="inline-link-btn" data-external-url="${tabsPrUrl}">PR #64861</button>` +
      ` · <button type="button" class="inline-link-btn" data-external-url="${issueUrl}">Issue #55425</button>`
    const composerIssueUrl = 'https://github.com/stablyai/orca/issues/57378'
    const composerLinkHtml = `<button type="button" class="inline-link-btn" data-external-url="${composerIssueUrl}">Issue #57378</button>`
    const targetNoteHtml = hostSupportsActiveAgent
      ? ''
      : `<p>${tr('helpTargetAutoNote', { link: autoTabLinkHtml })}</p>`

    els.shortcutsHelpText.innerHTML =
      `<div class="shortcut-table">${toggleRowHtml}${pinsRowHtml}${targetDirectRowHtml}${targetCycleRowHtml}${insertRowHtml}</div>` +
      `<p class="help-text">${tr('helpCustomizeLine', { mod: escapeHtml(modSettings) })}</p>` +
      `<div class="info-note roadmap-banner roadmap-list">` +
      targetNoteHtml +
      `<p>${tr('helpInsertAutoNote', { link: composerLinkHtml })}</p>` +
      `</div>`
    syncSettingsModalHeight()
  }

  function getPinnedSlots() {
    const slots = Array(MAX_PINNED).fill(null)
    const projName = workspace?.projectName || null
    const visible = state.snippets.filter(
      (s) =>
        s &&
        s.pinned &&
        (s.scope === 'global' || (projName && s.scope === 'project' && s.projectName === projName))
    )
    const unassigned = []
    for (const s of visible) {
      if (Number.isInteger(s.pinSlot) && s.pinSlot >= 1 && s.pinSlot <= MAX_PINNED && !slots[s.pinSlot - 1]) {
        slots[s.pinSlot - 1] = s
      } else {
        unassigned.push(s)
      }
    }
    const orderedUnassigned = [
      ...unassigned.filter((s) => s.scope === 'project'),
      ...unassigned.filter((s) => s.scope === 'global')
    ]
    for (const s of orderedUnassigned) {
      const emptyIdx = slots.findIndex((x) => x === null)
      if (emptyIdx === -1) break
      slots[emptyIdx] = s
    }
    return slots
  }

  function getPinnedSlotMap() {
    const slots = getPinnedSlots()
    const map = new Map()
    slots.forEach((s, i) => {
      if (s) map.set(s.id, i)
    })
    return map
  }

  function getPinConflictSnippets(scope, projectName, excludeId = null) {
    return state.snippets.filter((s) => {
      if (!s || !s.pinned || s.id === excludeId) return false
      if (scope === 'global') return true
      return s.scope === 'global' || (s.scope === 'project' && s.projectName === projectName)
    })
  }

  function getPinOccupantsBySlot(scope, projectName, excludeId = null) {
    const map = new Map()
    const conflicts = getPinConflictSnippets(scope, projectName, excludeId)
    for (const s of conflicts) {
      if (Number.isInteger(s.pinSlot) && s.pinSlot >= 1 && s.pinSlot <= MAX_PINNED) {
        const list = map.get(s.pinSlot) || []
        list.push(s)
        map.set(s.pinSlot, list)
      }
    }
    return map
  }

  function findFirstFreePinSlot(scope, projectName, excludeId = null, extraReservedSlot = null) {
    const used = new Set()
    if (Number.isInteger(extraReservedSlot)) used.add(extraReservedSlot)
    for (const s of getPinConflictSnippets(scope, projectName, excludeId)) {
      if (Number.isInteger(s.pinSlot) && s.pinSlot >= 1 && s.pinSlot <= MAX_PINNED) {
        used.add(s.pinSlot)
      }
    }
    for (let slot = 1; slot <= MAX_PINNED; slot++) {
      if (!used.has(slot)) return slot
    }
    return null
  }

  function getPinnedShortcutTooltip(snippet, pinnedSlotMap) {
    if (!snippet.pinned) return ''
    const idx = pinnedSlotMap?.get(snippet.id)
    if (typeof idx !== 'number') return tr('pinnedToStatusBar')
    const key = shortcuts?.slots?.[idx]?.display || ''
    return key
      ? tr('pinnedSlotWithKey', { num: idx + 1, key })
      : tr('pinnedSlotNoKey', { num: idx + 1 })
  }

  function syncLocale(forceRender = false) {
    const next = i18nApi.resolveLocale(window.orca?.locale || navigator.language || 'en')
    const changed = next !== currentLocale
    if (changed || forceRender) {
      currentLocale = next
      tr = i18nApi.createTranslator(currentLocale)
      applyStaticI18n()
      render()
      if (changed) {
        req('locale.sync', { locale: currentLocale }).catch(() => {})
      }
    }
  }

  function req(name, input) {
    if (input === undefined) {
      return window.orca.plugin.request(name)
    }
    const clean = JSON.parse(JSON.stringify(input))
    return window.orca.plugin.request(name, clean)
  }

  function showToast(msg, isError, durationMs = 2200) {
    activeSendingToastSnippetId = ''
    els.toast.textContent = msg
    els.toast.classList.toggle('error', Boolean(isError))
    els.toast.classList.add('show')
    clearTimeout(toastTimer)
    if (durationMs > 0) {
      toastTimer = setTimeout(() => els.toast.classList.remove('show'), durationMs)
    }
  }

  function showSendingToast(snippetId, msg) {
    activeSendingToastSnippetId = snippetId
    els.toast.textContent = msg
    els.toast.classList.remove('error')
    els.toast.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      if (activeSendingToastSnippetId === snippetId) {
        activeSendingToastSnippetId = ''
        els.toast.classList.remove('show')
      }
    }, 30000)
  }

  function clearSendingToastIfActive(snippetId) {
    if (!activeSendingToastSnippetId) return
    if (snippetId && activeSendingToastSnippetId !== snippetId) return
    activeSendingToastSnippetId = ''
    clearTimeout(toastTimer)
    els.toast.classList.remove('show')
  }

  function syncSendingCardClasses(snippetId, isSending, { flashSuccess = false } = {}) {
    if (!snippetId) return
    const nodes = document.querySelectorAll('[data-snippet-id]')
    for (const node of nodes) {
      if (node.dataset.snippetId !== snippetId) continue
      node.classList.toggle('sending', isSending)
      if (!isSending) {
        for (const btn of node.querySelectorAll('.act-chip.sending')) {
          btn.classList.remove('sending')
        }
        if (flashSuccess) {
          node.classList.add('sent-flash')
          setTimeout(() => node.classList.remove('sent-flash'), 360)
        }
      }
    }
  }

  function positionCardTooltip(anchorEl) {
    const tip = els.cardTooltip
    if (!tip || !anchorEl) return
    const rect = anchorEl.getBoundingClientRect()
    const tipRect = tip.getBoundingClientRect()
    const viewH = window.innerHeight
    const bottomLimit = viewH - 32
    const belowGap = 6
    const aboveGap = 6
    let top = rect.bottom + belowGap
    if (top + tipRect.height > bottomLimit) {
      const aboveTop = rect.top - tipRect.height - aboveGap
      if (aboveTop >= 8) {
        top = aboveTop
      } else {
        top = Math.max(8, bottomLimit - tipRect.height)
      }
    }
    tip.style.top = `${Math.round(top)}px`
  }

  function hideCardTooltip(keepWarm = true) {
    clearTimeout(cardTooltipTimer)
    cardTooltipTimer = null
    const tip = els.cardTooltip
    if (!tip) return
    if (tip.classList.contains('show') && keepWarm) {
      cardTooltipSkipUntil = Date.now() + 350
    }
    tip.classList.remove('show')
    tip.setAttribute('aria-hidden', 'true')
  }

  function showCardTooltip(anchorEl, text, meta) {
    const tip = els.cardTooltip
    if (!tip || !anchorEl || draggingSnippetId) return
    if (state.ui?.hoverPreview === false) return
    if (cardMenuState.snippetId) return
    if (
      !els.snippetModal.classList.contains('hidden') ||
      !els.settingsModal.classList.contains('hidden')
    ) {
      return
    }
    clearTimeout(cardTooltipTimer)
    const renderTip = () => {
      cardTooltipTimer = null
      if (!anchorEl.isConnected || draggingSnippetId || cardMenuState.snippetId || state.ui?.hoverPreview === false) return
      els.cardTooltipText.textContent = text
      if (meta) {
        els.cardTooltipMeta.textContent = meta
        els.cardTooltipMeta.classList.remove('hidden')
      } else {
        els.cardTooltipMeta.textContent = ''
        els.cardTooltipMeta.classList.add('hidden')
      }
      positionCardTooltip(anchorEl)
      tip.classList.add('show')
      tip.setAttribute('aria-hidden', 'false')
    }
    const delay = Date.now() < cardTooltipSkipUntil ? 120 : 450
    cardTooltipTimer = setTimeout(renderTip, delay)
  }

  function pulseTargetPickAlert() {
    if (!els.targetChips || els.targetChips.classList.contains('hidden')) return
    els.targetChips.classList.add('needs-pick')
    els.targetChips.classList.remove('pick-alert')
    void els.targetChips.offsetWidth
    els.targetChips.classList.add('pick-alert')
    clearTimeout(pickAlertTimer)
    pickAlertTimer = setTimeout(() => {
      els.targetChips.classList.remove('pick-alert')
    }, 2400)
  }

  const MODE_SEND_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>' +
    '</svg>'

  const MODE_INSERT_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>' +
    '</svg>'

  const MODE_COPY_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>' +
    '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>' +
    '</svg>'

  const SHIELD_BADGE_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>' +
    '</svg>'

  const PIN_BADGE_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 17v5"/>' +
    '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' +
    '</svg>'

  const FOLDER_ICO_SVG =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>' +
    '</svg>'

  const GLOBE_ICO_SVG =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>' +
    '</svg>'

  const FLAME_ICO_SVG =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>' +
    '</svg>'

  function modeIconSvg(mode) {
    if (mode === 'insert') return MODE_INSERT_SVG
    if (mode === 'copy') return MODE_COPY_SVG
    return MODE_SEND_SVG
  }

  function modeLabel(mode) {
    if (mode === 'insert') return tr('modeInsert')
    if (mode === 'copy') return tr('modeCopy')
    return tr('modeSend')
  }

  function computeIsVisible() {
    if (document.visibilityState !== 'visible') return false
    const root = document.documentElement
    return root.clientWidth > 0 && root.clientHeight > 0
  }

  function notifyVisibility(forceValue) {
    const visible = typeof forceValue === 'boolean' ? forceValue : computeIsVisible()
    if (visible === lastReportedVisible) return
    lastReportedVisible = visible
    req('panel.visibility', { visible }).catch(() => {})
  }

  function clearDragIndicators() {
    document
      .querySelectorAll('.dragging, .dragging-folder, .drop-before, .drop-after, .drop-folder, .folder-drop-before, .folder-drop-after')
      .forEach((el) => {
        el.classList.remove(
          'dragging',
          'dragging-folder',
          'drop-before',
          'drop-after',
          'drop-folder',
          'folder-drop-before',
          'folder-drop-after'
        )
      })
  }

  let saveStateQueue = Promise.resolve()
  let pendingSaveCount = 0
  let lastCommittedState = state

  async function saveState(nextStateOrUpdater, successMessage) {
    const nextState =
      typeof nextStateOrUpdater === 'function' ? nextStateOrUpdater(state) : nextStateOrUpdater
    state = nextState
    pendingSaveCount += 1
    const run = saveStateQueue.then(async () => {
      try {
        const res = await req('state.save', { state: nextState })
        if (res?.state) lastCommittedState = res.state
        if (res?.settings) settings = res.settings
        if (res?.syncResult?.error) {
          showToast(tr('syncWriteFailed', { msg: res.syncResult.error }), true)
        } else if (successMessage) {
          showToast(successMessage)
        }
        return { ok: true, res }
      } catch (err) {
        showToast(tr('saveFailed', { msg: err?.message || err }), true)
        return { ok: false, err }
      }
    })
    saveStateQueue = run.catch(() => {})
    const outcome = await run
    pendingSaveCount = Math.max(0, pendingSaveCount - 1)
    if (pendingSaveCount === 0) {
      if (outcome.ok && outcome.res?.state) {
        state = outcome.res.state
      } else if (!outcome.ok && lastCommittedState) {
        state = lastCommittedState
      }
      render()
    }
    return outcome.ok
  }

  async function reorderSnippet(draggedId, targetId, position, targetFolderId) {
    if (!draggedId || draggedId === targetId) return
    const dragged = state.snippets.find((s) => s.id === draggedId)
    if (!dragged) return

    const isPinnedView = targetFolderId === '__pinned__'
    if (isPinnedView) {
      if (!targetId) return
      const slots = getPinnedSlots()
      const activePinned = []
      const usedSlotNums = []
      slots.forEach((s, idx) => {
        if (s) {
          activePinned.push(s)
          usedSlotNums.push(idx + 1)
        }
      })
      const draggedIdx = activePinned.findIndex((s) => s.id === draggedId)
      const targetIdx = activePinned.findIndex((s) => s.id === targetId)
      if (draggedIdx === -1 || targetIdx === -1) return
      const without = activePinned.filter((s) => s.id !== draggedId)
      const newTargetIdx = without.findIndex((s) => s.id === targetId)
      if (newTargetIdx === -1) return
      const insertIdx = position === 'after' ? newTargetIdx + 1 : newTargetIdx
      const reordered = [...without.slice(0, insertIdx), activePinned[draggedIdx], ...without.slice(insertIdx)]
      const nextSlotById = new Map()
      const nextGlobalSlots = new Set()
      reordered.forEach((s, idx) => {
        const slotNum = usedSlotNums[idx]
        nextSlotById.set(s.id, slotNum)
        if (s.scope !== 'project') nextGlobalSlots.add(slotNum)
      })
      // Keep non-visible other-project pins intact when a global snippet moves into a slot they also use.
      const projName = workspace?.projectName || null
      const otherProjPinned = state.snippets.filter(
        (s) => s && s.pinned && s.scope === 'project' && s.projectName && s.projectName !== projName
      )
      const otherProjGroups = new Map()
      for (const s of otherProjPinned) {
        const list = otherProjGroups.get(s.projectName) || []
        list.push(s)
        otherProjGroups.set(s.projectName, list)
      }
      for (const group of otherProjGroups.values()) {
        const usedInProj = new Set(nextGlobalSlots)
        const displaced = []
        for (const s of group) {
          if (Number.isInteger(s.pinSlot) && !nextGlobalSlots.has(s.pinSlot) && !usedInProj.has(s.pinSlot)) {
            usedInProj.add(s.pinSlot)
          } else {
            displaced.push(s)
          }
        }
        for (const s of displaced) {
          let freeSlot = null
          for (let slot = 1; slot <= MAX_PINNED; slot++) {
            if (!usedInProj.has(slot)) {
              freeSlot = slot
              break
            }
          }
          if (freeSlot === null) {
            showToast(tr('maxPinsToast', { max: MAX_PINNED }), true)
            return
          }
          usedInProj.add(freeSlot)
          nextSlotById.set(s.id, freeSlot)
        }
      }
      const nextSnippets = state.snippets.map((s) =>
        nextSlotById.has(s.id) ? { ...s, pinSlot: nextSlotById.get(s.id) } : s
      )
      await saveState({ ...state, snippets: nextSnippets })
      return
    }

    const isProjectTarget = targetFolderId === '__project__'
    if (isProjectTarget && dragged.scope !== 'project') return
    if (!isProjectTarget && dragged.scope === 'project') return

    const updatedDragged =
      !isProjectTarget && targetFolderId && targetFolderId !== dragged.folderId
        ? { ...dragged, folderId: targetFolderId }
        : dragged

    const without = state.snippets.filter((s) => s.id !== draggedId)
    let insertIdx = without.length
    if (targetId) {
      const idx = without.findIndex((s) => s.id === targetId)
      if (idx !== -1) {
        insertIdx = position === 'after' ? idx + 1 : idx
      }
    } else if (!isProjectTarget && targetFolderId) {
      let lastInFolder = -1
      without.forEach((s, i) => {
        if (s.scope !== 'project' && s.folderId === targetFolderId) lastInFolder = i
      })
      insertIdx = lastInFolder !== -1 ? lastInFolder + 1 : without.length
    }

    const nextSnippets = [...without.slice(0, insertIdx), updatedDragged, ...without.slice(insertIdx)]
    const movedFolder = updatedDragged.folderId !== dragged.folderId
    const folderName = state.folders.find((f) => f.id === targetFolderId)?.name || ''
    await saveState(
      { ...state, snippets: nextSnippets },
      movedFolder ? tr('movedToFolder', { label: dragged.label, folder: folderName }) : null
    )
  }

  function bindCardDrag(card, snippet, { draggable, isTile, folderId }) {
    if (!draggable) return
    let pointerOnControl = false
    card.draggable = true
    card.addEventListener(
      'pointerdown',
      (e) => {
        pointerOnControl = Boolean(e.target?.closest?.('button, .tile-more-btn, .list-actions'))
        card.draggable = !pointerOnControl
      },
      { capture: true }
    )
    const resetDraggable = () => {
      if (!draggingSnippetId) {
        pointerOnControl = false
        card.draggable = true
      }
    }
    card.addEventListener('pointerup', resetDraggable)
    card.addEventListener('pointercancel', resetDraggable)
    card.addEventListener('mouseleave', resetDraggable)
    card.addEventListener('dragstart', (e) => {
      if (pointerOnControl || e.target?.closest?.('button, .tile-more-btn, .list-actions')) {
        e.preventDefault()
        return
      }
      draggingSnippetId = snippet.id
      card.classList.add('dragging')
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', snippet.id)
      }
    })
    card.addEventListener('dragend', () => {
      draggingSnippetId = null
      pointerOnControl = false
      card.draggable = true
      justDraggedUntil = Date.now() + 250
      clearDragIndicators()
    })
    card.addEventListener('dragover', (e) => {
      if (!draggingSnippetId || draggingSnippetId === snippet.id) return
      const dragged = state.snippets.find((s) => s.id === draggingSnippetId)
      if (!dragged) return
      if (folderId === '__pinned__') {
        if (!dragged.pinned || !snippet.pinned) return
      } else {
        const isProjectSection = folderId === '__project__'
        if (isProjectSection !== (dragged.scope === 'project')) return
      }
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      const rect = card.getBoundingClientRect()
      const isAfter = isTile
        ? e.clientX > rect.left + rect.width / 2
        : e.clientY > rect.top + rect.height / 2
      card.classList.toggle('drop-before', !isAfter)
      card.classList.toggle('drop-after', isAfter)
    })
    card.addEventListener('dragleave', () => {
      card.classList.remove('drop-before', 'drop-after')
    })
    card.addEventListener('drop', (e) => {
      if (!draggingSnippetId || draggingSnippetId === snippet.id) return
      e.preventDefault()
      e.stopPropagation()
      const rect = card.getBoundingClientRect()
      const isAfter = isTile
        ? e.clientX > rect.left + rect.width / 2
        : e.clientY > rect.top + rect.height / 2
      const draggedId = draggingSnippetId
      draggingSnippetId = null
      justDraggedUntil = Date.now() + 250
      clearDragIndicators()
      void reorderSnippet(draggedId, snippet.id, isAfter ? 'after' : 'before', folderId)
    })
  }

  function agentTag(target) {
    const a = (target?.agent || '').toLowerCase()
    if (a === 'claude' || a === 'claude-agent-teams') return 'Claude'
    if (a === 'antigravity') return 'Antigravity'
    if (a === 'codex') return 'Codex'
    if (a === 'grok') return 'Grok'
    if (a === 'cursor') return 'Cursor'
    if (a === 'gemini') return 'Gemini'
    if (a === 'opencode' || a === 'opencode2') return 'OpenCode'
    if (a === 'copilot') return 'Copilot'
    return target?.kind === 'chat' ? 'Chat' : 'Terminal'
  }

  const AGENT_ICON_SVG = {
    claude: '<svg class="agent-ico" viewBox="0 0 24 24" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>',
    codex: '<svg class="agent-ico" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>',
    grok: '<svg class="agent-ico" viewBox="0 0 35 33" fill="currentColor" aria-hidden="true"><path d="M13.2371 21.0407L24.3186 12.8506C24.8619 12.4491 25.6384 12.6057 25.8973 13.2294C27.2597 16.5185 26.651 20.4712 23.9403 23.1851C21.2297 25.8989 17.4581 26.4941 14.0108 25.1386L10.2449 26.8843C15.6463 30.5806 22.2053 29.6665 26.304 25.5601C29.5551 22.3051 30.562 17.8683 29.6205 13.8673L29.629 13.8758C28.2637 7.99809 29.9647 5.64871 33.449 0.844576C33.5314 0.730667 33.6139 0.616757 33.6964 0.5L29.1113 5.09055V5.07631L13.2343 21.0436"/><path d="M10.9503 23.0313C7.07343 19.3235 7.74185 13.5853 11.0498 10.2763C13.4959 7.82722 17.5036 6.82767 21.0021 8.2971L24.7595 6.55998C24.0826 6.07017 23.215 5.54334 22.2195 5.17313C17.7198 3.31926 12.3326 4.24192 8.67479 7.90126C5.15635 11.4239 4.0499 16.8403 5.94992 21.4622C7.36924 24.9165 5.04257 27.3598 2.69884 29.826C1.86829 30.7002 1.0349 31.5745 0.36364 32.5L10.9474 23.0341"/></svg>',
    opencode: '<svg class="agent-ico" viewBox="0 0 512 512" fill="none" aria-hidden="true"><path d="M320 224V352H192V224H320Z" fill="currentColor" fill-opacity="0.28"/><path fill-rule="evenodd" clip-rule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="currentColor"/></svg>',
    copilot: '<svg class="agent-ico" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433Z"/><path d="M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z"/></svg>',
    terminal: '<svg class="agent-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    chat: '<svg class="agent-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>'
  }

  const AGENT_ICON_IMG = {
    antigravity: 'assets/icons/antigravity.png',
    cursor: 'assets/icons/cursor.png',
    gemini: 'assets/icons/gemini.png'
  }

  function createAgentIconEl(target) {
    const a = (target?.agent || '').toLowerCase()
    if (AGENT_ICON_IMG[a]) {
      const img = document.createElement('img')
      img.className = 'agent-ico'
      img.src = AGENT_ICON_IMG[a]
      img.alt = ''
      img.setAttribute('aria-hidden', 'true')
      return img
    }
    let key = target?.kind === 'terminal' ? 'terminal' : 'chat'
    if (a === 'claude' || a === 'claude-agent-teams') key = 'claude'
    else if (a === 'codex') key = 'codex'
    else if (a === 'grok') key = 'grok'
    else if (a === 'opencode' || a === 'opencode2') key = 'opencode'
    else if (a === 'copilot') key = 'copilot'
    const wrap = document.createElement('span')
    wrap.className = 'target-agent-icon'
    wrap.innerHTML = AGENT_ICON_SVG[key]
    return wrap
  }

  function renderTargets() {
    const multi = targets.length > 1
    const autoMulti = Boolean(settings.autoSelectRecentMultiTab)
    const explicitTarget =
      selectedTargetKey && selectedTargetKey !== 'auto'
        ? targets.find((t) => t.key === selectedTargetKey) || null
        : null
    const effective =
      explicitTarget ||
      targets.find((t) => t.key === effectiveTargetKey) ||
      (!multi ? targets[0] || null : null)

    if (els.targetSingleLabel) {
      els.targetSingleLabel.classList.toggle('hidden', multi)
      if (!multi) {
        if (effective) {
          const st =
            effective.state === 'working'
              ? tr('statusWorking')
              : effective.state === 'blocked' || effective.state === 'waiting' || effective.state === 'permission'
                ? tr('statusWaiting')
                : ''
          const text = `${agentTag(effective)} · ${effective.title}${st}`
          els.targetSingleLabel.textContent = text
          els.targetSingleLabel.title = text
          els.targetSingleLabel.classList.remove('empty')
        } else {
          els.targetSingleLabel.textContent = tr('autoNoSession')
          els.targetSingleLabel.title = tr('autoNoSession')
          els.targetSingleLabel.classList.add('empty')
        }
      }
    }

    const badge = els.targetKindBadge
    badge.className = 'target-badge'
    if (targets.length === 0) {
      badge.textContent = tr('badgeNone')
    } else if (!effective) {
      badge.textContent = tr('badgePick')
    } else if (effective.kind === 'chat') {
      badge.textContent = tr('badgeChat')
      badge.classList.add('chat')
    } else {
      badge.textContent = tr('badgeTerm')
      badge.classList.add('terminal')
    }

    els.targetAgentIcon.innerHTML = ''
    if (effective && !multi) {
      els.targetAgentIcon.classList.remove('hidden')
      els.targetAgentIcon.appendChild(createAgentIconEl(effective))
    } else {
      els.targetAgentIcon.classList.add('hidden')
    }

    if (els.targetBar) {
      els.targetBar.classList.toggle('chips-mode', multi)
    }
    if (els.targetHeaderLabel) {
      els.targetHeaderLabel.classList.toggle('hidden', !multi)
      if (multi) {
        els.targetHeaderLabel.textContent = tr('targetHeaderCount', { count: targets.length })
      }
    }

    const chips = els.targetChips
    if (multi) {
      const needsPick = !effective
      chips.classList.remove('hidden')
      chips.classList.toggle('needs-pick', needsPick)
      if (!needsPick) {
        clearTimeout(pickAlertTimer)
        chips.classList.remove('pick-alert')
      }
      chips.innerHTML = ''
      if (needsPick) {
        const hint = document.createElement('div')
        hint.className = 'target-pick-hint'
        hint.innerHTML =
          '<svg class="pick-arrow-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="4" x2="12" y2="19"/><polyline points="6 13 12 19 18 13"/></svg>' +
          `<span>${escapeHtml(tr('pickTabHint'))}</span>`
        chips.appendChild(hint)
      }
      const clearTargetChipDropMarks = () => {
        chips.querySelectorAll('.target-chip').forEach((el) => {
          el.classList.remove('dragging', 'drop-before-v', 'drop-after-v')
        })
      }
      targets.forEach((item, idx) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.draggable = !hostSupportsTabs
        const isExplicitSelected = Boolean(explicitTarget && explicitTarget.key === item.key)
        const isSelected = Boolean(effective && effective.key === item.key)
        btn.className = `target-chip${isSelected ? ' active' : ''}`
        const num = document.createElement('span')
        num.className = 'target-chip-num'
        num.textContent = String(idx + 1)
        const lbl = document.createElement('span')
        lbl.className = 'target-chip-label'
        lbl.textContent = `${agentTag(item)} · ${item.title}`
        btn.append(num, createAgentIconEl(item), lbl)
        const itemStateText =
          item.state === 'working'
            ? tr('statusWorking')
            : item.state === 'blocked' || item.state === 'waiting' || item.state === 'permission'
              ? tr('statusWaiting')
              : ''
        if (itemStateText) {
          const dot = document.createElement('span')
          dot.className = `target-chip-dot ${item.state === 'working' ? 'working' : 'waiting'}`
          dot.setAttribute('aria-hidden', 'true')
          btn.appendChild(dot)
        }
        const targetShortcutDisplay = shortcuts?.targetSlots?.[idx]?.display || ''
        const titleWithState = `${item.title}${itemStateText}`
        const baseTitle = isExplicitSelected
          ? tr('targetChipTitleSelected', { agent: agentTag(item), title: titleWithState })
          : tr('targetChipTitle', { agent: agentTag(item), title: titleWithState })
        btn.title = targetShortcutDisplay ? `${baseTitle} (${targetShortcutDisplay})` : baseTitle
        btn.addEventListener('dragstart', (e) => {
          draggingTargetKey = item.key
          btn.classList.add('dragging')
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', item.key)
          }
        })
        btn.addEventListener('dragend', () => {
          draggingTargetKey = null
          targetChipJustDraggedUntil = Date.now() + 200
          clearTargetChipDropMarks()
        })
        btn.addEventListener('dragover', (e) => {
          if (!draggingTargetKey || draggingTargetKey === item.key) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          const rect = btn.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          btn.classList.toggle('drop-before-v', !isAfter)
          btn.classList.toggle('drop-after-v', isAfter)
        })
        btn.addEventListener('dragleave', () => {
          btn.classList.remove('drop-before-v', 'drop-after-v')
        })
        btn.addEventListener('drop', async (e) => {
          if (!draggingTargetKey || draggingTargetKey === item.key) return
          e.preventDefault()
          e.stopPropagation()
          const rect = btn.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          const draggedKey = draggingTargetKey
          draggingTargetKey = null
          targetChipJustDraggedUntil = Date.now() + 200
          clearTargetChipDropMarks()

          const without = targets.filter((t) => t.key !== draggedKey)
          const draggedItem = targets.find((t) => t.key === draggedKey)
          if (!draggedItem) return
          const targetIdx = without.findIndex((t) => t.key === item.key)
          const insertIdx = targetIdx === -1 ? without.length : isAfter ? targetIdx + 1 : targetIdx
          const reordered = [...without.slice(0, insertIdx), draggedItem, ...without.slice(insertIdx)]
          const orderedKeys = reordered.map((t) => t.key)
          targets = reordered
          lastTargetsRenderSig = ''
          renderTargets()
          try {
            const res = await req('targets.reorder', {
              workspaceId: workspace?.id || null,
              orderedKeys
            })
            if (res) applyTargetsBundle(res)
          } catch (err) {
            showToast(tr('targetSwitchFailed', { msg: err?.message || err }), true)
          }
        })
        btn.addEventListener('click', async () => {
          if (Date.now() < targetChipJustDraggedUntil) return
          const nextKey = isExplicitSelected ? 'auto' : item.key
          const computeAutoFallbackKey = () => {
            if (targets.length === 1) return targets[0].key
            const chatTargets = targets.filter((t) => t.kind === 'chat')
            const cliAgentTerms = targets.filter((t) => t.kind === 'terminal' && t.agent && t.agent !== 'terminal')
            if (chatTargets.length === 1 && cliAgentTerms.length === 0) return chatTargets[0].key
            if (focusedTargetKey && targets.some((t) => t.key === focusedTargetKey)) return focusedTargetKey
            return autoMulti ? effectiveTargetKey : null
          }
          // Optimistic UI update so chip selection/deselection feels instant
          selectedTargetKey = nextKey
          effectiveTargetKey = nextKey === 'auto' ? computeAutoFallbackKey() : nextKey
          clearTimeout(pickAlertTimer)
          chips.classList.remove('pick-alert')
          renderTargets()
          const p = (async () => {
            try {
              const res = await req('targets.select', { targetKey: nextKey, workspaceId: workspace?.id || null })
              if (res) {
                applyTargetsBundle(res)
              }
            } catch (err) {
              showToast(tr('targetSwitchFailed', { msg: err?.message || err }), true)
            }
          })()
          pendingTargetSelectPromise = p
          await p
        })
        chips.appendChild(btn)
      })
    } else {
      clearTimeout(pickAlertTimer)
      chips.classList.add('hidden')
      chips.classList.remove('needs-pick', 'pick-alert')
      chips.innerHTML = ''
    }

    if (els.composeToggleBtn) {
      const composeOn = Boolean(settings.composeOnlyMode)
      els.composeToggleBtn.classList.toggle('active', composeOn)
      els.composeToggleBtn.setAttribute('aria-pressed', String(composeOn))
      els.composeToggleBtn.title = composeOn ? tr('composeOnTitle') : tr('composeOffTitle')
    }

    const hasChatTarget = targets.some((t) => t.kind === 'chat')
    const steerApplies = hasChatTarget && effective?.kind !== 'terminal'
    els.steerToggleBtn.disabled = !steerApplies
    els.steerToggleBtn.setAttribute('aria-disabled', String(!steerApplies))
    els.steerToggleBtn.classList.toggle('is-na', !steerApplies)
    els.steerToggleBtn.classList.toggle('active', steerApplies && Boolean(settings.steerRunningChat))
    els.steerToggleBtn.title = !steerApplies
      ? tr('steerChatOnlyTitle')
      : settings.steerRunningChat
        ? tr('steerOnTitle')
        : tr('steerOffTitle')
  }

  function renderToolbarState() {
    const viewMode = state.ui?.viewMode || 'tile'
    els.viewTileBtn.setAttribute('aria-pressed', String(viewMode === 'tile'))
    els.viewListBtn.setAttribute('aria-pressed', String(viewMode === 'list'))
    els.pinSummary.setAttribute('aria-pressed', String(pinnedOnly))
    els.viewTileBtn.classList.toggle('active', viewMode === 'tile')
    els.viewListBtn.classList.toggle('active', viewMode === 'list')
    if (els.pinFilterBtn) {
      els.pinFilterBtn.classList.toggle('active', pinnedOnly)
      els.pinFilterBtn.setAttribute('aria-pressed', String(pinnedOnly))
    }

    const pinnedCount = getPinnedSlots().filter(Boolean).length
    const showBar = settings.showStatusBarPins !== false
    els.pinSummary.classList.toggle('hidden-bar', !showBar)
    els.pinSummary.classList.toggle('filter-on', pinnedOnly)
    els.pinSummary.innerHTML = showBar
      ? `${PIN_BADGE_SVG}<span>${pinnedCount}/${MAX_PINNED}</span>`
      : `${PIN_BADGE_SVG}<span>${pinnedCount}/${MAX_PINNED} · ${escapeHtml(tr('hiddenLabel'))}</span>`
    els.pinSummary.setAttribute('aria-label', tr('pinFilterTitle') + ' ' + els.pinSummary.textContent)
    els.pinSummary.title = showBar ? tr('pinSummaryTitle') : tr('pinSummaryHiddenTitle')
  }

  function getVisibleSnippets() {
    const q = els.searchInput.value.trim().toLowerCase()
    const projName = workspace?.projectName || null
    return state.snippets.filter((s) => {
      if (s.scope === 'project' && projName && s.projectName !== projName) {
        return false
      }
      if (s.scope === 'project' && !projName) {
        return false
      }
      if (!q) return true
      return s.label.toLowerCase().includes(q) || s.text.toLowerCase().includes(q)
    })
  }

  // Rebuilding a confirmation must not send keyboard users back to the document.
  function renderConfirmation(snippet, selector) {
    const focused = document.activeElement
    const card = focused?.closest('[data-snippet-id]')
    const restore = card?.dataset.snippetId === snippet.id && focused.matches(selector)
    renderContent()
    if (!restore) return
    const replacement = els.contentArea.querySelector('[data-snippet-id="' + CSS.escape(snippet.id) + '"]')
    const control = replacement?.matches(selector) ? replacement : replacement?.querySelector(selector)
    control?.focus({ preventScroll: true })
  }

  async function handleRunSnippet(snippet, modeOverride, triggerEl) {
    const baseMode = snippet.mode || 'send'
    const effectiveMode =
      modeOverride || (settings.composeOnlyMode && baseMode === 'send' ? 'insert' : baseMode)
    if (snippet.confirm && effectiveMode === 'send') {
      const selector = '.tile-card, .list-actions button:first-child'
      if (!confirmingMap.has(snippet.id)) {
        const timer = setTimeout(() => {
          confirmingMap.delete(snippet.id)
          renderConfirmation(snippet, selector)
        }, 3500)
        confirmingMap.set(snippet.id, timer)
        renderConfirmation(snippet, selector)
        showToast(tr('confirmGuardToast', { label: snippet.label }))
        return
      }
      clearTimeout(confirmingMap.get(snippet.id))
      confirmingMap.delete(snippet.id)
      renderConfirmation(snippet, selector)
    }

    if (triggerEl) triggerEl.classList.add('sending')
    try {
      await pendingTargetSelectPromise
      const res = await req('snippet.run', {
        snippetId: snippet.id,
        modeOverride,
        targetKey: targets.length > 1 ? undefined : selectedTargetKey,
        steerRunningChat: settings.steerRunningChat
      })
      if (res?.action === 'needs-target-selection') {
        pulseTargetPickAlert()
      }
      if (res?.ok && !res.duplicateSkipped && triggerEl) {
        triggerEl.classList.add('sent-flash')
        setTimeout(() => triggerEl.classList.remove('sent-flash'), 360)
      }
      if (
        !res?.ok ||
        res.action === 'copied' ||
        res.action === 'copied-for-chat' ||
        res.action === 'copied-for-shell-multiline' ||
        res.action === 'already-sending' ||
        res.action === 'recently-sent'
      ) {
        showToast(res?.message || tr('execFailed'), !res?.ok)
      }
    } catch (err) {
      showToast(tr('failedPrefix', { msg: err?.message || err }), true)
    } finally {
      if (triggerEl && !sendingSnippetIds.has(snippet.id)) {
        triggerEl.classList.remove('sending')
      }
    }
  }

  async function togglePin(snippet) {
    if (snippet.pinned) {
      const nextSnippets = state.snippets.map((s) =>
        s.id === snippet.id ? { ...s, pinned: false, pinSlot: null } : s
      )
      await saveState({ ...state, snippets: nextSnippets }, tr('unpinnedToast', { label: snippet.label }))
      return
    }
    const freeSlot = findFirstFreePinSlot(snippet.scope, snippet.projectName, snippet.id)
    if (freeSlot === null) {
      showToast(tr('maxPinsToast', { max: MAX_PINNED }), true)
      return
    }
    const nextSnippets = state.snippets.map((s) =>
      s.id === snippet.id ? { ...s, pinned: true, pinSlot: freeSlot } : s
    )
    await saveState({ ...state, snippets: nextSnippets }, tr('pinnedToast', { label: snippet.label }))
  }

  const EDIT_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>' +
    '<path d="m15 5 4 4"/>' +
    '</svg>'

  const COPY_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>' +
    '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>' +
    '</svg>'

  const PIN_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 17v5"/>' +
    '<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' +
    '</svg>'

  const TRASH_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polyline points="3 6 5 6 21 6"/>' +
    '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
    '<path d="M10 11v6"/><path d="M14 11v6"/>' +
    '<path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>' +
    '</svg>'

  const MORE_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>' +
    '</svg>'

  function closeCardContextMenu() {
    if (cardMenuState.deleteTimer) {
      clearTimeout(cardMenuState.deleteTimer)
    }
    if (els.cardContextMenu.contains(document.activeElement)) {
      const trigger = cardMenuState.anchorEl || cardMenuState.cardEl?.querySelector('.tile-more-btn, .edit-ico')
      trigger?.focus({ preventScroll: true })
    }
    cardMenuState.cardEl?.classList.remove('menu-open')
    cardMenuState.anchorEl?.setAttribute('aria-expanded', 'false')
    cardMenuState = {
      snippetId: null,
      cardEl: null,
      anchorEl: null,
      deleteArmed: false,
      deleteTimer: null
    }
    const menu = els.cardContextMenu
    if (menu) {
      menu.classList.add('hidden')
      menu.setAttribute('aria-hidden', 'true')
      menu.innerHTML = ''
    }
  }

  async function deleteSnippetConfirmed(snippet) {
    if (snippetDeleteConfirmMap.has(snippet.id)) {
      clearTimeout(snippetDeleteConfirmMap.get(snippet.id))
      snippetDeleteConfirmMap.delete(snippet.id)
    }
    if (confirmingMap.has(snippet.id)) {
      clearTimeout(confirmingMap.get(snippet.id))
      confirmingMap.delete(snippet.id)
    }
    const nextSnippets = state.snippets.filter((s) => s.id !== snippet.id)
    await saveState({ ...state, snippets: nextSnippets }, tr('snippetDeleted'))
  }

  function openCardContextMenu(snippet, pos, { cardEl = null, anchorEl = null, pinnedSlotMap = null } = {}) {
    const menu = els.cardContextMenu
    if (!menu || !snippet) return
    hideCardTooltip(false)
    closeCardContextMenu()

    cardMenuState = {
      snippetId: snippet.id,
      cardEl,
      anchorEl,
      deleteArmed: false,
      deleteTimer: null
    }
    cardEl?.classList.add('menu-open')
    anchorEl?.setAttribute('aria-expanded', 'true')

    const makeItem = ({ icon, label, className = '', onClick }) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.role = 'menuitem'
      btn.className = `card-ctx-item${className ? ` ${className}` : ''}`
      btn.innerHTML = `${icon}<span>${escapeHtml(label)}</span>`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        onClick(btn)
      })
      return btn
    }

    const editItem = makeItem({
      icon: EDIT_ICON_SVG,
      label: tr('editBtn'),
      className: 'edit-ico',
      onClick: () => {
        closeCardContextMenu()
        openSnippetModal(snippet)
      }
    })

    const copyItem = makeItem({
      icon: COPY_ICON_SVG,
      label: tr('modeCopyChip'),
      onClick: () => {
        closeCardContextMenu()
        void handleRunSnippet(snippet, 'copy')
      }
    })

    const slotIdx = pinnedSlotMap?.get(snippet.id)
    const pinText = snippet.pinned
      ? typeof slotIdx === 'number'
        ? `${tr('unpinFromBar')} (#${slotIdx + 1})`
        : tr('unpinFromBar')
      : tr('pinToBar')
    const pinItem = makeItem({
      icon: PIN_ICON_SVG,
      label: pinText,
      className: snippet.pinned ? 'pin-on' : '',
      onClick: () => {
        closeCardContextMenu()
        void togglePin(snippet)
      }
    })

    const sep = document.createElement('div')
    sep.className = 'card-ctx-sep'
    sep.setAttribute('role', 'separator')

    const delItem = makeItem({
      icon: TRASH_ICON_SVG,
      label: tr('deleteBtn'),
      className: 'danger-ico',
      onClick: (btn) => {
        if (!cardMenuState.deleteArmed) {
          cardMenuState.deleteArmed = true
          btn.classList.add('confirm-del')
          const span = btn.querySelector('span')
          if (span) span.textContent = tr('clickAgainDelete')
          cardMenuState.deleteTimer = setTimeout(() => {
            if (cardMenuState.snippetId !== snippet.id) return
            cardMenuState.deleteArmed = false
            cardMenuState.deleteTimer = null
            btn.classList.remove('confirm-del')
            const s = btn.querySelector('span')
            if (s) s.textContent = tr('deleteBtn')
          }, 3000)
          return
        }
        closeCardContextMenu()
        void deleteSnippetConfirmed(snippet)
      }
    })

    menu.innerHTML = ''
    menu.append(editItem, copyItem, pinItem, sep, delItem)
    menu.style.visibility = 'hidden'
    menu.classList.remove('hidden')
    menu.setAttribute('aria-hidden', 'false')

    const menuRect = menu.getBoundingClientRect()
    const pad = 8
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = pad
    let top = pad

    if (pos?.anchorEl) {
      const aRect = pos.anchorEl.getBoundingClientRect()
      left = aRect.right - menuRect.width
      top = aRect.bottom + 4
      if (top + menuRect.height > vh - pad) {
        top = aRect.top - menuRect.height - 4
      }
    } else {
      left = typeof pos?.x === 'number' ? pos.x : pad
      top = typeof pos?.y === 'number' ? pos.y : pad
    }

    left = Math.max(pad, Math.min(left, vw - menuRect.width - pad))
    top = Math.max(pad, Math.min(top, vh - menuRect.height - pad))
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
    menu.style.visibility = ''
    editItem.focus({ preventScroll: true })
  }

  els.cardContextMenu.addEventListener('keydown', (e) => {
    const items = Array.from(els.cardContextMenu.querySelectorAll('[role="menuitem"]'))
    const index = items.indexOf(document.activeElement)
    if (index < 0) return
    if (e.key === 'Tab') {
      closeCardContextMenu()
      return
    }
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1
    }[e.key]
    if (Number.isInteger(next)) {
      e.preventDefault()
      items[next].focus()
    }
  })

  async function handleDeleteSnippet(snippet) {
    if (!snippetDeleteConfirmMap.has(snippet.id)) {
      const selector = '.list-actions .danger-ico'
      const timer = setTimeout(() => {
        snippetDeleteConfirmMap.delete(snippet.id)
        renderConfirmation(snippet, selector)
      }, 3000)
      snippetDeleteConfirmMap.set(snippet.id, timer)
      renderConfirmation(snippet, selector)
      return
    }
    await deleteSnippetConfirmed(snippet)
  }

  const DEFAULT_EMOJI_PRESETS = ['🚀', '⚡', '✅', '📤', '💡', '🔍', '🔥', '🧪', '⭐']
  const BUILTIN_TONES = [
    { id: 'neutral', color: '#71717a', key: 'toneNeutral' },
    { id: 'accent', color: 'var(--primary, #f4f4f5)', key: 'toneAccent' },
    { id: 'success', color: '#22c55e', key: 'toneSuccess' },
    { id: 'warning', color: '#eab308', key: 'toneWarning' },
    { id: 'danger', color: '#ef4444', key: 'toneDanger' }
  ]
  const BUILTIN_TONE_SET = new Set(BUILTIN_TONES.map((x) => x.id))
  const EMOJI_SHORTCODES = {
    rocket: '🚀', zap: '⚡', lightning: '⚡', check: '✅', white_check_mark: '✅',
    outbox: '📤', inbox: '📥', bulb: '💡', idea: '💡', mag: '🔍', search: '🔍',
    fire: '🔥', test_tube: '🧪', test: '🧪', star: '⭐', sparkles: '✨', tada: '🎉',
    party: '🎉', bug: '🐛', wrench: '🔧', tools: '🛠️', hammer: '🔨', gear: '⚙️',
    memo: '📝', pencil: '✏️', clipboard: '📋', pin: '📌', pushpin: '📌', folder: '📁',
    package: '📦', ship: '🚢', broom: '🧹', trash: '🗑️', lock: '🔒', unlock: '🔓',
    key: '🔑', shield: '🛡️', warning: '⚠️', x: '❌', no: '🚫', stop: '🛑', bell: '🔔',
    clock: '⏰', hourglass: '⏳', eyes: '👀', brain: '🧠', robot: '🤖', heart: '❤️',
    thumbsup: '👍', '+1': '👍', 100: '💯', dart: '🎯', target: '🎯', flag: '🚩',
    bookmark: '🔖', link: '🔗', globe: '🌐', laptop: '💻', terminal: '🖥️', coffee: '☕',
    wave: '👋', pray: '🙏', thinking: '🤔', ok: '👌', recycle: '♻️', refresh: '🔄',
    arrow_up: '⬆️', arrow_right: '➡️', play: '▶️', pause: '⏸️', books: '📚', art: '🎨',
    crown: '👑', gem: '💎', trophy: '🏆', chat: '💬', question: '❓', exclamation: '❗'
  }

  function normalizeHexColor(raw) {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim().replace(/^#/, '')
    if (/^[0-9a-f]{3}$/i.test(trimmed)) {
      return `#${trimmed.split('').map((c) => c + c).join('').toUpperCase()}`
    }
    if (/^[0-9a-f]{6}$/i.test(trimmed)) {
      return `#${trimmed.toUpperCase()}`
    }
    return null
  }

  function parseEmojiInput(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed) return ''
    const scMatch = trimmed.match(/^:?([a-z0-9_+-]+):?$/i)
    if (scMatch) {
      const mapped = EMOJI_SHORTCODES[scMatch[1].toLowerCase()]
      if (mapped) return mapped
    }
    const tokens = trimmed.split(/[\s,_-]+/).filter(Boolean)
    if (tokens.length > 0 && tokens.length <= 6) {
      let explicitPrefix = false
      const points = []
      let allHex = true
      for (const tok of tokens) {
        const m = tok.match(/^(?:\\u\{([0-9a-f]{2,6})\}|(?:u\+|0x)([0-9a-f]{2,6})|([0-9a-f]{4,6}))$/i)
        if (!m) {
          allHex = false
          break
        }
        if (m[1] || m[2]) explicitPrefix = true
        const cp = parseInt(m[1] || m[2] || m[3], 16)
        if (!Number.isFinite(cp) || cp < 0x80 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          allHex = false
          break
        }
        points.push(cp)
      }
      if (allHex && points.length > 0) {
        const first = points[0]
        const isLikelyEmoji =
          (first >= 0x1f000 && first <= 0x1faff) || (first >= 0x203c && first <= 0x3299)
        if (explicitPrefix || isLikelyEmoji) {
          try {
            return String.fromCodePoint(...points).slice(0, 16)
          } catch {
            // Fall through
          }
        }
      }
    }
    if (/^[a-z0-9_\s:+-]+$/i.test(trimmed)) return ''
    return trimmed.slice(0, 16)
  }

  function applyToneToCard(card, rawTone) {
    const tone = rawTone || 'neutral'
    if (BUILTIN_TONE_SET.has(tone)) {
      card.classList.add(`tone-${tone}`)
    } else {
      const hex = normalizeHexColor(tone)
      if (hex) {
        card.classList.add('tone-custom')
        card.style.setProperty('--custom-tone', hex)
      } else {
        card.classList.add('tone-neutral')
      }
    }
  }

  function createTileCard(snippet, dragOpts = {}) {
    const isConfirming = confirmingMap.has(snippet.id)
    const isConfirmingDel = snippetDeleteConfirmMap.has(snippet.id)
    const isSending = sendingSnippetIds.has(snippet.id)
    const card = document.createElement('div')
    card.dataset.snippetId = snippet.id
    card.className = `tile-card${isConfirming ? ' confirming' : ''}${isConfirmingDel ? ' confirming-delete' : ''}${isSending ? ' sending' : ''}`
    applyToneToCard(card, snippet.tone)
    card.tabIndex = 0
    const baseMode = snippet.mode === 'insert' || snippet.mode === 'copy' ? snippet.mode : 'send'
    const composeOverride = Boolean(settings.composeOnlyMode && baseMode === 'send')
    const effectiveMode = composeOverride ? 'insert' : baseMode
    const altMode = effectiveMode === 'send' ? 'insert' : 'send'
    const pinInfo = getPinnedShortcutTooltip(snippet, dragOpts.pinnedSlotMap)
    const tooltipMeta =
      `${tr('clickMeta', { mode: modeLabel(effectiveMode) })} · ${tr('shiftClickMeta', { mode: modeLabel(altMode) })}` +
      `${pinInfo ? ` · ${pinInfo}` : ''}`

    const top = document.createElement('div')
    top.className = 'tile-top'

    const title = document.createElement('div')
    title.className = 'tile-title'
    const displayLabel = snippet.icon ? `${snippet.icon} ${snippet.label}` : snippet.label
    title.textContent = isConfirming ? tr('confirmClickAgain') : displayLabel
    top.appendChild(title)

    const meta = document.createElement('div')
    meta.className = 'tile-meta'

    const pinCorner = document.createElement('div')
    pinCorner.className = 'tile-pin-corner'
    if (snippet.pinned) {
      const slotIdx = dragOpts.pinnedSlotMap?.get(snippet.id)
      if (dragOpts.showSlotBadge && typeof slotIdx === 'number') {
        const slotPill = document.createElement('span')
        slotPill.className = 'pin-slot-pill'
        const scDisplay = shortcuts?.slots?.[slotIdx]?.display || ''
        slotPill.textContent = scDisplay ? `#${slotIdx + 1} ${scDisplay}` : `#${slotIdx + 1}`
        slotPill.title = pinInfo || tr('pinnedToStatusBar')
        pinCorner.appendChild(slotPill)
      } else if (typeof slotIdx === 'number') {
        const pinNum = document.createElement('span')
        pinNum.className = 'tile-pin-num'
        pinNum.innerHTML = `${PIN_BADGE_SVG}<span class="tile-pin-digit">${slotIdx + 1}</span>`
        pinNum.title = pinInfo || tr('pinnedToStatusBar')
        pinCorner.appendChild(pinNum)
      } else {
        const pinBadge = document.createElement('span')
        pinBadge.className = 'tile-badge-ico'
        pinBadge.innerHTML = PIN_BADGE_SVG
        pinBadge.title = pinInfo || tr('pinnedToStatusBar')
        pinCorner.appendChild(pinBadge)
      }
    }

    const icons = document.createElement('div')
    icons.className = 'tile-badges'

    const modeBadge = document.createElement('span')
    modeBadge.className = `tile-badge-ico mode-${effectiveMode}${composeOverride ? ' compose-override' : ''}`
    modeBadge.innerHTML = modeIconSvg(effectiveMode)
    modeBadge.title = composeOverride ? tr('composeBadgeTitle') : modeLabel(effectiveMode)
    icons.appendChild(modeBadge)

    if (snippet.confirm) {
      const confirmBadge = document.createElement('span')
      confirmBadge.className = 'tile-badge-ico confirm-ico'
      confirmBadge.innerHTML = SHIELD_BADGE_SVG
      confirmBadge.title = tr('confirmGuardTooltip')
      icons.appendChild(confirmBadge)
    }

    meta.append(pinCorner, icons)

    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'tile-more-btn'
    moreBtn.innerHTML = MORE_ICON_SVG
    moreBtn.title = tr('cardMoreActions')
    moreBtn.setAttribute('aria-label', moreBtn.title)
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.setAttribute('aria-expanded', 'false')
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (cardMenuState.snippetId === snippet.id && cardMenuState.anchorEl === moreBtn) {
        closeCardContextMenu()
        return
      }
      openCardContextMenu(snippet, { anchorEl: moreBtn }, { cardEl: card, anchorEl: moreBtn, pinnedSlotMap: dragOpts.pinnedSlotMap })
    })
    moreBtn.addEventListener('dblclick', (e) => e.stopPropagation())

    card.append(top, meta, moreBtn)

    card.addEventListener('mouseenter', () => {
      showCardTooltip(card, snippet.text, tooltipMeta)
    })
    card.addEventListener('mouseleave', () => hideCardTooltip(true))
    card.addEventListener('mousedown', () => hideCardTooltip(false))
    card.addEventListener('dragstart', () => {
      hideCardTooltip(false)
      closeCardContextMenu()
    })
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openCardContextMenu(snippet, { x: e.clientX, y: e.clientY }, { cardEl: card, pinnedSlotMap: dragOpts.pinnedSlotMap })
    })
    card.addEventListener('click', (e) => {
      if (Date.now() < justDraggedUntil) return
      if (e.target?.closest?.('.tile-more-btn')) return
      hideCardTooltip(false)
      closeCardContextMenu()
      const modeOverride = e.shiftKey ? altMode : undefined
      void handleRunSnippet(snippet, modeOverride, card)
    })
    card.addEventListener('keydown', (e) => {
      if (e.target !== card || e.repeat || e.isComposing) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        const modeOverride = e.shiftKey ? altMode : undefined
        void handleRunSnippet(snippet, modeOverride, card)
      }
    })
    bindCardDrag(card, snippet, { draggable: Boolean(dragOpts.draggable), isTile: true, folderId: dragOpts.folderId })
    return card
  }

  function createListCard(snippet, dragOpts = {}) {
    const isConfirming = confirmingMap.has(snippet.id)
    const isConfirmingDel = snippetDeleteConfirmMap.has(snippet.id)
    const isSending = sendingSnippetIds.has(snippet.id)
    const card = document.createElement('div')
    card.dataset.snippetId = snippet.id
    card.className = `list-card${isConfirming ? ' confirming' : ''}${isConfirmingDel ? ' confirming-delete' : ''}${isSending ? ' sending' : ''}`
    applyToneToCard(card, snippet.tone)

    const top = document.createElement('div')
    top.className = 'list-top'

    const name = document.createElement('span')
    name.className = 'list-name'
    const iconPrefix = snippet.icon ? `${snippet.icon} ` : ''
    const slotIdx = dragOpts.showSlotBadge ? dragOpts.pinnedSlotMap?.get(snippet.id) : undefined
    if (typeof slotIdx === 'number') {
      const slotPill = document.createElement('span')
      slotPill.className = 'pin-slot-pill'
      const scDisplay = shortcuts?.slots?.[slotIdx]?.display || ''
      slotPill.textContent = scDisplay ? `#${slotIdx + 1} ${scDisplay}` : `#${slotIdx + 1}`
      slotPill.style.marginRight = '5px'
      name.appendChild(slotPill)
    }
    if (snippet.confirm) {
      const cIco = document.createElement('span')
      cIco.className = 'list-confirm-ico'
      cIco.innerHTML = SHIELD_BADGE_SVG
      cIco.title = tr('confirmGuardTooltip')
      name.appendChild(cIco)
    }
    name.appendChild(document.createTextNode(`${iconPrefix}${snippet.label}`))

    const actions = document.createElement('div')
    actions.className = 'list-actions'

    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.className = settings.composeOnlyMode ? 'act-chip' : 'act-chip send'
    sendBtn.textContent = isConfirming ? tr('sureShort') : tr('modeSend')
    sendBtn.title = tr('modeSendFull')
    sendBtn.addEventListener('click', () => void handleRunSnippet(snippet, 'send', sendBtn))

    const insertBtn = document.createElement('button')
    insertBtn.type = 'button'
    insertBtn.className = settings.composeOnlyMode ? 'act-chip compose-active' : 'act-chip'
    insertBtn.textContent = tr('modeInsert')
    insertBtn.title = tr('modeInsertFull')
    insertBtn.addEventListener('click', () => void handleRunSnippet(snippet, 'insert', insertBtn))

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'act-chip ico-chip'
    copyBtn.innerHTML = COPY_ICON_SVG
    copyBtn.title = tr('modeCopyFull')
    copyBtn.setAttribute('aria-label', copyBtn.title)
    copyBtn.addEventListener('click', () => void handleRunSnippet(snippet, 'copy'))

    const pinBtn = document.createElement('button')
    pinBtn.type = 'button'
    pinBtn.className = `act-chip ico-chip${snippet.pinned ? ' pin-on' : ''}`
    const listSlotIdx = dragOpts.pinnedSlotMap?.get(snippet.id)
    if (snippet.pinned && typeof listSlotIdx === 'number') {
      pinBtn.innerHTML = `${PIN_ICON_SVG}<span>${listSlotIdx + 1}</span>`
    } else {
      pinBtn.innerHTML = PIN_ICON_SVG
    }
    const listPinInfo = getPinnedShortcutTooltip(snippet, dragOpts.pinnedSlotMap)
    pinBtn.title = snippet.pinned
      ? `${listPinInfo} · ${tr('clickToUnpin')}`
      : tr('pinToBar')
    pinBtn.setAttribute('aria-label', pinBtn.title)
    pinBtn.addEventListener('click', () => void togglePin(snippet))

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'act-chip ico-chip edit-ico'
    editBtn.innerHTML = EDIT_ICON_SVG
    editBtn.title = tr('editBtn')
    editBtn.setAttribute('aria-label', editBtn.title)
    editBtn.addEventListener('click', () => openSnippetModal(snippet))

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = `act-chip ico-chip danger-ico${isConfirmingDel ? ' confirm-del' : ''}`
    if (isConfirmingDel) {
      delBtn.textContent = tr('delShortConfirm')
      delBtn.title = tr('clickAgainDelete')
    } else {
      delBtn.innerHTML = TRASH_ICON_SVG
      delBtn.title = tr('deleteBtn')
    }
    delBtn.setAttribute('aria-label', delBtn.title)
    delBtn.addEventListener('click', () => void handleDeleteSnippet(snippet))

    actions.append(sendBtn, insertBtn, editBtn, copyBtn, pinBtn, delBtn)
    top.append(name, actions)

    const preview = document.createElement('div')
    preview.className = 'list-preview'
    preview.textContent = snippet.text.replace(/\s+/g, ' ')
    const listTooltipMeta = `${modeLabel(snippet.mode)}${listPinInfo ? ` · ${listPinInfo}` : ''}`

    card.append(top, preview)
    card.addEventListener('mouseenter', () => showCardTooltip(card, snippet.text, listTooltipMeta))
    card.addEventListener('mouseleave', () => hideCardTooltip(true))
    card.addEventListener('mousedown', () => hideCardTooltip(false))
    card.addEventListener('dragstart', () => {
      hideCardTooltip(false)
      closeCardContextMenu()
    })
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openCardContextMenu(snippet, { x: e.clientX, y: e.clientY }, { cardEl: card, pinnedSlotMap: dragOpts.pinnedSlotMap })
    })
    bindCardDrag(card, snippet, { draggable: Boolean(dragOpts.draggable), isTile: false, folderId: dragOpts.folderId })
    return card
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function renderSection(
    title,
    items,
    {
      folderId = null,
      collapsible = true,
      showAdd = false,
      reorderable = false,
      folderReorderable = false,
      pinnedSlotMap = null,
      showSlotBadge = false,
      iconHtml = ''
    } = {}
  ) {
    const collapsedSet = new Set(state.ui?.collapsedFolders || [])
    const collapseKey = folderId || title
    const isCollapsed = collapsible && collapsedSet.has(collapseKey) && !els.searchInput.value.trim()

    const sec = document.createElement('section')
    sec.className = 'section-block'

    if ((reorderable || folderReorderable) && folderId && folderId !== '__pinned__') {
      sec.addEventListener('dragover', (e) => {
        if (folderReorderable && draggingFolderId) {
          if (draggingFolderId === folderId) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          const rect = sec.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          sec.classList.toggle('folder-drop-before', !isAfter)
          sec.classList.toggle('folder-drop-after', isAfter)
          return
        }
        if (!reorderable || !draggingSnippetId) return
        const dragged = state.snippets.find((s) => s.id === draggingSnippetId)
        if (!dragged) return
        const isProjectSection = folderId === '__project__'
        if (isProjectSection !== (dragged.scope === 'project')) return
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        sec.classList.add('drop-folder')
      })
      sec.addEventListener('dragleave', (e) => {
        if (!sec.contains(e.relatedTarget)) {
          sec.classList.remove('drop-folder', 'folder-drop-before', 'folder-drop-after')
        }
      })
      sec.addEventListener('drop', (e) => {
        if (folderReorderable && draggingFolderId) {
          if (draggingFolderId === folderId) return
          e.preventDefault()
          e.stopPropagation()
          const rect = sec.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          const draggedId = draggingFolderId
          draggingFolderId = null
          justDraggedUntil = Date.now() + 250
          clearDragIndicators()
          void reorderFolder(draggedId, folderId, isAfter ? 'after' : 'before')
          return
        }
        if (!reorderable || !draggingSnippetId) return
        e.preventDefault()
        const draggedId = draggingSnippetId
        draggingSnippetId = null
        justDraggedUntil = Date.now() + 250
        clearDragIndicators()
        void reorderSnippet(draggedId, null, 'after', folderId)
      })
    }

    const head = document.createElement('div')
    head.className = `folder-head${folderReorderable ? ' folder-reorderable' : ''}`

    if (folderReorderable && folderId) {
      let pointerOnAdd = false
      head.draggable = true
      head.addEventListener(
        'pointerdown',
        (e) => {
          pointerOnAdd = Boolean(e.target?.closest?.('.folder-add-mini'))
          head.draggable = !pointerOnAdd
        },
        { capture: true }
      )
      const resetHeadDrag = () => {
        if (!draggingFolderId) {
          pointerOnAdd = false
          head.draggable = true
        }
      }
      head.addEventListener('pointerup', resetHeadDrag)
      head.addEventListener('pointercancel', resetHeadDrag)
      head.addEventListener('mouseleave', resetHeadDrag)
      head.addEventListener('dragstart', (e) => {
        if (pointerOnAdd || e.target?.closest?.('.folder-add-mini')) {
          e.preventDefault()
          return
        }
        hideCardTooltip(false)
        draggingFolderId = folderId
        sec.classList.add('dragging-folder')
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', folderId)
        }
      })
      head.addEventListener('dragend', () => {
        draggingFolderId = null
        pointerOnAdd = false
        head.draggable = true
        justDraggedUntil = Date.now() + 250
        clearDragIndicators()
      })
    }

    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'folder-toggle'
    const gripHtml = folderReorderable
      ? `<span class="folder-sec-handle" title="${escapeHtml(tr('dragToReorder'))}" aria-hidden="true">` +
        '<svg width="8" height="12" viewBox="0 0 10 14" fill="currentColor">' +
        '<circle cx="3" cy="3" r="1.2"/><circle cx="7" cy="3" r="1.2"/>' +
        '<circle cx="3" cy="7" r="1.2"/><circle cx="7" cy="7" r="1.2"/>' +
        '<circle cx="3" cy="11" r="1.2"/><circle cx="7" cy="11" r="1.2"/>' +
        '</svg></span>'
      : ''
    toggle.innerHTML = `${gripHtml}<span>${collapsible ? (isCollapsed ? '▸' : '▾') : '•'}</span>${iconHtml}<span>${escapeHtml(title)}</span><span class="folder-count">${items.length}</span>`
    if (collapsible) {
      toggle.setAttribute('aria-expanded', String(!isCollapsed))
      toggle.addEventListener('click', () => {
        if (Date.now() < justDraggedUntil) return
        const nextSet = new Set(state.ui?.collapsedFolders || [])
        if (nextSet.has(collapseKey)) nextSet.delete(collapseKey)
        else nextSet.add(collapseKey)
        void saveState({
          ...state,
          ui: { ...state.ui, collapsedFolders: Array.from(nextSet) }
        })
      })
    }
    head.appendChild(toggle)

    if (showAdd && folderId) {
      const addMini = document.createElement('button')
      addMini.type = 'button'
      addMini.className = 'folder-add-mini'
      addMini.textContent = '+'
      addMini.title = tr('addToFolderTitle', { folder: title })
      addMini.addEventListener('click', () => openSnippetModal(null, folderId))
      head.appendChild(addMini)
    }

    sec.appendChild(head)

    if (!isCollapsed) {
      const viewMode = state.ui?.viewMode || 'tile'
      const container = document.createElement('div')
      container.className = viewMode === 'tile' ? 'tile-grid' : 'list-stack'
      for (const item of items) {
        const dragOpts = { draggable: reorderable, folderId, pinnedSlotMap, showSlotBadge }
        container.appendChild(viewMode === 'tile' ? createTileCard(item, dragOpts) : createListCard(item, dragOpts))
      }
      sec.appendChild(container)
    }

    return sec
  }

  function renderContent() {
    hideCardTooltip(false)
    closeCardContextMenu()
    const area = els.contentArea
    const prevScrollTop = area.scrollTop
    area.innerHTML = ''
    const visible = getVisibleSnippets()
    const searching = Boolean(els.searchInput.value.trim())

    if (visible.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = searching ? tr('emptySearch') : tr('emptyDefault')
      area.appendChild(empty)
      return
    }

    const pinnedSlotMap = getPinnedSlotMap()

    if (pinnedOnly) {
      const pinnedVisible = visible
        .filter((s) => s.pinned)
        .sort((a, b) => {
          const ia = pinnedSlotMap.has(a.id) ? pinnedSlotMap.get(a.id) : 999
          const ib = pinnedSlotMap.has(b.id) ? pinnedSlotMap.get(b.id) : 999
          return ia - ib
        })
      if (pinnedVisible.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'empty-state'
        empty.textContent = searching ? tr('emptyPinnedSearch') : tr('emptyPinnedDefault')
        area.appendChild(empty)
        return
      }
      area.appendChild(
        renderSection(tr('secPinnedHeader'), pinnedVisible, {
          folderId: '__pinned__',
          collapsible: false,
          reorderable: !searching,
          pinnedSlotMap,
          showSlotBadge: true,
          iconHtml: `<span class="inline-ico pin-ico">${PIN_BADGE_SVG}</span>`
        })
      )
      area.scrollTop = prevScrollTop
      return
    }

    const projectSnippets = visible.filter((s) => s.scope === 'project')
    if (projectSnippets.length > 0 && workspace?.projectName) {
      area.appendChild(
        renderSection(
          tr('secProjectHeader', { project: workspace.projectName }),
          projectSnippets,
          {
            folderId: '__project__',
            collapsible: true,
            reorderable: !searching,
            pinnedSlotMap,
            iconHtml: `<span class="inline-ico">${FOLDER_ICO_SVG}</span>`
          }
        )
      )
    }

    if (!searching && Boolean(state.ui?.smartTop)) {
      const topUsed = visible
        .filter((s) => (s.useCount || 0) > 0)
        .sort((a, b) => (b.useCount - a.useCount) || (b.lastUsedAt - a.lastUsedAt))
        .slice(0, 3)
      if (topUsed.length > 0) {
        area.appendChild(
          renderSection(tr('secMostUsedHeader'), topUsed, {
            folderId: '__smart_top__',
            collapsible: true,
            reorderable: false,
            pinnedSlotMap,
            iconHtml: `<span class="inline-ico flame-ico">${FLAME_ICO_SVG}</span>`
          })
        )
      }
    }

    const globalSnippets = visible.filter((s) => s.scope !== 'project')
    const canReorderFolders = !searching && state.folders.length > 1
    for (const folder of state.folders) {
      const items = globalSnippets.filter((s) => s.folderId === folder.id)
      if (searching && items.length === 0) continue
      area.appendChild(
        renderSection(folder.name, items, {
          folderId: folder.id,
          collapsible: true,
          showAdd: true,
          reorderable: !searching,
          folderReorderable: canReorderFolders,
          pinnedSlotMap
        })
      )
    }
    area.scrollTop = prevScrollTop
  }

  function render() {
    renderTargets()
    renderToolbarState()
    renderContent()
  }

  function renderFolderChips(selectedId) {
    if (!els.folderChips) return
    const validId =
      selectedId && state.folders.some((f) => f.id === selectedId)
        ? selectedId
        : state.folders[0]?.id || ''
    els.fFolder.value = validId
    const isAddOpen = !els.inlineFolderBar?.classList.contains('hidden')
    const canReorder = state.folders.length > 1
    els.folderChips.innerHTML = ''
    for (const f of state.folders) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `opt-chip${validId === f.id ? ' active' : ''}${canReorder ? ' folder-chip-draggable' : ''}`
      btn.dataset.folderId = f.id
      btn.innerHTML = `${FOLDER_ICO_SVG}<span>${escapeHtml(f.name)}</span>`
      if (canReorder) {
        btn.draggable = true
        btn.title = tr('dragToReorder')
        btn.addEventListener('dragstart', (e) => {
          draggingFolderId = f.id
          btn.classList.add('dragging')
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('application/x-qp-folder', f.id)
          }
        })
        btn.addEventListener('dragend', () => {
          draggingFolderId = null
          justDraggedUntil = Date.now() + 250
          clearDragIndicators()
        })
        btn.addEventListener('dragover', (e) => {
          if (!draggingFolderId || draggingFolderId === f.id) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          const rect = btn.getBoundingClientRect()
          const isAfter = e.clientX > rect.left + rect.width / 2
          btn.classList.toggle('drop-before', !isAfter)
          btn.classList.toggle('drop-after', isAfter)
        })
        btn.addEventListener('dragleave', (e) => {
          if (!btn.contains(e.relatedTarget)) {
            btn.classList.remove('drop-before', 'drop-after')
          }
        })
        btn.addEventListener('drop', (e) => {
          if (!draggingFolderId || draggingFolderId === f.id) return
          e.preventDefault()
          e.stopPropagation()
          const rect = btn.getBoundingClientRect()
          const isAfter = e.clientX > rect.left + rect.width / 2
          const draggedId = draggingFolderId
          draggingFolderId = null
          justDraggedUntil = Date.now() + 250
          clearDragIndicators()
          void reorderFolder(draggedId, f.id, isAfter ? 'after' : 'before')
        })
      }
      btn.addEventListener('click', () => {
        if (Date.now() < justDraggedUntil) return
        els.fFolder.value = f.id
        renderFolderChips(f.id)
      })
      els.folderChips.appendChild(btn)
    }
    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = `opt-chip add-chip${isAddOpen ? ' active' : ''}`
    addBtn.textContent = '+'
    addBtn.title = tr('addFolderBtn')
    addBtn.setAttribute('aria-label', tr('addFolderBtn'))
    addBtn.addEventListener('click', () => {
      const willOpen = els.inlineFolderBar?.classList.contains('hidden')
      els.inlineFolderBar?.classList.toggle('hidden', !willOpen)
      renderFolderChips(els.fFolder.value)
      if (willOpen && els.inlineFolderInput) {
        els.inlineFolderInput.value = ''
        els.inlineFolderInput.focus()
      }
    })
    els.folderChips.appendChild(addBtn)
  }

  async function handleAddInlineFolder() {
    if (!els.inlineFolderInput) return
    const name = els.inlineFolderInput.value.trim().slice(0, 40)
    if (!name) {
      els.inlineFolderInput.focus()
      return
    }
    const existing = state.folders.find((f) => f.name.trim().toLowerCase() === name.toLowerCase())
    if (existing) {
      els.inlineFolderInput.value = ''
      els.inlineFolderBar?.classList.add('hidden')
      renderFolderChips(existing.id)
      return
    }
    const created = {
      id: `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name
    }
    const nextFolders = [...state.folders, created]
    els.inlineFolderInput.value = ''
    els.inlineFolderBar?.classList.add('hidden')
    await saveState({ ...state, folders: nextFolders })
    renderFolderChips(created.id)
  }

  function renderScopeChips(existingProjectName = null) {
    if (!els.scopeChips) return
    const selected = els.fScope.value === 'project' ? 'project' : 'global'
    const displayProjectName = existingProjectName || workspace?.projectName || null
    const canPickProject = Boolean(displayProjectName)
    els.scopeChips.innerHTML = ''

    const opts = [
      {
        id: 'global',
        icon: GLOBE_ICO_SVG,
        label: tr('scopeGlobalChip'),
        title: tr('scopeGlobalTitle'),
        disabled: false
      },
      {
        id: 'project',
        icon: FOLDER_ICO_SVG,
        label: displayProjectName
          ? tr('scopeProjectChip', { project: displayProjectName })
          : tr('scopeProjectNoneChip'),
        title: displayProjectName
          ? tr('scopeProjectTitle', { project: displayProjectName })
          : tr('scopeProjectNoneTitle'),
        disabled: !canPickProject
      }
    ]

    for (const opt of opts) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `opt-chip${selected === opt.id ? ' active' : ''}`
      btn.innerHTML = `${opt.icon}<span>${escapeHtml(opt.label)}</span>`
      btn.title = opt.title
      btn.disabled = opt.disabled
      btn.addEventListener('click', () => {
        if (opt.disabled) return
        els.fScope.value = opt.id
        renderScopeChips(existingProjectName)
        renderPinSlotPicker()
      })
      els.scopeChips.appendChild(btn)
    }
  }

  function renderModeChips() {
    if (!els.modeChips) return
    const selected = els.fMode.value || 'send'
    els.modeChips.innerHTML = ''

    const opts = [
      {
        id: 'send',
        icon: MODE_SEND_SVG,
        label: tr('modeSendChip'),
        title: tr('modeSendFull')
      },
      {
        id: 'insert',
        icon: MODE_INSERT_SVG,
        label: tr('modeInsertChip'),
        title: tr('modeInsertFull')
      },
      {
        id: 'copy',
        icon: MODE_COPY_SVG,
        label: tr('modeCopyChip'),
        title: tr('modeCopyFull')
      }
    ]

    for (const opt of opts) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `opt-chip${selected === opt.id ? ' active' : ''}`
      btn.innerHTML = `${opt.icon}<span>${escapeHtml(opt.label)}</span>`
      btn.title = opt.title
      btn.addEventListener('click', () => {
        els.fMode.value = opt.id
        renderModeChips()
      })
      els.modeChips.appendChild(btn)
    }
  }

  function renderEmojiPresets() {
    if (!els.emojiPresets) return
    const selected = (els.fIcon?.value || '').trim()
    const customList = Array.isArray(state.ui?.customEmojis) ? state.ui.customEmojis : []
    const defaultSet = new Set(DEFAULT_EMOJI_PRESETS)
    const isAddOpen = !els.customEmojiBar?.classList.contains('hidden')

    els.emojiPresets.innerHTML = ''

    const noneBtn = document.createElement('button')
    noneBtn.type = 'button'
    noneBtn.className = `emoji-chip${selected === '' ? ' active' : ''}`
    noneBtn.textContent = tr('noneLabel')
    noneBtn.addEventListener('click', () => {
      els.fIcon.value = ''
      renderEmojiPresets()
    })
    els.emojiPresets.appendChild(noneBtn)

    for (const emoji of DEFAULT_EMOJI_PRESETS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `emoji-chip${selected === emoji ? ' active' : ''}`
      btn.textContent = emoji
      btn.addEventListener('click', () => {
        els.fIcon.value = emoji
        renderEmojiPresets()
      })
      els.emojiPresets.appendChild(btn)
    }

    const extraCustom = customList.filter((e) => !defaultSet.has(e))
    if (selected && !defaultSet.has(selected) && !extraCustom.includes(selected)) {
      extraCustom.push(selected)
    }

    for (const emoji of extraCustom) {
      const isSavedCustom = customList.includes(emoji)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `emoji-chip${selected === emoji ? ' active' : ''}`
      btn.textContent = emoji
      btn.title = isSavedCustom ? tr('customEmojiTitle') : emoji
      btn.addEventListener('click', () => {
        els.fIcon.value = emoji
        renderEmojiPresets()
      })
      if (isSavedCustom) {
        const delX = document.createElement('span')
        delX.className = 'preset-del-x'
        delX.textContent = '×'
        delX.title = tr('removePreset')
        delX.addEventListener('click', (e) => {
          e.stopPropagation()
          const next = customList.filter((x) => x !== emoji)
          if (els.fIcon.value === emoji) els.fIcon.value = ''
          void saveState({ ...state, ui: { ...state.ui, customEmojis: next } }).then(() => renderEmojiPresets())
        })
        btn.appendChild(delX)
      }
      els.emojiPresets.appendChild(btn)
    }

    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = `emoji-chip add-chip${isAddOpen ? ' active' : ''}`
    addBtn.textContent = '+'
    addBtn.title = tr('addCustomEmojiTitle')
    addBtn.addEventListener('click', () => {
      const willOpen = els.customEmojiBar.classList.contains('hidden')
      els.customEmojiBar.classList.toggle('hidden', !willOpen)
      renderEmojiPresets()
      if (willOpen) {
        els.customEmojiInput.value = ''
        updateCustomEmojiPreview()
        els.customEmojiInput.focus()
      }
    })
    els.emojiPresets.appendChild(addBtn)
  }

  function updateCustomEmojiPreview() {
    if (!els.customEmojiPreview || !els.customEmojiInput) return
    const parsed = parseEmojiInput(els.customEmojiInput.value)
    if (parsed) {
      els.customEmojiPreview.textContent = parsed
      els.customEmojiPreview.classList.add('valid')
    } else {
      els.customEmojiPreview.textContent = '?'
      els.customEmojiPreview.classList.remove('valid')
    }
  }

  async function handleAddCustomEmoji() {
    const parsed = parseEmojiInput(els.customEmojiInput.value)
    if (!parsed) {
      showToast(tr('invalidEmojiInput'), true)
      return
    }
    els.fIcon.value = parsed
    els.customEmojiInput.value = ''
    els.customEmojiBar.classList.add('hidden')
    const cur = Array.isArray(state.ui?.customEmojis) ? state.ui.customEmojis : []
    if (!DEFAULT_EMOJI_PRESETS.includes(parsed) && !cur.includes(parsed)) {
      await saveState({ ...state, ui: { ...state.ui, customEmojis: [...cur, parsed] } })
    }
    renderEmojiPresets()
  }

  function renderToneSwatches() {
    if (!els.toneSwatches) return
    const rawSelected = (els.fTone?.value || 'neutral').trim()
    const selected = BUILTIN_TONE_SET.has(rawSelected)
      ? rawSelected
      : normalizeHexColor(rawSelected) || 'neutral'
    const customList = Array.isArray(state.ui?.customColors) ? state.ui.customColors : []
    const isAddOpen = !els.customColorBar?.classList.contains('hidden')

    els.toneSwatches.innerHTML = ''

    for (const item of BUILTIN_TONES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `tone-swatch${selected === item.id ? ' active' : ''}`
      btn.title = tr(item.key)
      btn.setAttribute('aria-label', btn.title)
      const dot = document.createElement('span')
      dot.className = `tone-dot${item.id === 'neutral' ? ' neutral-dot' : ''}`
      if (item.id !== 'neutral') dot.style.background = item.color
      btn.appendChild(dot)
      btn.addEventListener('click', () => {
        els.fTone.value = item.id
        renderToneSwatches()
      })
      els.toneSwatches.appendChild(btn)
    }

    const extraColors = [...customList]
    if (!BUILTIN_TONE_SET.has(selected) && !extraColors.includes(selected)) {
      extraColors.push(selected)
    }

    for (const hex of extraColors) {
      const isSaved = customList.includes(hex)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `tone-swatch${selected === hex ? ' active' : ''}`
      btn.title = isSaved ? `${hex} · ${tr('clickXToRemove')}` : hex
      btn.setAttribute('aria-label', hex)
      const dot = document.createElement('span')
      dot.className = 'tone-dot'
      dot.style.background = hex
      btn.appendChild(dot)
      btn.addEventListener('click', () => {
        els.fTone.value = hex
        renderToneSwatches()
      })
      if (isSaved) {
        const delX = document.createElement('span')
        delX.className = 'preset-del-x'
        delX.textContent = '×'
        delX.title = tr('removeColor')
        delX.addEventListener('click', (e) => {
          e.stopPropagation()
          const next = customList.filter((x) => x !== hex)
          if (els.fTone.value === hex) els.fTone.value = 'neutral'
          void saveState({ ...state, ui: { ...state.ui, customColors: next } }).then(() => renderToneSwatches())
        })
        btn.appendChild(delX)
      }
      els.toneSwatches.appendChild(btn)
    }

    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = `tone-swatch add-swatch${isAddOpen ? ' active' : ''}`
    addBtn.textContent = '+'
    addBtn.title = tr('addCustomColorTitle')
    addBtn.setAttribute('aria-label', addBtn.title)
    addBtn.addEventListener('click', () => {
      const willOpen = els.customColorBar.classList.contains('hidden')
      els.customColorBar.classList.toggle('hidden', !willOpen)
      renderToneSwatches()
      if (willOpen) {
        const seed = !BUILTIN_TONE_SET.has(selected) ? selected : '#3B82F6'
        els.customColorPicker.value = seed
        els.customColorInput.value = seed
        els.customColorInput.focus()
        els.customColorInput.select()
      }
    })
    els.toneSwatches.appendChild(addBtn)

    if (els.customColorNote) {
      els.customColorNote.classList.toggle('hidden', BUILTIN_TONE_SET.has(selected))
    }
    updateLabelTonePreview(selected)
  }

  function updateLabelTonePreview(tone) {
    if (!els.fLabel) return
    const toneColorMap = {
      accent: 'var(--primary, #f4f4f5)',
      success: '#22c55e',
      warning: '#eab308',
      danger: 'var(--danger, #ef4444)'
    }
    const resolved =
      tone === 'neutral'
        ? null
        : toneColorMap[tone] || normalizeHexColor(tone)
    if (resolved) {
      els.fLabel.classList.add('has-tone-preview')
      els.fLabel.style.setProperty('--preview-tone', resolved)
    } else {
      els.fLabel.classList.remove('has-tone-preview')
      els.fLabel.style.removeProperty('--preview-tone')
    }
  }

  async function handleAddCustomColor() {
    const hex = normalizeHexColor(els.customColorInput.value)
    if (!hex) {
      showToast(tr('invalidHexInput'), true)
      return
    }
    els.fTone.value = hex
    els.customColorBar.classList.add('hidden')
    const cur = Array.isArray(state.ui?.customColors) ? state.ui.customColors : []
    if (!cur.includes(hex)) {
      await saveState({ ...state, ui: { ...state.ui, customColors: [...cur, hex] } })
    }
    renderToneSwatches()
  }

  let modalPinWanted = false
  let modalPinChosen = null

  function renderPinSlotPicker({ restoreFocus = false } = {}) {
    if (!els.pinSlotChips || !els.fPinPos) return

    const editingId = els.fSnippetId.value.trim()
    const existing = editingId ? state.snippets.find((s) => s.id === editingId) : null
    const targetProjectName =
      existing && existing.scope === 'project' && existing.projectName
        ? existing.projectName
        : workspace?.projectName || null
    const scope = els.fScope.value === 'project' && targetProjectName ? 'project' : 'global'
    const projName = scope === 'project' ? targetProjectName : null
    const sameScopeAsExisting =
      Boolean(existing) &&
      existing.scope === scope &&
      (scope === 'global' || existing.projectName === projName)
    const existingSlot =
      sameScopeAsExisting &&
      existing.pinned &&
      Number.isInteger(existing.pinSlot) &&
      existing.pinSlot >= 1 &&
      existing.pinSlot <= MAX_PINNED
        ? existing.pinSlot
        : null

    const occupantsBySlot = getPinOccupantsBySlot(scope, projName, editingId)
    const firstFree = findFirstFreePinSlot(scope, projName, editingId)
    const isFullForUnpinned = existingSlot === null && firstFree === null

    let selectedSlot = null
    if (modalPinWanted && !isFullForUnpinned) {
      selectedSlot = modalPinChosen ?? existingSlot ?? firstFree
    }
    els.fPinPos.value = selectedSlot !== null ? String(selectedSlot) : ''

    const sc = shortcuts || createDefaultShortcuts()
    const scDisplay = selectedSlot !== null ? sc.slots?.[selectedSlot - 1]?.display || '' : ''
    if (els.pinSlotKeyBadge) {
      if (selectedSlot !== null) {
        els.pinSlotKeyBadge.textContent = scDisplay
        els.pinSlotKeyBadge.classList.add('active')
      } else {
        const uniform = sc.uniformPinPattern
        els.pinSlotKeyBadge.textContent = uniform?.isUniform
          ? tr.isCjk
            ? uniform.displayRangeKo
            : uniform.displayRangeEn
          : ''
        els.pinSlotKeyBadge.classList.remove('active')
      }
    }

    els.pinSlotChips.innerHTML = ''
    let focusedBtn = null
    const noneBtn = document.createElement('button')
    noneBtn.type = 'button'
    noneBtn.className = `pin-slot-btn pin-none-btn${selectedSlot === null ? ' active' : ''}`
    noneBtn.textContent = tr('noneLabel')
    noneBtn.setAttribute('aria-pressed', String(selectedSlot === null))
    noneBtn.addEventListener('click', () => {
      modalPinWanted = false
      modalPinChosen = null
      renderPinSlotPicker({ restoreFocus: true })
    })
    if (selectedSlot === null) focusedBtn = noneBtn
    els.pinSlotChips.appendChild(noneBtn)

    for (let slotNum = 1; slotNum <= MAX_PINNED; slotNum++) {
      const btn = document.createElement('button')
      btn.type = 'button'
      const occupants = occupantsBySlot.get(slotNum) || []
      const occupant = occupants[0] || null
      const isCurrent = existingSlot === slotNum
      btn.className = `pin-slot-btn${selectedSlot === slotNum ? ' active' : ''}${occupant ? ' occupied' : ''}`
      btn.textContent = String(slotNum)
      btn.setAttribute('aria-pressed', String(selectedSlot === slotNum))
      if (isFullForUnpinned) {
        btn.disabled = true
        btn.title = tr('maxPinsToast', { max: MAX_PINNED })
      } else {
        const slotSc = sc.slots?.[slotNum - 1]?.display || ''
        const scPart = slotSc ? ` (${slotSc})` : ''
        if (isCurrent) {
          btn.title = tr('slotCurrentTitle', { num: slotNum, key: scPart })
        } else if (occupant) {
          if (existingSlot !== null) {
            btn.title = tr('slotSwapTitle', { num: slotNum, key: scPart, occupant: occupant.label })
          } else {
            const moveTo = findFirstFreePinSlot(occupant.scope, occupant.projectName, occupant.id, slotNum)
            btn.title = moveTo
              ? tr('slotInsertBeforeTitle', { num: slotNum, key: scPart, occupant: occupant.label, to: moveTo })
              : tr('slotAddTitle', { num: slotNum, key: scPart })
          }
        } else {
          btn.title = tr('slotAddTitle', { num: slotNum, key: scPart })
        }
        btn.addEventListener('click', () => {
          modalPinWanted = true
          modalPinChosen = slotNum
          renderPinSlotPicker({ restoreFocus: true })
        })
      }
      if (selectedSlot === slotNum) focusedBtn = btn
      els.pinSlotChips.appendChild(btn)
    }

    if (restoreFocus && focusedBtn && !focusedBtn.disabled) {
      focusedBtn.focus()
    }

    if (els.pinSlotHint) {
      if (selectedSlot === null) {
        if (isFullForUnpinned) {
          els.pinSlotHint.textContent = tr('maxPinsToast', { max: MAX_PINNED })
          els.pinSlotHint.classList.remove('hidden', 'is-change')
        } else {
          els.pinSlotHint.textContent = ''
          els.pinSlotHint.classList.add('hidden')
          els.pinSlotHint.classList.remove('is-change')
        }
      } else {
        els.pinSlotHint.classList.remove('hidden')
        const scPart = scDisplay ? ` (${scDisplay})` : ''
        const targetOccupant = (occupantsBySlot.get(selectedSlot) || [])[0] || null
        if (existingSlot === selectedSlot) {
          els.pinSlotHint.textContent = tr('slotHintKeep', { num: selectedSlot, key: scPart })
          els.pinSlotHint.classList.remove('is-change')
        } else if (targetOccupant) {
          if (existingSlot !== null) {
            els.pinSlotHint.textContent = tr('slotHintSwap', {
              occupant: targetOccupant.label,
              from: existingSlot,
              to: selectedSlot
            })
            els.pinSlotHint.classList.add('is-change')
          } else {
            const moveTo = findFirstFreePinSlot(targetOccupant.scope, targetOccupant.projectName, targetOccupant.id, selectedSlot)
            els.pinSlotHint.textContent = moveTo
              ? tr('slotHintShift', { occupant: targetOccupant.label, to: moveTo })
              : tr('slotHintAdd', { num: selectedSlot, key: scPart })
            els.pinSlotHint.classList.toggle('is-change', Boolean(moveTo))
          }
        } else {
          els.pinSlotHint.textContent = tr('slotHintAdd', { num: selectedSlot, key: scPart })
          els.pinSlotHint.classList.remove('is-change')
        }
      }
    }
  }

  let modalDeleteConfirmTimer = null

  function resetModalDeleteConfirm() {
    if (modalDeleteConfirmTimer) {
      clearTimeout(modalDeleteConfirmTimer)
      modalDeleteConfirmTimer = null
    }
    if (els.deleteSnippetBtn) {
      els.deleteSnippetBtn.textContent = tr('deleteBtn')
      els.deleteSnippetBtn.classList.remove('confirming')
    }
  }

  const app = document.querySelector('.app')
  let snippetOpener = null

  function openSnippetModal(snippet, defaultFolderId) {
    hideCardTooltip(false)
    closeCardContextMenu()
    resetModalDeleteConfirm()
    const isEdit = Boolean(snippet)
    els.snippetModalTitle.textContent = isEdit
      ? tr('editSnippetTitle')
      : tr('addSnippetTitle')
    els.fSnippetId.value = isEdit ? snippet.id : ''
    els.fLabel.value = isEdit ? snippet.label : ''
    els.fIcon.value = isEdit ? (snippet.icon || '') : ''
    els.customEmojiBar?.classList.add('hidden')
    renderEmojiPresets()
    els.fTone.value = isEdit ? (snippet.tone || 'neutral') : 'neutral'
    els.customColorBar?.classList.add('hidden')
    renderToneSwatches()
    els.fText.value = isEdit ? snippet.text : ''
    els.inlineFolderBar?.classList.add('hidden')
    renderFolderChips(isEdit ? snippet.folderId : defaultFolderId || state.folders[0]?.id)
    els.fScope.value = isEdit ? snippet.scope : 'global'
    renderScopeChips(isEdit && snippet.scope === 'project' ? snippet.projectName || null : null)
    els.fMode.value = isEdit ? snippet.mode : 'send'
    renderModeChips()
    modalPinWanted = isEdit ? Boolean(snippet.pinned) : false
    modalPinChosen = null
    els.fPinPos.value = ''
    renderPinSlotPicker()
    els.fConfirm.checked = isEdit ? Boolean(snippet.confirm) : false
    els.deleteSnippetBtn.classList.toggle('hidden', !isEdit)

    snippetOpener = document.activeElement
    app.inert = true
    els.snippetModal.classList.remove('hidden')
    els.snippetModal.querySelector('.modal-body').scrollTop = 0
    els.fLabel.focus()
  }

  function closeSnippetModal() {
    if (els.snippetModal.classList.contains('hidden')) return
    resetModalDeleteConfirm()
    els.snippetModal.classList.add('hidden')
    app.inert = false
    // Saving can replace the entire card, including the original button.
    const id = els.fSnippetId.value
    const card = id && els.contentArea.querySelector('[data-snippet-id="' + CSS.escape(id) + '"]')
    const trigger = snippetOpener?.isConnected && app.contains(snippetOpener)
      ? snippetOpener
      : card && card.querySelector('.tile-more-btn, .edit-ico')
    const target = trigger || els.addSnippetBtn
    target.focus({ preventScroll: true })
    snippetOpener = null
  }

  async function moveFolder(folderId, delta) {
    const idx = state.folders.findIndex((f) => f.id === folderId)
    const nextIdx = idx + delta
    if (idx === -1 || nextIdx < 0 || nextIdx >= state.folders.length) return
    const nextFolders = [...state.folders]
    const [moved] = nextFolders.splice(idx, 1)
    nextFolders.splice(nextIdx, 0, moved)
    await saveState({ ...state, folders: nextFolders })
    renderFolderManager()
    if (els.snippetModal && !els.snippetModal.classList.contains('hidden')) {
      renderFolderChips(els.fFolder.value)
    }
  }

  async function reorderFolder(draggedId, targetId, position) {
    if (!draggedId || !targetId || draggedId === targetId) return
    const dragged = state.folders.find((f) => f.id === draggedId)
    if (!dragged) return
    const without = state.folders.filter((f) => f.id !== draggedId)
    const targetIdx = without.findIndex((f) => f.id === targetId)
    if (targetIdx === -1) return
    const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx
    const nextFolders = [...without.slice(0, insertIdx), dragged, ...without.slice(insertIdx)]
    if (nextFolders.every((f, i) => f.id === state.folders[i]?.id)) return
    await saveState({ ...state, folders: nextFolders })
    renderFolderManager()
    if (els.snippetModal && !els.snippetModal.classList.contains('hidden')) {
      renderFolderChips(els.fFolder.value)
    }
  }

  function renderFolderManager() {
    els.folderManagerList.innerHTML = ''
    const total = state.folders.length
    const canReorder = total > 1

    state.folders.forEach((folder, idx) => {
      const row = document.createElement('div')
      row.className = 'folder-mgr-row'
      row.dataset.folderId = folder.id

      const handle = document.createElement('span')
      handle.className = `folder-drag-handle${canReorder ? '' : ' disabled'}`
      handle.innerHTML =
        '<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">' +
        '<circle cx="3" cy="3" r="1.2"/><circle cx="7" cy="3" r="1.2"/>' +
        '<circle cx="3" cy="7" r="1.2"/><circle cx="7" cy="7" r="1.2"/>' +
        '<circle cx="3" cy="11" r="1.2"/><circle cx="7" cy="11" r="1.2"/>' +
        '</svg>'
      handle.title = tr('dragToReorder')
      handle.setAttribute('aria-label', handle.title)
      if (canReorder) {
        handle.addEventListener('pointerdown', () => {
          row.draggable = true
        })
        handle.addEventListener('pointerup', () => {
          if (!draggingFolderId) row.draggable = false
        })

        row.addEventListener('dragstart', (e) => {
          if (e.target && e.target.closest && e.target.closest('input, button')) {
            e.preventDefault()
            return
          }
          draggingFolderId = folder.id
          row.classList.add('dragging')
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', folder.id)
          }
        })
        row.addEventListener('dragend', () => {
          draggingFolderId = null
          row.draggable = false
          clearDragIndicators()
        })
        row.addEventListener('dragover', (e) => {
          if (!draggingFolderId || draggingFolderId === folder.id) return
          e.preventDefault()
          e.stopPropagation()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
          const rect = row.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          row.classList.toggle('drop-before', !isAfter)
          row.classList.toggle('drop-after', isAfter)
        })
        row.addEventListener('dragleave', (e) => {
          if (!row.contains(e.relatedTarget)) {
            row.classList.remove('drop-before', 'drop-after')
          }
        })
        row.addEventListener('drop', (e) => {
          if (!draggingFolderId || draggingFolderId === folder.id) return
          e.preventDefault()
          e.stopPropagation()
          const rect = row.getBoundingClientRect()
          const isAfter = e.clientY > rect.top + rect.height / 2
          const draggedId = draggingFolderId
          draggingFolderId = null
          row.draggable = false
          clearDragIndicators()
          void reorderFolder(draggedId, folder.id, isAfter ? 'after' : 'before')
        })
      }

      const input = document.createElement('input')
      input.type = 'text'
      input.value = folder.name
      input.maxLength = 40
      input.addEventListener('pointerdown', () => {
        row.draggable = false
      })
      input.addEventListener('change', async () => {
        const currentName = state.folders.find((f) => f.id === folder.id)?.name ?? folder.name
        const nextName = input.value.trim().slice(0, 40)
        if (!nextName) {
          input.value = currentName
          return
        }
        if (nextName === currentName) return
        const nextFolders = state.folders.map((f) => (f.id === folder.id ? { ...f, name: nextName } : f))
        await saveState({ ...state, folders: nextFolders })
        if (!els.folderManagerList.contains(document.activeElement)) {
          renderFolderManager()
        }
      })

      const orderBtns = document.createElement('div')
      orderBtns.className = 'folder-order-btns'

      const upBtn = document.createElement('button')
      upBtn.type = 'button'
      upBtn.className = 'folder-move-btn'
      upBtn.textContent = '↑'
      upBtn.title = tr('moveUp')
      upBtn.setAttribute('aria-label', upBtn.title)
      upBtn.disabled = idx === 0
      upBtn.addEventListener('click', () => void moveFolder(folder.id, -1))

      const downBtn = document.createElement('button')
      downBtn.type = 'button'
      downBtn.className = 'folder-move-btn'
      downBtn.textContent = '↓'
      downBtn.title = tr('moveDown')
      downBtn.setAttribute('aria-label', downBtn.title)
      downBtn.disabled = idx === total - 1
      downBtn.addEventListener('click', () => void moveFolder(folder.id, 1))

      orderBtns.append(upBtn, downBtn)

      const isConfirmingDel = folderDeleteConfirmMap.has(folder.id)
      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'danger-btn'
      delBtn.textContent = isConfirmingDel ? tr('confirmQ') : tr('deleteBtn')
      delBtn.disabled = total <= 1
      delBtn.addEventListener('click', async () => {
        if (state.folders.length <= 1) return
        if (!folderDeleteConfirmMap.has(folder.id)) {
          const timer = setTimeout(() => {
            folderDeleteConfirmMap.delete(folder.id)
            renderFolderManager()
          }, 3000)
          folderDeleteConfirmMap.set(folder.id, timer)
          renderFolderManager()
          return
        }
        clearTimeout(folderDeleteConfirmMap.get(folder.id))
        folderDeleteConfirmMap.delete(folder.id)
        const remaining = state.folders.filter((f) => f.id !== folder.id)
        const fallbackId = remaining[0].id
        const nextSnippets = state.snippets.map((s) =>
          s.folderId === folder.id ? { ...s, folderId: fallbackId } : s
        )
        await saveState({ ...state, folders: remaining, snippets: nextSnippets })
        renderFolderManager()
      })

      row.append(handle, input, orderBtns, delBtn)
      els.folderManagerList.appendChild(row)
    })
    syncSettingsModalHeight()
  }

  let activeSettingsTab = 'general'

  function syncSettingsModalHeight() {
    if (!els.settingsModal || els.settingsModal.classList.contains('hidden')) return
    const dialog = els.settingsModal.querySelector('.settings-modal')
    const head = dialog?.querySelector('.modal-head')
    const tabs = dialog?.querySelector('.settings-tabs')
    const body = dialog?.querySelector('.settings-modal-body')
    if (!dialog || !head || !tabs || !body || !els.settingsTabPanels.length) return

    dialog.style.setProperty('--settings-modal-height', 'auto')
    for (const panel of els.settingsTabPanels) {
      panel.classList.add('hidden')
    }

    let maxPanelH = 0
    for (const panel of els.settingsTabPanels) {
      panel.classList.remove('hidden')
      const rectH = Math.ceil(panel.getBoundingClientRect().height)
      const scrollH = Math.ceil(panel.scrollHeight)
      maxPanelH = Math.max(maxPanelH, rectH, scrollH)
      panel.classList.add('hidden')
    }

    for (const panel of els.settingsTabPanels) {
      panel.classList.toggle('hidden', panel.dataset.settingsPanel !== activeSettingsTab)
    }

    const bodyStyle = getComputedStyle(body)
    const dialogStyle = getComputedStyle(dialog)
    const padY = (parseFloat(bodyStyle.paddingTop) || 0) + (parseFloat(bodyStyle.paddingBottom) || 0)
    const borderY = (parseFloat(dialogStyle.borderTopWidth) || 0) + (parseFloat(dialogStyle.borderBottomWidth) || 0)
    const headH = Math.ceil(head.getBoundingClientRect().height)
    const tabsH = Math.ceil(tabs.getBoundingClientRect().height)
    const totalH = headH + tabsH + Math.ceil(padY + borderY) + maxPanelH
    if (totalH > 0) {
      dialog.style.setProperty('--settings-modal-height', `${totalH}px`)
    }
  }

  function setSettingsTab(tabId) {
    const valid = ['general', 'folders', 'shortcuts'].includes(tabId) ? tabId : 'general'
    activeSettingsTab = valid
    for (const btn of els.settingsTabBtns) {
      const isActive = btn.dataset.settingsTab === valid
      btn.classList.toggle('active', isActive)
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false')
    }
    for (const panel of els.settingsTabPanels) {
      panel.classList.toggle('hidden', panel.dataset.settingsPanel !== valid)
    }
    const body = els.settingsModal?.querySelector('.settings-modal-body')
    if (body) body.scrollTop = 0
  }

  function openSettingsModal(tabId) {
    hideCardTooltip(false)
    closeCardContextMenu()
    if (typeof tabId === 'string') setSettingsTab(tabId)
    else setSettingsTab(activeSettingsTab)
    renderFolderManager()
    if (els.autoSelectNewTabCheck) {
      els.autoSelectNewTabCheck.checked = settings.autoSelectNewTab !== false
    }
    els.autoMultiTabCheck.checked = Boolean(settings.autoSelectRecentMultiTab)
    if (els.showStatusBarPinsCheck) {
      els.showStatusBarPinsCheck.checked = settings.showStatusBarPins !== false
    }
    els.smartTopCheck.checked = Boolean(state.ui?.smartTop)
    if (els.hoverPreviewCheck) {
      els.hoverPreviewCheck.checked = state.ui?.hoverPreview !== false
    }
    els.syncPathInput.value = settings.syncFilePath || ''
    pendingSyncConflict = null
    renderSyncUi()
    app.inert = true
    els.settingsModal.classList.remove('hidden')
    syncSettingsModalHeight()
    els.settingsModal.querySelector('[aria-selected="true"]').focus()
  }

  function closeSettingsModal() {
    if (els.settingsModal.classList.contains('hidden')) return
    els.settingsModal.classList.add('hidden')
    app.inert = false
    els.settingsBtn.focus({ preventScroll: true })
  }

  // Event bindings
  els.refreshTargetsBtn.addEventListener('click', async () => {
    try {
      const res = await req('targets.list', { forceFresh: true })
      if (res) {
        applyTargetsBundle(res, { forceFullRender: true })
        showToast(tr('refreshedTargets', { count: targets.length }))
      }
    } catch (err) {
      showToast(tr('refreshFailed', { msg: err?.message || err }), true)
    }
  })

  els.composeToggleBtn?.addEventListener('click', async () => {
    try {
      const next = !settings.composeOnlyMode
      const res = await req('settings.update', { key: 'composeOnlyMode', value: next })
      if (res?.settings) settings = res.settings
      renderTargets()
      renderContent()
      showToast(next ? tr('composeOnToast') : tr('composeOffToast'))
    } catch (err) {
      showToast(tr('updateFailed', { msg: err?.message || err }), true)
    }
  })

  els.steerToggleBtn.addEventListener('click', async () => {
    try {
      const next = !settings.steerRunningChat
      const res = await req('settings.update', { key: 'steerRunningChat', value: next })
      if (res?.settings) settings = res.settings
      renderTargets()
      showToast(next ? tr('steerOnToast') : tr('steerOffToast'))
    } catch (err) {
      showToast(tr('updateFailed', { msg: err?.message || err }), true)
    }
  })

  els.searchInput.addEventListener('input', renderContent)
  els.contentArea.addEventListener('scroll', () => {
    hideCardTooltip(false)
    closeCardContextMenu()
  }, { passive: true })

  els.viewTileBtn.addEventListener('click', () => {
    void saveState({ ...state, ui: { ...state.ui, viewMode: 'tile' } })
  })

  els.viewListBtn.addEventListener('click', () => {
    void saveState({ ...state, ui: { ...state.ui, viewMode: 'list' } })
  })

  function togglePinnedOnly() {
    pinnedOnly = !pinnedOnly
    renderToolbarState()
    renderContent()
  }

  els.pinFilterBtn?.addEventListener('click', togglePinnedOnly)
  els.pinSummary?.addEventListener('click', togglePinnedOnly)

  els.addSnippetBtn.addEventListener('click', () => openSnippetModal(null))
  els.closeSnippetModalBtn.addEventListener('click', closeSnippetModal)
  els.cancelSnippetBtn.addEventListener('click', closeSnippetModal)

  els.customEmojiInput?.addEventListener('input', updateCustomEmojiPreview)
  els.customEmojiInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      void handleAddCustomEmoji()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      els.customEmojiBar?.classList.add('hidden')
      renderEmojiPresets()
    }
  })
  els.addCustomEmojiBtn?.addEventListener('click', () => void handleAddCustomEmoji())

  els.inlineFolderInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      void handleAddInlineFolder()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      els.inlineFolderBar?.classList.add('hidden')
      renderFolderChips(els.fFolder.value)
    }
  })
  els.addInlineFolderBtn?.addEventListener('click', () => void handleAddInlineFolder())

  els.customColorPicker?.addEventListener('input', () => {
    els.customColorInput.value = els.customColorPicker.value.toUpperCase()
  })
  els.customColorInput?.addEventListener('input', () => {
    const hex = normalizeHexColor(els.customColorInput.value)
    if (hex && els.customColorPicker) els.customColorPicker.value = hex
  })
  els.customColorInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      void handleAddCustomColor()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      els.customColorBar?.classList.add('hidden')
      renderToneSwatches()
    }
  })
  els.addCustomColorBtn?.addEventListener('click', () => void handleAddCustomColor())

  document.querySelectorAll('.var-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const token = btn.getAttribute('data-var') || ''
      const ta = els.fText
      const start = ta.selectionStart ?? ta.value.length
      const end = ta.selectionEnd ?? ta.value.length
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(end)
      ta.focus()
      ta.selectionStart = ta.selectionEnd = start + token.length
    })
  })

  let snippetFormSubmitting = false

  els.snippetForm.addEventListener('submit', async (e) => {
    e.preventDefault()
    if (snippetFormSubmitting) return
    const id = els.fSnippetId.value.trim()
    const label = els.fLabel.value.trim()
    const text = els.fText.value
    if (!label || !text.trim()) return

    const rawDesiredPin = els.fPinPos ? parseInt(els.fPinPos.value, 10) : NaN
    const wantPin = Number.isInteger(rawDesiredPin) && rawDesiredPin >= 1 && rawDesiredPin <= MAX_PINNED
    const existing = state.snippets.find((s) => s.id === id)
    const targetProjectName =
      existing && existing.scope === 'project' && existing.projectName
        ? existing.projectName
        : workspace?.projectName || null
    const scope = els.fScope.value === 'project' && targetProjectName ? 'project' : 'global'
    const projectName = scope === 'project' ? targetProjectName : null
    const existingSlot =
      existing && existing.pinned && Number.isInteger(existing.pinSlot) && existing.pinSlot >= 1 && existing.pinSlot <= MAX_PINNED
        ? existing.pinSlot
        : null

    let desiredSlot = null
    let occupantSlotUpdates = new Map()
    if (wantPin) {
      const rawDesired = els.fPinPos ? parseInt(els.fPinPos.value, 10) : NaN
      const firstFree = findFirstFreePinSlot(scope, projectName, id || null)
      if (!existingSlot && firstFree === null) {
        showToast(tr('maxPinsToast', { max: MAX_PINNED }), true)
        return
      }
      desiredSlot =
        Number.isInteger(rawDesired) && rawDesired >= 1 && rawDesired <= MAX_PINNED
          ? rawDesired
          : existingSlot || firstFree

      const occupants = getPinOccupantsBySlot(scope, projectName, id || null).get(desiredSlot) || []
      if (occupants.length > 0) {
        // Relocate only displaced occupant(s) without shifting other pinned slots
        const reserved = new Set([desiredSlot])
        for (const occ of occupants) {
          let targetSlot = null
          if (existingSlot !== null && existingSlot !== desiredSlot && !reserved.has(existingSlot)) {
            const occConflicts = getPinOccupantsBySlot(occ.scope, occ.projectName, occ.id)
            const blockedByOther = (occConflicts.get(existingSlot) || []).some((s) => s.id !== existing?.id)
            if (!blockedByOther) targetSlot = existingSlot
          }
          if (targetSlot === null) {
            for (let sNum = 1; sNum <= MAX_PINNED; sNum++) {
              if (reserved.has(sNum)) continue
              const occConflicts = getPinOccupantsBySlot(occ.scope, occ.projectName, occ.id)
              const blocked = (occConflicts.get(sNum) || []).some((s) => s.id !== existing?.id)
              if (!blocked) {
                targetSlot = sNum
                break
              }
            }
          }
          if (targetSlot === null) {
            showToast(tr('maxPinsToast', { max: MAX_PINNED }), true)
            return
          }
          reserved.add(targetSlot)
          occupantSlotUpdates.set(occ.id, targetSlot)
        }
      }
    }

    const entry = {
      id: id || `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      text,
      folderId: els.fFolder.value || state.folders[0]?.id,
      scope,
      projectName,
      mode: els.fMode.value,
      pinned: wantPin,
      pinSlot: wantPin ? desiredSlot : null,
      confirm: els.fConfirm.checked,
      icon: parseEmojiInput(els.fIcon?.value || ''),
      tone: els.fTone.value || 'neutral',
      useCount: existing?.useCount || 0,
      lastUsedAt: existing?.lastUsedAt || 0
    }

    const baseSnippets = existing
      ? state.snippets.map((s) => (s.id === id ? entry : s))
      : [...state.snippets, entry]
    const nextSnippets =
      occupantSlotUpdates.size > 0
        ? baseSnippets.map((s) =>
            occupantSlotUpdates.has(s.id) ? { ...s, pinSlot: occupantSlotUpdates.get(s.id) } : s
          )
        : baseSnippets

    snippetFormSubmitting = true
    if (els.saveSnippetBtn) els.saveSnippetBtn.disabled = true
    try {
      const message = existing ? tr('snippetUpdated') : tr('snippetAdded')
      if (await saveState({ ...state, snippets: nextSnippets }, message)) closeSnippetModal()
    } finally {
      snippetFormSubmitting = false
      if (els.saveSnippetBtn) els.saveSnippetBtn.disabled = false
    }
  })

  els.deleteSnippetBtn.addEventListener('click', async () => {
    const id = els.fSnippetId.value.trim()
    if (!id) return
    if (!modalDeleteConfirmTimer) {
      els.deleteSnippetBtn.textContent = tr('confirmQ')
      els.deleteSnippetBtn.classList.add('confirming')
      modalDeleteConfirmTimer = setTimeout(() => {
        resetModalDeleteConfirm()
      }, 3000)
      return
    }
    resetModalDeleteConfirm()
    const nextSnippets = state.snippets.filter((s) => s.id !== id)
    if (await saveState({ ...state, snippets: nextSnippets }, tr('snippetDeleted'))) closeSnippetModal()
  })

  els.settingsBtn.addEventListener('click', () => openSettingsModal())
  els.closeSettingsModalBtn.addEventListener('click', closeSettingsModal)
  for (const btn of els.settingsTabBtns) {
    btn.addEventListener('click', () => {
      setSettingsTab(btn.dataset.settingsTab)
    })
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const idx = els.settingsTabBtns.indexOf(btn)
      if (idx < 0) return
      const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + els.settingsTabBtns.length) % els.settingsTabBtns.length
      const nextBtn = els.settingsTabBtns[nextIdx]
      setSettingsTab(nextBtn.dataset.settingsTab)
      nextBtn.focus()
    })
  }

  els.autoSelectNewTabCheck?.addEventListener('change', async () => {
    try {
      const next = Boolean(els.autoSelectNewTabCheck.checked)
      const res = await req('settings.update', { key: 'autoSelectNewTab', value: next })
      if (res?.settings) settings = res.settings
      showToast(next ? tr('autoNewTabOn') : tr('autoNewTabOff'))
    } catch (err) {
      showToast(tr('updateFailed', { msg: err?.message || err }), true)
    }
  })

  els.autoMultiTabCheck.addEventListener('change', async () => {
    try {
      const next = Boolean(els.autoMultiTabCheck.checked)
      const res = await req('settings.update', { key: 'autoSelectRecentMultiTab', value: next })
      if (res?.settings) settings = res.settings
      const tData = await req('targets.list').catch(() => null)
      if (tData) {
        applyTargetsBundle(tData)
      } else {
        renderTargets()
      }
      showToast(next ? tr('autoMultiTabOn') : tr('autoMultiTabOff'))
    } catch (err) {
      showToast(tr('updateFailed', { msg: err?.message || err }), true)
    }
  })

  els.showStatusBarPinsCheck?.addEventListener('change', async () => {
    try {
      const next = Boolean(els.showStatusBarPinsCheck.checked)
      const res = await req('settings.update', { key: 'showStatusBarPins', value: next })
      if (res?.settings) settings = res.settings
      renderToolbarState()
      showToast(next ? tr('statusBarPinsOn') : tr('statusBarPinsOff'))
    } catch (err) {
      showToast(tr('updateFailed', { msg: err?.message || err }), true)
    }
  })

  const handleExternalLinkClick = (e) => {
    const btn = e.target?.closest?.('[data-external-url]')
    if (!btn) return
    const url = btn.getAttribute('data-external-url')
    if (url) void openExternalUrl(url)
  }
  els.activeTabRoadmapNote?.addEventListener('click', handleExternalLinkClick)
  els.shortcutsHelpText?.addEventListener('click', handleExternalLinkClick)

  els.smartTopCheck.addEventListener('change', () => {
    const next = Boolean(els.smartTopCheck.checked)
    void saveState({ ...state, ui: { ...state.ui, smartTop: next } })
    showToast(next ? tr('smartTopOn') : tr('smartTopOff'))
  })

  els.hoverPreviewCheck?.addEventListener('change', () => {
    const next = Boolean(els.hoverPreviewCheck.checked)
    if (!next) hideCardTooltip(false)
    void saveState({ ...state, ui: { ...state.ui, hoverPreview: next } })
    showToast(next ? tr('hoverPreviewOn') : tr('hoverPreviewOff'))
  })

  els.addFolderBtn.addEventListener('click', async () => {
    const name = els.newFolderName.value.trim().slice(0, 40)
    if (!name) return
    const existing = state.folders.find((f) => f.name.trim().toLowerCase() === name.toLowerCase())
    if (existing) {
      els.newFolderName.value = ''
      els.newFolderName.focus()
      return
    }
    const nextFolders = [
      ...state.folders,
      { id: `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, name }
    ]
    els.newFolderName.value = ''
    await saveState({ ...state, folders: nextFolders })
    renderFolderManager()
  })

  els.newFolderName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      els.addFolderBtn.click()
    }
  })

  els.syncPathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      els.saveSyncPathBtn.click()
    }
  })

  async function applySyncPath(pathVal, syncStrategy = null) {
    try {
      const payload = { key: 'syncFilePath', value: pathVal }
      if (syncStrategy) payload.syncStrategy = syncStrategy
      const res = await req('settings.update', payload)
      if (res?.syncStatus) syncStatus = res.syncStatus
      if (res?.ok === false) {
        pendingSyncConflict = null
        renderSyncUi()
        showToast(tr('syncInvalidFile', { msg: res.error || 'Unknown error' }), true)
        return
      }
      if (res?.needsResolution && res.conflict) {
        pendingSyncConflict = res.conflict
        renderSyncUi()
        els.syncConflictBox?.scrollIntoView({ block: 'nearest' })
        return
      }
      pendingSyncConflict = null
      if (res?.settings) settings = res.settings
      if (res?.state) state = res.state
      els.syncPathInput.value = settings.syncFilePath || ''
      render()
      renderFolderManager()
      renderSyncUi()
      if (!pathVal || res?.syncAction === 'disabled') {
        showToast(tr('syncDisabled'))
      } else if (res?.syncAction === 'pulled') {
        showToast(tr('syncLoadedFrom', { path: res.filePath || pathVal }))
      } else if (res?.syncAction === 'connected') {
        showToast(tr('syncConnected', { path: res.filePath || pathVal }))
      } else {
        showToast(tr('syncPathSaved', { path: res?.filePath || pathVal }))
      }
    } catch (err) {
      showToast(tr('syncPathFailed', { msg: err?.message || err }), true)
    }
  }

  els.saveSyncPathBtn.addEventListener('click', () => {
    void applySyncPath(els.syncPathInput.value.trim())
  })

  els.syncConflictPullBtn?.addEventListener('click', () => {
    if (!pendingSyncConflict) return
    void applySyncPath(pendingSyncConflict.rawPath, 'pull')
  })

  els.syncConflictPushBtn?.addEventListener('click', () => {
    if (!pendingSyncConflict) return
    void applySyncPath(pendingSyncConflict.rawPath, 'push')
  })

  els.syncConflictCancelBtn?.addEventListener('click', () => {
    pendingSyncConflict = null
    els.syncPathInput.value = settings.syncFilePath || ''
    renderSyncUi()
  })

  els.syncNowBtn.addEventListener('click', async () => {
    try {
      const res = await req('sync.now')
      if (res?.syncStatus) syncStatus = res.syncStatus
      if (res?.state) {
        state = res.state
        render()
        renderFolderManager()
      }
      renderSyncUi()
      showToast(res?.message || tr('syncedDefault'), !res?.ok)
    } catch (err) {
      showToast(tr('syncFailed', { msg: err?.message || err }), true)
    }
  })

  els.exportJsonBtn.addEventListener('click', async () => {
    try {
      const json = JSON.stringify(state, null, 2) + '\n'
      if (window.orca.files?.saveAs) {
        const res = await window.orca.files.saveAs({
          suggestedName: 'orca-quick-prompts.json',
          mimeType: 'application/json',
          data: json
        })
        if (res?.status === 'saved') showToast(tr('exportSaved'))
      } else {
        showToast(tr('exportDesktopOnly'), true)
      }
    } catch (err) {
      showToast(tr('exportFailed', { msg: err?.message || err }), true)
    }
  })

  els.importJsonBtn.addEventListener('click', () => {
    els.importFileInput.value = ''
    els.importFileInput.click()
  })

  els.importFileInput.addEventListener('change', async () => {
    const file = els.importFileInput.files?.[0]
    if (!file) return
    try {
      const raw = await file.text()
      const res = await req('import.json', { raw })
      if (res?.state) state = res.state
      render()
      renderFolderManager()
      showToast(tr('importSuccess'))
    } catch (err) {
      showToast(tr('importFailed', { msg: err?.message || err }), true)
    }
  })

  const REPO_URL = 'https://github.com/yohangwak/orca-quick-prompts'

  async function openExternalUrl(url) {
    try {
      if (window.orca?.shell?.openExternal) {
        const res = await window.orca.shell.openExternal(url)
        if (res?.opened === false && res?.reason && res.reason !== 'cancelled') {
          showToast(tr('unableOpenLink'), true)
        }
        return
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url)
        showToast(tr('linkCopied', { url }))
        return
      }
      showToast(url)
    } catch (err) {
      showToast(tr('linkOpenFailed', { msg: err?.message || err }), true)
    }
  }

  els.bugReportBtn?.addEventListener('click', () => {
    void openExternalUrl(`${REPO_URL}/issues/new?template=bug_report.yml`)
  })
  els.featureRequestBtn?.addEventListener('click', () => {
    void openExternalUrl(`${REPO_URL}/issues/new?template=feature_request.yml`)
  })
  els.githubRepoBtn?.addEventListener('click', () => {
    void openExternalUrl(REPO_URL)
  })

  const CODE_BY_KEY_TOKEN = {
    Comma: 'Comma',
    Period: 'Period',
    Slash: 'Slash',
    Backslash: 'Backslash',
    Semicolon: 'Semicolon',
    Quote: 'Quote',
    Backquote: 'Backquote',
    BracketLeft: 'BracketLeft',
    BracketRight: 'BracketRight',
    Minus: 'Minus',
    Underscore: 'Minus',
    Equal: 'Equal',
    Plus: 'Equal',
    NumpadAdd: 'NumpadAdd',
    NumpadSubtract: 'NumpadSubtract',
    Space: 'Space',
    Enter: 'Enter',
    Tab: 'Tab',
    Escape: 'Escape',
    Backspace: 'Backspace',
    Delete: 'Delete',
    ArrowUp: 'ArrowUp',
    ArrowDown: 'ArrowDown',
    ArrowLeft: 'ArrowLeft',
    ArrowRight: 'ArrowRight',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Home: 'Home',
    End: 'End',
    Insert: 'Insert'
  }

  function matchesKeybindingEvent(bindingRaw, e) {
    if (typeof bindingRaw !== 'string' || !bindingRaw.trim()) return false
    const parts = bindingRaw
      .split('+')
      .map((p) => p.trim())
      .filter(Boolean)
    if (parts.length === 0) return false
    if (parts.some((p) => p.toLowerCase() === 'doubletap')) return false

    let ctrl = false
    let alt = false
    let shift = false
    let meta = false
    let keyToken = ''

    for (const part of parts) {
      const low = part.toLowerCase()
      if (low === 'mod' || low === 'cmdorctrl' || low === 'commandorcontrol') {
        if (isMac) meta = true
        else ctrl = true
      } else if (low === 'cmd' || low === 'command' || low === 'meta' || part === '⌘') {
        meta = true
      } else if (low === 'ctrl' || low === 'control' || part === '⌃') {
        ctrl = true
      } else if (low === 'alt' || low === 'option' || low === 'opt' || part === '⌥') {
        alt = true
      } else if (low === 'shift' || part === '⇧') {
        shift = true
      } else {
        keyToken = part
      }
    }
    if (!keyToken && bindingRaw.trim().endsWith('+')) keyToken = 'Plus'
    if (!keyToken) return false

    if (Boolean(e.ctrlKey) !== ctrl || Boolean(e.altKey) !== alt || Boolean(e.metaKey) !== meta) {
      return false
    }
    if (keyToken !== 'Plus' && keyToken !== 'Underscore' && Boolean(e.shiftKey) !== shift) {
      return false
    }

    const evKey = typeof e.key === 'string' ? e.key : ''
    const evCode = typeof e.code === 'string' ? e.code : ''

    if (keyToken.length === 1 && keyToken >= '0' && keyToken <= '9') {
      return evKey === keyToken || evCode === `Digit${keyToken}`
    }
    if (keyToken.length === 1 && ((keyToken >= 'A' && keyToken <= 'Z') || (keyToken >= 'a' && keyToken <= 'z'))) {
      const upper = keyToken.toUpperCase()
      return evKey.toUpperCase() === upper || evCode === `Key${upper}`
    }
    if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(keyToken)) {
      const upper = keyToken.toUpperCase()
      return evKey.toUpperCase() === upper || evCode.toUpperCase() === upper
    }
    const expectedCode = CODE_BY_KEY_TOKEN[keyToken]
    if (expectedCode && evCode === expectedCode) return true
    return evKey.toLowerCase() === keyToken.toLowerCase()
  }

  function isEditableElement(el) {
    if (!el || !(el instanceof HTMLElement)) return false
    const tag = el.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
  }

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!cardMenuState.snippetId) return
      if (e.target?.closest?.('#cardContextMenu, .tile-more-btn')) return
      closeCardContextMenu()
    },
    { capture: true }
  )
  window.addEventListener('blur', closeCardContextMenu)
  window.addEventListener('resize', () => {
    closeCardContextMenu()
    syncSettingsModalHeight()
  })

  document.addEventListener('keydown', (e) => {
    if (e.repeat && e.key === 'Enter' && e.target.closest?.('button')) {
      e.preventDefault()
      return
    }
    const isSnippetModalOpen = !els.snippetModal.classList.contains('hidden')
    const isSettingsModalOpen = !els.settingsModal.classList.contains('hidden')

    if (e.key === 'Tab' && (isSnippetModalOpen || isSettingsModalOpen)) {
      const modal = isSnippetModalOpen ? els.snippetModal : els.settingsModal
      const fields = Array.from(modal.querySelectorAll('button, input, textarea, a[href], [tabindex]'))
        .filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length)
      const first = fields[0]
      const last = fields.at(-1)
      if (!fields.includes(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault()
        const target = e.shiftKey ? last : first
        target?.focus()
      }
      return
    }

    if (e.key === 'Escape') {
      if (cardMenuState.snippetId) {
        e.preventDefault()
        closeCardContextMenu()
        return
      }
      if (isSnippetModalOpen || isSettingsModalOpen) {
        closeSnippetModal()
        closeSettingsModal()
        return
      }
      if (els.searchInput && els.searchInput.value) {
        e.preventDefault()
        els.searchInput.value = ''
        renderContent()
      }
      return
    }
    if (e.repeat || e.isComposing || cardMenuState.snippetId) return
    if (isSnippetModalOpen) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        els.snippetForm.requestSubmit()
      }
      return
    }
    if (isSettingsModalOpen) {
      return
    }
    if (isEditableElement(e.target)) return

    const sc = shortcuts || createDefaultShortcuts()
    const toggleBindings = sc.toggle?.raw || []
    if (toggleBindings.some((b) => matchesKeybindingEvent(b, e))) {
      e.preventDefault()
      e.stopPropagation()
      void req('command.run', { command: 'toggle-panel' })
      return
    }

    const insertSlots = sc.insertSlots || []
    for (let i = 0; i < insertSlots.length; i++) {
      const rawList = insertSlots[i]?.raw || []
      if (rawList.some((b) => matchesKeybindingEvent(b, e))) {
        e.preventDefault()
        e.stopPropagation()
        void req('command.run', { command: 'insert-slot', slotIndex: i })
        return
      }
    }

    const slots = sc.slots || []
    for (let i = 0; i < slots.length; i++) {
      const rawList = slots[i]?.raw || []
      if (rawList.some((b) => matchesKeybindingEvent(b, e))) {
        e.preventDefault()
        e.stopPropagation()
        void req('command.run', { command: 'run-slot', slotIndex: i })
        return
      }
    }

    const targetPrevBindings = sc.targetPrev?.raw || []
    if (targetPrevBindings.some((b) => matchesKeybindingEvent(b, e))) {
      e.preventDefault()
      e.stopPropagation()
      void req('command.run', { command: 'target-prev' })
      return
    }

    const targetNextBindings = sc.targetNext?.raw || []
    if (targetNextBindings.some((b) => matchesKeybindingEvent(b, e))) {
      e.preventDefault()
      e.stopPropagation()
      void req('command.run', { command: 'target-next' })
      return
    }

    const targetSlots = sc.targetSlots || []
    for (let i = 0; i < targetSlots.length; i++) {
      const rawList = targetSlots[i]?.raw || []
      if (rawList.some((b) => matchesKeybindingEvent(b, e))) {
        e.preventDefault()
        e.stopPropagation()
        void req('command.run', { command: 'select-target', targetIndex: i })
        return
      }
    }
  })
  function bindBackdropClose(backdropEl, onClose) {
    let startedOnBackdrop = false
    backdropEl.addEventListener('mousedown', (e) => {
      startedOnBackdrop = e.target === backdropEl
    })
    backdropEl.addEventListener('click', (e) => {
      if (startedOnBackdrop && e.target === backdropEl) onClose()
      startedOnBackdrop = false
    })
  }

  bindBackdropClose(els.snippetModal, closeSnippetModal)
  bindBackdropClose(els.settingsModal, closeSettingsModal)

  function targetsRenderSignature(payload) {
    return JSON.stringify({
      ws: payload?.workspace?.id || null,
      proj: payload?.workspace?.projectName || null,
      sel: payload?.selectedTargetKey || 'auto',
      eff: payload?.effectiveTargetKey || null,
      foc: payload?.focusedTargetKey || null,
      aa: Boolean(payload?.hostSupportsActiveAgent),
      tabs: Boolean(payload?.hostSupportsTabs),
      list: (payload?.targets || []).map((t) => [t.key, t.kind, t.title, t.agent, t.state])
    })
  }

  function applyTargetsBundle(payload, { forceFullRender = false } = {}) {
    if (!payload) return false
    lastTargetsUpdatedAt = Date.now()
    const prevProj = workspace?.projectName || null
    const nextProj = payload.workspace?.projectName || null
    const projectChanged = prevProj !== nextProj
    const prevCaps = `${hostSupportsActiveAgent}:${hostSupportsTabs}`
    const sig = targetsRenderSignature(payload)

    workspace = payload.workspace || null
    targets = payload.targets || []
    selectedTargetKey = payload.selectedTargetKey || 'auto'
    effectiveTargetKey = payload.effectiveTargetKey || null
    focusedTargetKey = payload.focusedTargetKey || null
    hostSupportsActiveAgent = Boolean(payload.hostSupportsActiveAgent)
    hostSupportsTabs = Boolean(payload.hostSupportsTabs)
    if (prevCaps !== `${hostSupportsActiveAgent}:${hostSupportsTabs}`) {
      renderRoadmapNote()
      renderShortcutHints()
    }

    if (!forceFullRender && !projectChanged && sig === lastTargetsRenderSig) {
      return false
    }
    lastTargetsRenderSig = sig
    if (forceFullRender || projectChanged) {
      render()
    } else {
      renderTargets()
    }
    return true
  }

  function maybeRefreshTargetsSoft(minAgeMs = 1500) {
    if (document.hidden || softRefreshInFlight) return
    if (Date.now() - lastTargetsUpdatedAt < minAgeMs) return
    softRefreshInFlight = true
    void req('targets.list')
      .then((res) => {
        if (res) applyTargetsBundle(res)
      })
      .catch(() => {})
      .finally(() => {
        softRefreshInFlight = false
      })
  }

  document.addEventListener('visibilitychange', () => {
    notifyVisibility()
    if (!document.hidden) maybeRefreshTargetsSoft(1000)
  })
  document.addEventListener('pointerenter', () =>
    maybeRefreshTargetsSoft(hostSupportsActiveAgent && hostSupportsTabs ? 3000 : 1500)
  )
  window.addEventListener('focus', () =>
    maybeRefreshTargetsSoft(hostSupportsActiveAgent && hostSupportsTabs ? 3000 : 1500)
  )
  window.addEventListener('pagehide', () => notifyVisibility(false))
  setInterval(() => {
    if (!computeIsVisible() || softRefreshInFlight) return
    if (draggingTargetKey || draggingSnippetId || draggingFolderId) return
    if (!els.snippetModal.classList.contains('hidden') || !els.settingsModal.classList.contains('hidden')) return
    maybeRefreshTargetsSoft(hostSupportsActiveAgent && hostSupportsTabs ? 25000 : 3500)
  }, 4000)
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => notifyVisibility()).observe(document.documentElement)
  }

  function getSmartTopOrderSig(st) {
    if (!st?.ui?.smartTop || !Array.isArray(st.snippets)) return ''
    const projName = workspace?.projectName || null
    return st.snippets
      .filter((s) => (s.useCount || 0) > 0 && (s.scope !== 'project' || (projName && s.projectName === projName)))
      .sort((a, b) => (b.useCount - a.useCount) || (b.lastUsedAt - a.lastUsedAt))
      .slice(0, 3)
      .map((s) => s.id)
      .join(',')
  }

  function syncSettingsModalControlsFromState() {
    if (els.settingsModal.classList.contains('hidden')) return
    if (els.autoSelectNewTabCheck) {
      els.autoSelectNewTabCheck.checked = settings.autoSelectNewTab !== false
    }
    if (els.autoMultiTabCheck) {
      els.autoMultiTabCheck.checked = Boolean(settings.autoSelectRecentMultiTab)
    }
    if (els.showStatusBarPinsCheck) {
      els.showStatusBarPinsCheck.checked = settings.showStatusBarPins !== false
    }
    if (els.smartTopCheck) {
      els.smartTopCheck.checked = Boolean(state.ui?.smartTop)
    }
    if (els.hoverPreviewCheck) {
      els.hoverPreviewCheck.checked = state.ui?.hoverPreview !== false
    }
    if (els.syncPathInput && document.activeElement !== els.syncPathInput && !pendingSyncConflict) {
      els.syncPathInput.value = settings.syncFilePath || ''
    }
  }

  let deferredSmartTopRenderTimer = null

  if (window.orca.plugin?.on) {
    window.orca.plugin.on('state.changed', (payload) => {
      const prevSmartSig = getSmartTopOrderSig(state)
      if (payload?.settings) settings = payload.settings
      if (payload?.syncStatus) syncStatus = payload.syncStatus
      renderSyncUi()

      if (payload?.state) {
        lastCommittedState = payload.state
        if (pendingSaveCount === 0 || payload?.syncedFromExternal) {
          state = payload.state
        } else {
          return
        }
      }

      if (payload?.usageOnly) {
        if (state.ui?.smartTop) {
          const nextSmartSig = getSmartTopOrderSig(state)
          if (nextSmartSig !== prevSmartSig) {
            clearTimeout(deferredSmartTopRenderTimer)
            deferredSmartTopRenderTimer = setTimeout(() => {
              deferredSmartTopRenderTimer = null
              if (!cardMenuState.snippetId) renderContent()
            }, 380)
          }
        }
        return
      }

      clearTimeout(deferredSmartTopRenderTimer)
      deferredSmartTopRenderTimer = null
      render()
      syncSettingsModalControlsFromState()
      if (payload?.syncedFromExternal) {
        showToast(tr('syncAutoPulled'))
      }
      if (
        !els.settingsModal.classList.contains('hidden') &&
        !els.folderManagerList.contains(document.activeElement)
      ) {
        renderFolderManager()
      }
      if (!els.snippetModal.classList.contains('hidden')) {
        renderFolderChips(els.fFolder.value)
        renderPinSlotPicker()
      }
    })
    window.orca.plugin.on('sync.status', (payload) => {
      if (payload?.syncStatus) {
        syncStatus = payload.syncStatus
        renderSyncUi()
      }
    })
    window.orca.plugin.on('targets.changed', (payload) => {
      if (payload) {
        applyTargetsBundle(payload)
      }
    })
    window.orca.plugin.on('shortcuts.changed', (payload) => {
      if (payload?.shortcuts) {
        shortcuts = payload.shortcuts
        renderShortcutHints()
        render()
      }
    })
    window.orca.plugin.on('action.sending', (payload) => {
      const id = payload?.snippetId
      if (!id) return
      const label = payload?.label || ''
      const expectedMsg = tr('sendingToast', { label })
      const prevTimer = sendingToastTimers.get(id)
      if (prevTimer) {
        clearTimeout(prevTimer)
        sendingToastTimers.delete(id)
      }
      if (payload.sending) {
        sendingSnippetIds.add(id)
        syncSendingCardClasses(id, true)
        const timer = setTimeout(() => {
          sendingToastTimers.delete(id)
          if (sendingSnippetIds.has(id)) {
            showSendingToast(id, expectedMsg)
          }
        }, 350)
        sendingToastTimers.set(id, timer)
      } else {
        sendingSnippetIds.delete(id)
        syncSendingCardClasses(id, false, { flashSuccess: Boolean(payload.ok) })
        clearSendingToastIfActive(id)
      }
    })
    window.orca.plugin.on('action.feedback', (payload) => {
      if (payload?.action === 'needs-target-selection') {
        pulseTargetPickAlert()
      }
      if (!payload?.message) return
      if (
        !payload.ok ||
        payload.action === 'copied' ||
        payload.action === 'copied-for-chat' ||
        payload.action === 'copied-for-shell-multiline' ||
        payload.action === 'target-selected' ||
        payload.action === 'already-sending' ||
        payload.action === 'recently-sent'
      ) {
        showToast(payload.message, !payload.ok)
      }
    })
  }

  if (window.orca?.on) {
    window.orca.on('theme', () => syncLocale())
  }

  async function init() {
    applyStaticI18n()
    notifyVisibility()
    try {
      const liveLocale = i18nApi.resolveLocale(window.orca?.locale || navigator.language || 'en')
      currentLocale = liveLocale
      tr = i18nApi.createTranslator(currentLocale)
      applyStaticI18n()
      const data = await req('state.get', { locale: liveLocale })
      if (data?.state) {
        state = data.state
        lastCommittedState = data.state
      }
      if (data?.settings) settings = data.settings
      if (data?.shortcuts) shortcuts = data.shortcuts
      if (data?.syncStatus) syncStatus = data.syncStatus
      if (data?.pluginVersion && els.pluginVersionBadge) {
        els.pluginVersionBadge.textContent = `v${data.pluginVersion}`
      }
      renderSyncUi()
      syncLocale(true)
    } catch (err) {
      showToast(tr('initFailed', { msg: err?.message || err }), true)
    }

    try {
      const tData = await req('targets.list')
      if (tData) {
        applyTargetsBundle(tData, { forceFullRender: true })
        syncLocale(true)
      }
    } catch {
      // Ignore target refresh errors on cold start
    }
  }

  void init()
})()
