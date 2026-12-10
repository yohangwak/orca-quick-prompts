import { existsSync, readFileSync, watch } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_TOGGLE_BINDING = 'Mod+Alt+Y'
export const DEFAULT_SLOT_BINDINGS = Array.from({ length: 8 }, (_, i) => `Ctrl+Shift+${i + 1}`)
export const DEFAULT_INSERT_SLOT_BINDINGS = Array.from({ length: 8 }, (_, i) => `Mod+Alt+Shift+${i + 1}`)
export const DEFAULT_TARGET_PREV_BINDING = 'Mod+Alt+Comma'
export const DEFAULT_TARGET_NEXT_BINDING = 'Mod+Alt+Period'
export const TARGET_DIRECT_SLOT_COUNT = 8
export const DEFAULT_TARGET_SLOT_BINDINGS = Array.from({ length: TARGET_DIRECT_SLOT_COUNT }, (_, i) => `Mod+Alt+${i + 1}`)

const KEY_DISPLAY_COMMON = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Underscore: '_',
  Equal: '=',
  Plus: '+',
  NumpadAdd: 'Num+',
  NumpadSubtract: 'Num-',
  Space: 'Space',
  Tab: 'Tab',
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Home: 'Home',
  End: 'End',
  Insert: 'Ins'
}

const KEY_DISPLAY_DARWIN = {
  ...KEY_DISPLAY_COMMON,
  Enter: '↵',
  Backspace: '⌫',
  Delete: '⌦'
}

const KEY_DISPLAY_OTHER = {
  ...KEY_DISPLAY_COMMON,
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Del'
}

export function getUserKeybindingsPath() {
  return path.join(os.homedir(), '.orca', 'keybindings.json')
}

export function getKeybindingPlatform(platform = process.platform) {
  if (platform === 'darwin') return 'darwin'
  if (platform === 'win32') return 'win32'
  return 'linux'
}

export function parseBindingString(raw, platform = process.platform) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const parts = trimmed
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)

  if (parts.length === 0) return null

  if (parts.some((p) => p.toLowerCase() === 'doubletap')) {
    const mod = parts.find((p) => p.toLowerCase() !== 'doubletap') || ''
    return { doubleTap: mod, ctrl: false, alt: false, shift: false, meta: false, key: '' }
  }

  const isMac = getKeybindingPlatform(platform) === 'darwin'
  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let key = ''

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
      key = part
    }
  }

  if (!key && trimmed.endsWith('+')) {
    key = 'Plus'
  }
  if (!key) return null

  return { doubleTap: null, ctrl, alt, shift, meta, key }
}

export function formatModifiers(parsed, platform = process.platform) {
  const isMac = getKeybindingPlatform(platform) === 'darwin'
  if (isMac) {
    let out = ''
    if (parsed.ctrl) out += '⌃'
    if (parsed.alt) out += '⌥'
    if (parsed.shift) out += '⇧'
    if (parsed.meta) out += '⌘'
    return out
  }
  const mods = []
  if (parsed.ctrl) mods.push('Ctrl')
  if (parsed.alt) mods.push('Alt')
  if (parsed.shift) mods.push('Shift')
  if (parsed.meta) mods.push('Meta')
  return mods.join('+')
}

export function formatBinding(raw, platform = process.platform) {
  const parsed = parseBindingString(raw, platform)
  if (!parsed) return typeof raw === 'string' ? raw : ''
  const isMac = getKeybindingPlatform(platform) === 'darwin'

  if (parsed.doubleTap) {
    const low = parsed.doubleTap.toLowerCase()
    if (isMac) {
      const sym =
        low === 'mod' || low === 'cmd'
          ? '⌘'
          : low === 'ctrl'
            ? '⌃'
            : low === 'alt'
              ? '⌥'
              : low === 'shift'
                ? '⇧'
                : parsed.doubleTap
      return `${sym}×2`
    }
    const label = low === 'mod' ? 'Ctrl' : parsed.doubleTap
    return `${label}×2`
  }

  const keyTable = isMac ? KEY_DISPLAY_DARWIN : KEY_DISPLAY_OTHER
  const keyDisplay = keyTable[parsed.key] || (parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key)
  const modStr = formatModifiers(parsed, platform)
  if (!modStr) return keyDisplay
  return isMac ? `${modStr}${keyDisplay}` : `${modStr}+${keyDisplay}`
}

function readOverrideArray(map, pluginKey, commandId) {
  if (!map || typeof map !== 'object') return undefined
  const exactKey = `plugin:${pluginKey}/${commandId}`
  if (Array.isArray(map[exactKey])) {
    return map[exactKey].filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  }
  // Fallback if installed under a different publisher namespace (e.g. local vs catalog)
  const suffix = `.quick-prompts/${commandId}`
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith('plugin:') && k.endsWith(suffix) && Array.isArray(v)) {
      return v.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    }
  }
  return undefined
}

function resolveCommandBindings(doc, platformKey, pluginKey, commandId, defaultBinding) {
  const platformSection = doc?.platforms?.[platformKey]
  const fromPlatform = readOverrideArray(platformSection, pluginKey, commandId)
  if (fromPlatform !== undefined) return fromPlatform

  const fromCommon = readOverrideArray(doc?.keybindings, pluginKey, commandId)
  if (fromCommon !== undefined) return fromCommon

  return defaultBinding ? [defaultBinding] : []
}

export function loadEffectiveShortcuts({
  pluginKey = 'local.quick-prompts',
  platform = process.platform,
  filePath = getUserKeybindingsPath()
} = {}) {
  const platformKey = getKeybindingPlatform(platform)
  let doc = null
  try {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') doc = parsed
    }
  } catch {
    doc = null
  }

  const toggleRaw = resolveCommandBindings(
    doc,
    platformKey,
    pluginKey,
    'toggle-panel',
    DEFAULT_TOGGLE_BINDING
  )
  const toggle = {
    raw: toggleRaw,
    display: toggleRaw[0] ? formatBinding(toggleRaw[0], platformKey) : ''
  }

  const slots = DEFAULT_SLOT_BINDINGS.map((def, i) => {
    const raw = resolveCommandBindings(doc, platformKey, pluginKey, `run-slot-${i + 1}`, def)
    return {
      slot: i + 1,
      raw,
      display: raw[0] ? formatBinding(raw[0], platformKey) : ''
    }
  })

  const insertSlots = DEFAULT_INSERT_SLOT_BINDINGS.map((def, i) => {
    const raw = resolveCommandBindings(doc, platformKey, pluginKey, `insert-slot-${i + 1}`, def)
    return {
      slot: i + 1,
      raw,
      display: raw[0] ? formatBinding(raw[0], platformKey) : ''
    }
  })

  const targetPrevRaw = resolveCommandBindings(
    doc,
    platformKey,
    pluginKey,
    'target-prev',
    DEFAULT_TARGET_PREV_BINDING
  )
  const targetPrev = {
    raw: targetPrevRaw,
    display: targetPrevRaw[0] ? formatBinding(targetPrevRaw[0], platformKey) : ''
  }

  const targetNextRaw = resolveCommandBindings(
    doc,
    platformKey,
    pluginKey,
    'target-next',
    DEFAULT_TARGET_NEXT_BINDING
  )
  const targetNext = {
    raw: targetNextRaw,
    display: targetNextRaw[0] ? formatBinding(targetNextRaw[0], platformKey) : ''
  }

  const targetSlots = DEFAULT_TARGET_SLOT_BINDINGS.map((def, i) => {
    const raw = resolveCommandBindings(doc, platformKey, pluginKey, `select-target-${i + 1}`, def)
    return {
      slot: i + 1,
      raw,
      display: raw[0] ? formatBinding(raw[0], platformKey) : ''
    }
  })

  const computeUniformPattern = (slotList) => {
    let uniformPrefix = null
    let isUniform = true
    let allUnbound = true

    for (let i = 0; i < slotList.length; i++) {
      const primary = slotList[i].raw[0]
      if (primary) allUnbound = false
      if (!isUniform) continue
      if (!primary) {
        isUniform = false
        continue
      }
      const parsed = parseBindingString(primary, platformKey)
      if (!parsed || parsed.doubleTap || parsed.key !== String(i + 1)) {
        isUniform = false
        continue
      }
      const prefix = formatModifiers(parsed, platformKey)
      if (!prefix) {
        isUniform = false
        continue
      }
      if (uniformPrefix === null) {
        uniformPrefix = prefix
      } else if (uniformPrefix !== prefix) {
        isUniform = false
      }
    }

    const isMac = platformKey === 'darwin'
    const sep = isMac ? '' : '+'
    const pattern =
      isUniform && uniformPrefix
        ? {
            isUniform: true,
            prefixDisplay: uniformPrefix,
            displayRangeEn: `${uniformPrefix}${sep}1–8`,
            displayRangeKo: `${uniformPrefix}${sep}1~8`,
            displayFirst: `${uniformPrefix}${sep}1`,
            displayLast: `${uniformPrefix}${sep}8`
          }
        : {
            isUniform: false,
            prefixDisplay: '',
            displayRangeEn: '',
            displayRangeKo: '',
            displayFirst: '',
            displayLast: ''
          }
    return { pattern, allUnbound }
  }

  const { pattern: uniformPinPattern, allUnbound: allSlotsUnbound } = computeUniformPattern(slots)
  const { pattern: uniformInsertPattern, allUnbound: allInsertSlotsUnbound } = computeUniformPattern(insertSlots)
  const { pattern: uniformTargetPattern, allUnbound: allTargetSlotsUnbound } = computeUniformPattern(targetSlots)

  return {
    platform: platformKey,
    toggle,
    slots,
    insertSlots,
    targetPrev,
    targetNext,
    targetSlots,
    uniformPinPattern,
    uniformInsertPattern,
    uniformTargetPattern,
    allSlotsUnbound,
    allInsertSlotsUnbound,
    allTargetSlotsUnbound
  }
}

export function watchUserKeybindings(onChange, { filePath = getUserKeybindingsPath(), debounceMs = 150 } = {}) {
  const dir = path.dirname(filePath)
  const targetName = path.basename(filePath)
  let watcher = null
  let timer = null

  try {
    if (existsSync(dir)) {
      watcher = watch(dir, (_eventType, filename) => {
        if (filename && String(filename) !== targetName) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          onChange()
        }, debounceMs)
      })
      watcher.on('error', () => {
        // Ignore watch errors
      })
    }
  } catch {
    watcher = null
  }

  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // Ignore
      }
      watcher = null
    }
  }
}
