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

export async function findOrcaBin() {
  if (cachedOrcaBin && isExecutable(cachedOrcaBin)) {
    return cachedOrcaBin
  }
  const candidates = []
  if (process.env.ORCA_CLI_BIN) candidates.push(process.env.ORCA_CLI_BIN)

  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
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
    candidates.push('/usr/local/bin/orca', '/usr/bin/orca')
  }

  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) {
      cachedOrcaBin = candidate
      return candidate
    }
  }

  try {
    const lookup = process.platform === 'win32' ? 'where' : 'which'
    const { stdout } = await runExecFile(lookup, ['orca'], { timeoutMs: 3000 })
    const first = stdout.trim().split(/\r?\n/)[0]
    if (first && isExecutable(first)) {
      cachedOrcaBin = first
      return first
    }
  } catch {
    // Fallback to plain command name
  }

  return 'orca'
}

export async function runOrcaJson(args, timeoutMs = 10000) {
  const bin = await findOrcaBin()
  const { stdout } = await runExecFile(bin, [...args, '--json'], { timeoutMs })
  const text = stdout.trim()
  if (!text) return null
  return JSON.parse(text)
}

export async function runOrca(args, timeoutMs = 10000) {
  const bin = await findOrcaBin()
  return runExecFile(bin, args, { timeoutMs })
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
