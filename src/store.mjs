import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_SAMPLES, SUPPORTED_LOCALES, resolveLocale } from './i18n.mjs'

export const STORAGE_KEY = 'quick_prompts_data_v1'
export const MAX_PINNED_SLOTS = 8
export const DEFAULT_SYNC_FILENAME = 'orca-quick-prompts.json'

export const VALID_TONES = new Set(['neutral', 'accent', 'success', 'warning', 'danger'])
export const MAX_CUSTOM_EMOJIS = 24
export const MAX_CUSTOM_COLORS = 16

export const EMOJI_SHORTCODES = {
  rocket: '🚀',
  zap: '⚡',
  lightning: '⚡',
  check: '✅',
  white_check_mark: '✅',
  outbox: '📤',
  inbox: '📥',
  bulb: '💡',
  idea: '💡',
  mag: '🔍',
  search: '🔍',
  fire: '🔥',
  test_tube: '🧪',
  test: '🧪',
  star: '⭐',
  sparkles: '✨',
  tada: '🎉',
  party: '🎉',
  bug: '🐛',
  wrench: '🔧',
  tools: '🛠️',
  hammer: '🔨',
  gear: '⚙️',
  memo: '📝',
  pencil: '✏️',
  clipboard: '📋',
  pin: '📌',
  pushpin: '📌',
  folder: '📁',
  package: '📦',
  ship: '🚢',
  broom: '🧹',
  trash: '🗑️',
  lock: '🔒',
  unlock: '🔓',
  key: '🔑',
  shield: '🛡️',
  warning: '⚠️',
  x: '❌',
  no: '🚫',
  stop: '🛑',
  bell: '🔔',
  clock: '⏰',
  hourglass: '⏳',
  eyes: '👀',
  brain: '🧠',
  robot: '🤖',
  heart: '❤️',
  thumbsup: '👍',
  '+1': '👍',
  100: '💯',
  dart: '🎯',
  target: '🎯',
  flag: '🚩',
  bookmark: '🔖',
  link: '🔗',
  globe: '🌐',
  laptop: '💻',
  terminal: '🖥️',
  coffee: '☕',
  wave: '👋',
  pray: '🙏',
  thinking: '🤔',
  ok: '👌',
  recycle: '♻️',
  refresh: '🔄',
  arrow_up: '⬆️',
  arrow_right: '➡️',
  play: '▶️',
  pause: '⏸️',
  books: '📚',
  art: '🎨',
  crown: '👑',
  gem: '💎',
  trophy: '🏆',
  chat: '💬',
  question: '❓',
  exclamation: '❗'
}

export function normalizeHexColor(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(trimmed)) {
    const expanded = trimmed
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase()
    return `#${expanded}`
  }
  if (/^[0-9a-f]{6}$/i.test(trimmed)) {
    return `#${trimmed.toUpperCase()}`
  }
  return null
}

export function normalizeTone(raw) {
  if (typeof raw !== 'string') return 'neutral'
  const trimmed = raw.trim()
  if (VALID_TONES.has(trimmed)) return trimmed
  const hex = normalizeHexColor(trimmed)
  return hex || 'neutral'
}

export function toneToStatusBarTone(tone) {
  if (VALID_TONES.has(tone)) return tone
  const hex = normalizeHexColor(tone)
  if (!hex) return 'neutral'
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  if (s < 0.18) {
    return l >= 0.72 ? 'accent' : 'neutral'
  }
  let h = 0
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
    else if (max === g) h = ((b - r) / d + 2) * 60
    else h = ((r - g) / d + 4) * 60
  }
  if (h <= 20 || h >= 325) return 'danger'
  if (h <= 70) return 'warning'
  if (h <= 175) return 'success'
  return 'accent'
}

export function parseEmojiInput(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''

  // 1. Shortcode (:rocket: or rocket)
  const scMatch = trimmed.match(/^:?([a-z0-9_+-]+):?$/i)
  if (scMatch) {
    const mapped = EMOJI_SHORTCODES[scMatch[1].toLowerCase()]
    if (mapped) return mapped
  }

  // 2. Unicode hex codepoint sequence (U+1F680, 1F680, 0x1F680, \u{1F680}, 1F6E0 FE0F)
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
      const hexStr = m[1] || m[2] || m[3]
      const cp = parseInt(hexStr, 16)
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

  // 3. Direct emoji / non-ASCII glyph
  if (/^[a-z0-9_\s:+-]+$/i.test(trimmed)) return ''
  return trimmed.slice(0, 16)
}

export function normalizeIcon(raw) {
  return parseEmojiInput(raw)
}

export function createDefaultState(lang = 'en') {
  const now = Date.now()
  const locale = resolveLocale(lang)
  const sample = DEFAULT_SAMPLES[locale] || DEFAULT_SAMPLES.en
  return {
    version: 1,
    updatedAt: now,
    ui: {
      viewMode: 'tile',
      smartTop: false,
      hoverPreview: true,
      collapsedFolders: [],
      customEmojis: [],
      customColors: []
    },
    folders: sample.folders.map((f) => ({ id: f.id, name: f.name })),
    snippets: (() => {
      let nextPinSlot = 1
      return sample.snippets.map((s) => {
        const pinned = Boolean(s.pinned) && nextPinSlot <= MAX_PINNED_SLOTS
        const pinSlot = pinned ? nextPinSlot++ : null
        return {
          id: s.id,
          label: s.label,
          text: s.text,
          folderId: s.folderId,
          scope: 'global',
          projectName: null,
          mode: 'send',
          pinned,
          pinSlot,
          confirm: false,
          icon: '',
          tone: s.tone || 'neutral',
          useCount: 0,
          lastUsedAt: 0
        }
      })
    })()
  }
}

export function detectUntouchedSampleLocale(state) {
  if (!state || typeof state !== 'object') return null
  if (!Array.isArray(state.folders) || !Array.isArray(state.snippets)) return null
  for (const locale of SUPPORTED_LOCALES) {
    const sample = DEFAULT_SAMPLES[locale]
    if (!sample) continue
    if (state.folders.length !== sample.folders.length) continue
    if (state.snippets.length !== sample.snippets.length) continue
    const foldersMatch = sample.folders.every(
      (f, i) => state.folders[i]?.id === f.id && state.folders[i]?.name === f.name
    )
    if (!foldersMatch) continue
    let nextPinSlot = 1
    const snippetsMatch = sample.snippets.every((s, i) => {
      const cur = state.snippets[i]
      if (!cur) return false
      const expectedPinned = Boolean(s.pinned) && nextPinSlot <= MAX_PINNED_SLOTS
      const expectedPinSlot = expectedPinned ? nextPinSlot++ : null
      return (
        cur.id === s.id &&
        cur.label === s.label &&
        cur.text === s.text &&
        cur.folderId === s.folderId &&
        cur.scope === 'global' &&
        cur.projectName === null &&
        cur.mode === 'send' &&
        cur.pinned === expectedPinned &&
        cur.pinSlot === expectedPinSlot &&
        cur.confirm === false &&
        cur.icon === '' &&
        cur.tone === (s.tone || 'neutral')
      )
    })
    if (snippetsMatch) return locale
  }
  return null
}

export function reseedUntouchedState(state, targetLocale) {
  const target = resolveLocale(targetLocale)
  const matched = detectUntouchedSampleLocale(state)
  if (!matched || matched === target) return null
  const usageById = new Map(
    state.snippets.map((s) => [s.id, { useCount: s.useCount || 0, lastUsedAt: s.lastUsedAt || 0 }])
  )
  const fresh = createDefaultState(target)
  fresh.ui = state.ui ? { ...fresh.ui, ...state.ui } : fresh.ui
  fresh.snippets = fresh.snippets.map((s) => {
    const usage = usageById.get(s.id)
    return usage ? { ...s, useCount: usage.useCount, lastUsedAt: usage.lastUsedAt } : s
  })
  return fresh
}

export function normalizeState(raw, lang = 'en') {
  if (!raw || typeof raw !== 'object') {
    return createDefaultState(lang)
  }
  const parsedFolders = Array.isArray(raw.folders) && raw.folders.length > 0
    ? raw.folders
        .filter((f) => f && typeof f.id === 'string' && f.id.trim() && typeof f.name === 'string' && f.name.trim())
        .map((f) => ({ id: f.id.trim(), name: f.name.trim().slice(0, 40) }))
    : []
  const folders = parsedFolders.length > 0 ? parsedFolders : createDefaultState(lang).folders

  const folderIds = new Set(folders.map((f) => f.id))
  const fallbackFolderId = folders[0].id

  const rawSnippets = Array.isArray(raw.snippets)
    ? raw.snippets
        .filter((s) => s && typeof s.id === 'string' && typeof s.text === 'string' && s.text.trim())
        .map((s) => {
          const mode = s.mode === 'insert' || s.mode === 'copy' ? s.mode : 'send'
          const scope = s.scope === 'project' && typeof s.projectName === 'string' && s.projectName.trim()
            ? 'project'
            : 'global'
          const rawSlot = Number.isInteger(s.pinSlot) && s.pinSlot >= 1 && s.pinSlot <= MAX_PINNED_SLOTS
            ? s.pinSlot
            : null
          return {
            id: s.id.trim(),
            label: (typeof s.label === 'string' && s.label.trim() ? s.label.trim() : s.text.trim().slice(0, 20)).slice(0, 48),
            text: s.text.slice(0, 4000),
            folderId: folderIds.has(s.folderId) ? s.folderId : fallbackFolderId,
            scope,
            projectName: scope === 'project' ? s.projectName.trim().slice(0, 120) : null,
            mode,
            pinned: Boolean(s.pinned),
            pinSlot: Boolean(s.pinned) ? rawSlot : null,
            confirm: Boolean(s.confirm),
            icon: normalizeIcon(s.icon),
            tone: normalizeTone(s.tone),
            useCount: Number.isFinite(s.useCount) && s.useCount >= 0 ? Math.floor(s.useCount) : 0,
            lastUsedAt: Number.isFinite(s.lastUsedAt) && s.lastUsedAt >= 0 ? Math.floor(s.lastUsedAt) : 0
          }
        })
    : createDefaultState(lang).snippets

  // Preserve explicit pinSlot (1..8) without shifting; migrate legacy pins into lowest free slots
  const globalUsedSlots = new Set()
  const projectUsedSlots = new Map()
  const isSlotFree = (scope, projectName, slot) => {
    if (globalUsedSlots.has(slot)) return false
    if (scope === 'global') {
      for (const used of projectUsedSlots.values()) {
        if (used.has(slot)) return false
      }
      return true
    }
    const projSet = projectUsedSlots.get(projectName)
    return !projSet || !projSet.has(slot)
  }
  const claimSlot = (scope, projectName, slot) => {
    if (scope === 'global') {
      globalUsedSlots.add(slot)
      return
    }
    let projSet = projectUsedSlots.get(projectName)
    if (!projSet) {
      projSet = new Set()
      projectUsedSlots.set(projectName, projSet)
    }
    projSet.add(slot)
  }

  const assignedSlot = new Map()
  // Pass 1: honor valid explicit pinSlot
  for (const s of rawSnippets) {
    if (!s.pinned || s.pinSlot === null) continue
    if (isSlotFree(s.scope, s.projectName, s.pinSlot)) {
      claimSlot(s.scope, s.projectName, s.pinSlot)
      assignedSlot.set(s.id, s.pinSlot)
    }
  }
  // Pass 2: assign lowest free slot to legacy/conflicting pins (project first to match legacy order)
  const needsSlot = [
    ...rawSnippets.filter((s) => s.pinned && !assignedSlot.has(s.id) && s.scope === 'project'),
    ...rawSnippets.filter((s) => s.pinned && !assignedSlot.has(s.id) && s.scope === 'global')
  ]
  for (const s of needsSlot) {
    let found = null
    for (let slot = 1; slot <= MAX_PINNED_SLOTS; slot++) {
      if (isSlotFree(s.scope, s.projectName, slot)) {
        found = slot
        break
      }
    }
    if (found !== null) {
      claimSlot(s.scope, s.projectName, found)
      assignedSlot.set(s.id, found)
    }
  }

  const snippets = rawSnippets.map((s) => {
    const slot = s.pinned ? (assignedSlot.get(s.id) ?? null) : null
    return {
      ...s,
      pinned: slot !== null,
      pinSlot: slot
    }
  })

  const uiRaw = raw.ui && typeof raw.ui === 'object' ? raw.ui : {}
  const customEmojis = []
  const seenEmojis = new Set()
  if (Array.isArray(uiRaw.customEmojis)) {
    for (const item of uiRaw.customEmojis) {
      const icon = normalizeIcon(item)
      if (icon && !seenEmojis.has(icon)) {
        seenEmojis.add(icon)
        customEmojis.push(icon)
        if (customEmojis.length >= MAX_CUSTOM_EMOJIS) break
      }
    }
  }
  const customColors = []
  const seenColors = new Set()
  if (Array.isArray(uiRaw.customColors)) {
    for (const item of uiRaw.customColors) {
      const hex = normalizeHexColor(item)
      if (hex && !seenColors.has(hex)) {
        seenColors.add(hex)
        customColors.push(hex)
        if (customColors.length >= MAX_CUSTOM_COLORS) break
      }
    }
  }
  return {
    version: 1,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    ui: {
      viewMode: uiRaw.viewMode === 'list' ? 'list' : 'tile',
      smartTop: uiRaw.smartTop === true,
      hoverPreview: uiRaw.hoverPreview !== false,
      collapsedFolders: Array.isArray(uiRaw.collapsedFolders)
        ? uiRaw.collapsedFolders.filter((id) => typeof id === 'string')
        : [],
      customEmojis,
      customColors
    },
    folders,
    snippets
  }
}

function expandTildePath(raw) {
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(os.homedir(), raw.slice(2))
  }
  return path.resolve(raw)
}

export function resolveSyncPath(rawPath) {
  if (typeof rawPath !== 'string') return null
  let cleaned = rawPath.trim()
  if (!cleaned) return null
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim()
    if (!cleaned) return null
  }
  const hasTrailingSep = cleaned.endsWith('/') || cleaned.endsWith('\\')
  let resolved = expandTildePath(cleaned)
  if (process.platform !== 'win32' && /\\ /.test(cleaned) && !existsSync(resolved)) {
    const unescaped = cleaned.replace(/\\([ ~'"()&;])/g, '$1')
    const candidate = expandTildePath(unescaped)
    if (existsSync(candidate) || existsSync(path.dirname(candidate))) {
      resolved = candidate
    }
  }
  if (hasTrailingSep) {
    return path.join(resolved, DEFAULT_SYNC_FILENAME)
  }
  try {
    if (statSync(resolved).isDirectory()) {
      return path.join(resolved, DEFAULT_SYNC_FILENAME)
    }
  } catch {
    // Path does not exist yet; treat as target file path
  }
  return resolved
}

export function syncContentSignature(state) {
  if (!state || typeof state !== 'object') return ''
  const norm = normalizeState(state)
  return JSON.stringify({
    ui: norm.ui,
    folders: norm.folders,
    snippets: norm.snippets.map(({ useCount: _u, lastUsedAt: _l, ...rest }) => rest)
  })
}

export function mergeLocalUsage(incomingState, localState) {
  if (!incomingState || !localState || !Array.isArray(localState.snippets)) return incomingState
  const usageById = new Map(
    localState.snippets.map((s) => [s.id, { useCount: s.useCount || 0, lastUsedAt: s.lastUsedAt || 0 }])
  )
  return {
    ...incomingState,
    snippets: incomingState.snippets.map((s) => {
      const local = usageById.get(s.id)
      if (!local) return s
      return {
        ...s,
        useCount: Math.max(s.useCount || 0, local.useCount),
        lastUsedAt: Math.max(s.lastUsedAt || 0, local.lastUsedAt)
      }
    })
  }
}

export function validateImportedStateObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'JSON must be a Quick Prompts object' }
  }
  if (!Array.isArray(parsed.snippets)) {
    return { ok: false, error: 'Missing snippets array in Quick Prompts JSON' }
  }
  if (parsed.folders !== undefined) {
    if (!Array.isArray(parsed.folders)) {
      return { ok: false, error: 'Invalid folders field in Quick Prompts JSON' }
    }
    if (parsed.folders.length > 0) {
      const hasValidFolder = parsed.folders.some(
        (f) => f && typeof f === 'object' && typeof f.id === 'string' && f.id.trim() && typeof f.name === 'string' && f.name.trim()
      )
      if (!hasValidFolder) {
        return { ok: false, error: 'No valid folders found in Quick Prompts JSON' }
      }
    }
  }
  if (parsed.snippets.length > 0) {
    const hasValidSnippet = parsed.snippets.some(
      (s) => s && typeof s === 'object' && typeof s.id === 'string' && s.id.trim() && typeof s.text === 'string' && s.text.trim()
    )
    if (!hasValidSnippet) {
      return { ok: false, error: 'No valid snippets found in Quick Prompts JSON' }
    }
  }
  return { ok: true }
}

export function inspectSyncFile(rawPath) {
  const filePath = resolveSyncPath(rawPath)
  if (!filePath) return { status: 'empty', filePath: null }
  let stat
  try {
    stat = statSync(filePath)
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', filePath }
    }
    return { status: 'error', filePath, error: err?.message || String(err) }
  }
  let rawText
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch (err) {
    return { status: 'error', filePath, error: err?.message || String(err) }
  }
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    return { status: 'invalid', filePath, error: err?.message || String(err) }
  }
  const validation = validateImportedStateObject(parsed)
  if (!validation.ok) {
    return { status: 'invalid', filePath, error: validation.error }
  }
  const safeParsed = Number.isFinite(parsed.updatedAt) ? parsed : { ...parsed, updatedAt: 0 }
  const normalized = normalizeState(safeParsed)
  return {
    status: 'ok',
    state: normalized,
    mtimeMs: stat.mtimeMs,
    filePath,
    contentSig: syncContentSignature(normalized)
  }
}

export function readSyncFile(rawPath) {
  const res = inspectSyncFile(rawPath)
  if (res.status !== 'ok') return null
  return {
    state: res.state,
    mtimeMs: res.mtimeMs,
    filePath: res.filePath,
    contentSig: res.contentSig
  }
}

export function writeSyncFile(rawPath, state, { exclusive = false } = {}) {
  const filePath = resolveSyncPath(rawPath)
  if (!filePath) return { synced: false, filePath: null }
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify(state, null, 2) + '\n'
  if (exclusive) {
    writeFileSync(filePath, payload, { encoding: 'utf8', flag: 'wx' })
    return { synced: true, filePath, contentSig: syncContentSignature(state) }
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`)
  try {
    writeFileSync(tmpPath, payload, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore temp cleanup failure
    }
    throw err
  }
  return { synced: true, filePath, contentSig: syncContentSignature(state) }
}

export function resolvePinnedSlots(snippets, activeProjectName = null) {
  const slots = Array(MAX_PINNED_SLOTS).fill(null)
  if (!Array.isArray(snippets)) return slots
  const visible = snippets.filter(
    (s) =>
      s &&
      s.pinned &&
      (s.scope === 'global' || (activeProjectName && s.scope === 'project' && s.projectName === activeProjectName))
  )
  const unassigned = []
  for (const s of visible) {
    if (Number.isInteger(s.pinSlot) && s.pinSlot >= 1 && s.pinSlot <= MAX_PINNED_SLOTS && !slots[s.pinSlot - 1]) {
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

export function renderTemplate(text, vars) {
  return text.replace(/\{\{\s*(branch|workspace|clipboard)\s*\}\}/gi, (_match, key) => {
    const lower = key.toLowerCase()
    return vars[lower] ?? ''
  })
}
