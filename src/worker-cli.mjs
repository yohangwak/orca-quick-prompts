import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let cachedOrcaBin = null

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function runExecFile(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const baseEnv =
      process.platform === 'darwin'
        ? { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8', LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' }
        : { ...process.env }
    const child = execFile(
      bin,
      args,
      {
        timeout: options.timeoutMs ?? 12000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...baseEnv, ...(options.env || {}) }
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout
          error.stderr = stderr
          reject(error)
          return
        }
        resolve({ stdout, stderr })
      }
    )
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin)
    }
  })
}

export function resolveRunningAppOrcaCliCandidates(
  execPath = process.execPath,
  platform = process.platform,
  env = process.env
) {
  const candidates = []
  const resourcesPath =
    typeof env?.ORCA_APP_RESOURCES_PATH === 'string' ? env.ORCA_APP_RESOURCES_PATH.trim() : ''
  if (resourcesPath) {
    if (platform === 'win32') {
      candidates.push(path.join(resourcesPath, 'bin', 'orca.exe'))
    } else if (platform === 'linux') {
      candidates.push(
        path.join(resourcesPath, 'bin', 'orca-ide'),
        path.join(resourcesPath, 'bin', 'orca')
      )
    } else {
      candidates.push(path.join(resourcesPath, 'bin', 'orca'))
    }
  }
  if (typeof execPath === 'string' && execPath) {
    if (platform === 'darwin') {
      const appMatch = execPath.match(/^(.+?\.app)\/Contents\//)
      if (appMatch) {
        candidates.push(path.join(appMatch[1], 'Contents/Resources/bin/orca'))
      }
    } else {
      const execDir = path.dirname(execPath)
      if (platform === 'win32') {
        candidates.push(path.join(execDir, 'resources', 'bin', 'orca.exe'))
      } else {
        candidates.push(
          path.join(execDir, 'resources', 'bin', 'orca-ide'),
          path.join(execDir, 'resources', 'bin', 'orca')
        )
      }
    }
  }
  return candidates
}

export async function findOrcaBin() {
  if (cachedOrcaBin && isExecutable(cachedOrcaBin)) {
    return cachedOrcaBin
  }
  const candidates = []
  if (process.env.ORCA_CLI_BIN) candidates.push(process.env.ORCA_CLI_BIN)
  if (process.env.ORCA_CLI_COMMAND) candidates.push(process.env.ORCA_CLI_COMMAND)
  candidates.push(...resolveRunningAppOrcaCliCandidates())

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca Custom.app/Contents/Resources/bin/orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      path.join(os.homedir(), 'Applications/Orca Custom.app/Contents/Resources/bin/orca'),
      path.join(os.homedir(), 'Applications/Orca.app/Contents/Resources/bin/orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    )
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'))
    }
  } else {
    candidates.push('/usr/local/bin/orca-ide', '/usr/bin/orca-ide', '/usr/local/bin/orca')
  }

  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) {
      cachedOrcaBin = candidate
      return candidate
    }
  }

  const lookup = process.platform === 'win32' ? 'where' : 'which'
  const pathNames = process.platform === 'linux' ? ['orca-ide'] : ['orca']
  for (const binName of pathNames) {
    try {
      const { stdout } = await runExecFile(lookup, [binName], { timeoutMs: 3000 })
      const first = stdout.trim().split(/\r?\n/)[0]
      if (first && isExecutable(first)) {
        cachedOrcaBin = first
        return first
      }
    } catch {
      // Try next binary name
    }
  }

  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

function sanitizeExecError(error) {
  if (error?.killed || error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') {
    return Object.assign(new Error('Orca CLI timed out'), { code: 'ETIMEDOUT' })
  }
  if (error?.code === 'ENOENT') {
    return Object.assign(new Error('Orca CLI binary not found'), { code: 'ENOENT' })
  }
  const stderrLine =
    typeof error?.stderr === 'string'
      ? error.stderr
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || ''
      : ''
  const exitPart =
    typeof error?.code === 'number'
      ? `exit ${error.code}`
      : typeof error?.code === 'string' && error.code
        ? error.code
        : 'failed'
  const detail = stderrLine ? stderrLine.slice(0, 240) : `Orca CLI ${exitPart}`
  return Object.assign(new Error(detail), {
    code: error?.code ?? 'CLI_ERROR'
  })
}

export function parseJsonOutput(rawText) {
  if (typeof rawText !== 'string') return null
  const text = rawText.trim()
  if (!text || (!text.startsWith('{') && !text.startsWith('['))) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export async function runOrcaJson(args, timeoutMs = 10000) {
  const bin = await findOrcaBin()
  try {
    const { stdout } = await runExecFile(bin, [...args, '--json'], { timeoutMs })
    const text = stdout.trim()
    if (!text) return null
    return JSON.parse(text)
  } catch (error) {
    // Orca CLI exits 1 when returning structured JSON errors (`{ ok: false, error: ... }`)
    // or structured rejections (`result.send.accepted === false`, `result.status === 'refused'`).
    const parsed = parseJsonOutput(error?.stdout)
    if (parsed && !Array.isArray(parsed)) {
      if (
        parsed.ok === false ||
        parsed.result?.send?.accepted === false ||
        parsed.result?.status === 'refused'
      ) {
        return parsed
      }
      return {
        ...parsed,
        ok: false,
        error: parsed.error || { code: 'CLI_EXIT_NONZERO', message: sanitizeExecError(error).message }
      }
    }
    throw sanitizeExecError(error)
  }
}

export async function runOrca(args, timeoutMs = 10000) {
  const bin = await findOrcaBin()
  try {
    return await runExecFile(bin, args, { timeoutMs })
  } catch (error) {
    throw sanitizeExecError(error)
  }
}

export async function readClipboardText() {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await runExecFile('pbpaste', [], { timeoutMs: 3000 })
      return stdout
    }
    if (process.platform === 'win32') {
      const { stdout } = await runExecFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-Clipboard -Raw'
        ],
        { timeoutMs: 4000 }
      )
      return stdout
    }
    for (const [bin, args] of [
      ['wl-paste', ['--no-newline']],
      ['xclip', ['-o', '-selection', 'clipboard']],
      ['xsel', ['--clipboard', '--output']]
    ]) {
      try {
        const { stdout } = await runExecFile(bin, args, { timeoutMs: 2500 })
        return stdout
      } catch {
        continue
      }
    }
  } catch {
    // Ignore clipboard read error
  }
  return ''
}

export async function writeClipboardText(text) {
  if (process.platform === 'darwin') {
    await runExecFile('pbcopy', [], { stdin: text, timeoutMs: 3000 })
    return true
  }
  if (process.platform === 'win32') {
    await runExecFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); $text = [Console]::In.ReadToEnd(); Set-Clipboard -Value $text'
      ],
      { stdin: text, timeoutMs: 4000 }
    )
    return true
  }
  for (const [bin, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ]) {
    try {
      await runExecFile(bin, args, { stdin: text, timeoutMs: 2500 })
      return true
    } catch {
      continue
    }
  }
  return false
}
