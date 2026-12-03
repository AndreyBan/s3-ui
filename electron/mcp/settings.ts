import { app, clipboard, safeStorage } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { McpSettingsInput, McpStatus } from '../../shared/types'
import { getFullProfile, listProfiles } from '../store'
import { MCP_URL, startMcpServer } from './server'

const inputSchema = z.object({
  enabled: z.boolean(),
  profileIds: z.array(z.string()),
  uploadRoots: z.array(z.string()),
})
const storedSchema = inputSchema.extend({
  token: z.object({ encrypted: z.boolean(), value: z.string() }).optional(),
})

interface Settings extends McpSettingsInput {
  token: string
}

let settings: Settings = { enabled: false, profileIds: [], uploadRoots: [], token: '' }
let listener: Awaited<ReturnType<typeof startMcpServer>> | undefined
let serverError: string | undefined
let updates: Promise<unknown> = Promise.resolve()
let shuttingDown = false

function serialize<T>(update: () => Promise<T>): Promise<T> {
  const operation = updates.then(update)
  updates = operation.catch(() => {})
  return operation
}

function settingsPath(): string {
  return join(app.getPath('userData'), 'mcp.json')
}

async function readSettings(): Promise<Settings> {
  const contents = await readFile(settingsPath(), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (contents === null) return settings

  const { token, ...input } = storedSchema.parse(JSON.parse(contents))
  return {
    ...input,
    token: token?.encrypted
      ? safeStorage.decryptString(Buffer.from(token.value, 'base64'))
      : token?.value ?? '',
  }
}

async function writeSettings(next: Settings): Promise<void> {
  const { token, ...input } = next
  const encrypted = Boolean(token) && safeStorage.isEncryptionAvailable()
  const data = {
    ...input,
    token: token ? { encrypted, value: encrypted ? safeStorage.encryptString(token).toString('base64') : token } : undefined,
  }
  const path = settingsPath()
  const temporary = path + '.' + randomUUID()
  await mkdir(app.getPath('userData'), { recursive: true })
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

function newToken(): string {
  return randomBytes(32).toString('base64url')
}

async function syncListener(): Promise<void> {
  serverError = undefined
  if (settings.enabled && settings.token && !shuttingDown) {
    if (listener) return
    try {
      listener = await startMcpServer({
        getAccess: () => settings.enabled && !shuttingDown ? settings : { ...settings, token: '' },
        listProfiles,
        getProfile: getFullProfile,
        privateDirectory: app.getPath('userData'),
      })
      if (shuttingDown) stopMcp()
    } catch (error) {
      serverError = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? 'Порт 32110 занят. Освободите его и повторите запуск MCP.'
        : 'Не удалось запустить локальный MCP-сервер.'
    }
  } else if (listener) {
    const current = listener
    listener = undefined
    void current.close()
  }
}

export function initializeMcp(): Promise<void> {
  return serialize(async () => {
    try {
      settings = await readSettings()
      if (settings.enabled && !settings.token) throw new Error('Missing MCP token')
      await syncListener()
    } catch {
      serverError = 'Не удалось прочитать настройки MCP или расшифровать токен.'
    }
  })
}

export function stopMcp(): void {
  shuttingDown = true
  const current = listener
  listener = undefined
  void current?.close()
}

export async function getMcpStatus(): Promise<McpStatus> {
  await updates
  const { enabled, profileIds, uploadRoots } = settings
  const knownIds = new Set(listProfiles().map(profile => profile.id))
  return {
    enabled,
    profileIds: profileIds.filter(id => knownIds.has(id)),
    uploadRoots,
    running: Boolean(listener),
    url: MCP_URL,
    error: serverError,
  }
}

export async function saveMcpSettings(input: McpSettingsInput): Promise<McpStatus> {
  await serialize(async () => {
    const parsed = inputSchema.parse(input)
    const knownIds = new Set(listProfiles().map(profile => profile.id))
    const uploadRoots = await Promise.all(parsed.uploadRoots.map(async path => {
      // Existing roots can still be removed, or the server stopped, when a drive is disconnected.
      if (settings.uploadRoots.includes(path)) return path
      if (!isAbsolute(path)) throw new Error('Выберите абсолютный путь к папке.')
      const actual = await realpath(path)
      if (!(await stat(actual)).isDirectory()) throw new Error('Выбранный путь должен вести к папке.')
      return actual
    }))
    const next = {
      enabled: parsed.enabled,
      profileIds: [...new Set(parsed.profileIds.filter(id => knownIds.has(id)))],
      uploadRoots: [...new Set(uploadRoots)],
      token: settings.token || (parsed.enabled ? newToken() : ''),
    }
    await writeSettings(next)
    settings = next
    await syncListener()
  })
  return getMcpStatus()
}

async function replaceToken(): Promise<void> {
  const next = { ...settings, token: newToken() }
  await writeSettings(next)
  settings = next
}

export function rotateMcpToken(): Promise<void> {
  return serialize(replaceToken)
}

export function copyMcpConfig(): Promise<void> {
  return serialize(async () => {
    if (!settings.token) await replaceToken()
    clipboard.writeText([
      '[mcp_servers.s3_ui]',
      `url = "${MCP_URL}"`,
      `http_headers = { Authorization = "Bearer ${settings.token}" }`,
      'tool_timeout_sec = 300',
    ].join('\n'))
  })
}
