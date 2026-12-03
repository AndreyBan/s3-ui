import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { S3Profile, S3ProfileMeta } from '../../shared/types'
import { convertTargets } from '../convert'
import * as s3 from '../s3'

export interface McpAccess {
  profileIds: readonly string[]
  uploadRoots: readonly string[]
}

export interface McpToolOptions {
  listProfiles(): S3ProfileMeta[]
  getProfile(id: string): S3Profile | null
  privateDirectory: string
}

class ToolError extends Error {}

function errorMessage(error: unknown): string {
  if (error instanceof ToolError) return error.message
  const name = error instanceof Error ? error.name : ''
  switch (name) {
    case 'AccessDenied': return 'Хранилище отклонило операцию. Проверьте права профиля.'
    case 'InvalidAccessKeyId':
    case 'SignatureDoesNotMatch': return 'Проверьте ключи доступа профиля.'
    case 'NoSuchBucket': return 'Бакет профиля не найден.'
    case 'NoSuchKey':
    case 'NotFound': return 'Объект не найден в бакете.'
    case 'ConditionalRequestConflict': return 'Конфликт записи в бакет. Повторите операцию.'
    case 'NotImplemented': return 'Хранилище не поддерживает запрошенную операцию S3.'
    default: return 'Операция не выполнена. Проверьте данные и доступность хранилища.'
  }
}

async function reply<T extends Record<string, unknown>>(action: () => T | Promise<T>): Promise<CallToolResult> {
  try {
    const data = await action()
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] }
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function openAllowedFile(path: string, checkPath: (actual: string) => void) {
  if (!isAbsolute(path)) throw new ToolError('Укажите абсолютный путь к локальному файлу.')
  const actual = await realpath(path).catch(() => {
    throw new ToolError('Локальный файл недоступен.')
  })
  checkPath(actual)
  const before = await lstat(actual)
  if (!before.isFile()) throw new ToolError('Для загрузки укажите обычный файл.')
  const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || await realpath(actual) !== actual) {
      throw new ToolError('Путь к файлу изменился. Повторите операцию.')
    }
    return { file, size: info.size, actual }
  } catch (error) {
    await file.close()
    throw error
  }
}

function asFolder(prefix: string): string {
  return prefix && !prefix.endsWith('/') ? prefix + '/' : prefix
}

export function registerTools(
  server: McpServer,
  options: McpToolOptions,
  getAccess: () => McpAccess | null,
): void {
  const profileId = z.string().min(1).describe('ID из list_profiles')
  const requireAccess = () => {
    const access = getAccess()
    if (!access) throw new ToolError('Доступ к MCP отозван. Проверьте конфигурацию Codex и настройки S3 UI.')
    return access
  }
  const requireProfileAccess = (id: string) => {
    const access = requireAccess()
    if (!access.profileIds.includes(id)) {
      throw new ToolError('Профиль недоступен через MCP. Проверьте настройки S3 UI.')
    }
    return access
  }
  const requireProfile = (id: string) => {
    requireProfileAccess(id)
    const profile = options.getProfile(id)
    if (!profile) throw new ToolError('Профиль недоступен через MCP. Проверьте настройки S3 UI.')
    return profile
  }

  server.registerTool('list_profiles', {
    description: 'Показать профили S3 UI, разрешённые для MCP. Возвращает ID, названия и бакеты.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => reply(() => {
    const { profileIds } = requireAccess()
    return {
      profiles: options.listProfiles()
        .filter(profile => profileIds.includes(profile.id))
        .map(({ id, name, bucket }) => ({ id, name, bucket })),
    }
  }))

  server.registerTool('list_objects', {
    description: 'Прочитать одну страницу папок и файлов в бакете профиля. Передайте continuationToken для следующей страницы того же префикса.',
    inputSchema: {
      profileId,
      prefix: z.string().default('').describe('Префикс папки. Пустая строка — корень бакета'),
      continuationToken: z.string().nullable().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ profileId, prefix, continuationToken }) => reply(async () =>
    ({ ...await s3.list(requireProfile(profileId), asFolder(prefix), continuationToken) }),
  ))

  server.registerTool('delete_objects', {
    description: 'Удалить файлы из бакета профиля по точным ключам. Получите ключи через list_objects. Операция может быть необратимой.',
    inputSchema: {
      profileId,
      keys: z.array(
        z.string().min(1).refine(key => !key.endsWith('/'), 'Укажите ключ файла без завершающего слеша.'),
      ).min(1).max(s3.DELETE_BATCH_SIZE).describe('Точные ключи файлов в бакете'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, ({ profileId, keys }) => reply(async () => {
    const profile = requireProfile(profileId)
    const uniqueKeys = [...new Set(keys)]
    const result = await s3.deleteObjectBatch(profile, uniqueKeys)
    const errors = (result.Errors ?? []).map(({ Key, Code }) => ({
      key: Key ?? null,
      code: Code ?? 'UnknownError',
    }))
    return { deleted: uniqueKeys.length - errors.length, errors }
  }))

  server.registerTool('upload_files', {
    description: 'Загрузить локальные файлы из разрешённых папок в бакет. Использует исходные имена и пропускает занятые ключи.',
    inputSchema: {
      profileId,
      prefix: z.string().default('').describe('Папка назначения. Пустая строка — корень бакета'),
      paths: z.array(z.string().min(1)).min(1).describe('Абсолютные пути к файлам на машине с S3 UI'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ profileId, prefix, paths }) => reply(async () => {
    const profile = requireProfile(profileId)
    const privateDirectory = await realpath(options.privateDirectory).catch(() => resolve(options.privateDirectory))
    const files: { path: string; key: string; status: 'uploaded' | 'skipped' | 'failed'; error?: string }[] = []
    const checkPath = (actual: string) => {
      const { uploadRoots } = requireProfileAccess(profileId)
      if (!uploadRoots.some(root => inside(root, actual)) || inside(privateDirectory, actual)) {
        throw new ToolError('Файл находится за пределами разрешённых папок.')
      }
    }
    for (const path of paths) {
      const key = asFolder(prefix) + basename(path)
      try {
        const { file, size, actual } = await openAllowedFile(path, checkPath)
        try {
          checkPath(actual)
          const stream = file.createReadStream({ autoClose: false })
          try {
            const created = await s3.putObjectIfMissing(profile, key, stream, size)
            files.push({ path, key, status: created ? 'uploaded' : 'skipped' })
          } finally {
            stream.destroy()
          }
        } finally {
          await file.close()
        }
      } catch (error) {
        files.push({ path, key, status: 'failed', error: errorMessage(error) })
      }
    }
    return { files }
  }))

  server.registerTool('convert_images', {
    description: 'Создать копии изображений рядом с оригиналами. Папки обходятся рекурсивно. JPEG/PNG → WebP/AVIF, WebP → AVIF/PNG. Оригиналы и существующие результаты сохраняются.',
    inputSchema: {
      profileId,
      keys: z.array(z.string().min(1)).default([]).describe('Точные ключи файлов в бакете'),
      prefixes: z.array(z.string().min(1)).default([]).describe('Папки для рекурсивной конвертации'),
      formats: z.array(z.enum(['webp', 'avif', 'png'])).min(1),
      quality: z.number().int().min(1).max(100).default(80),
      optimize: z.boolean().default(true),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ profileId, keys, prefixes, formats, quality, optimize }) => reply(async () => {
    const profile = requireProfile(profileId)
    if (!keys.length && !prefixes.length) throw new ToolError('Укажите хотя бы один ключ или префикс.')
    const errors: { key: string; error: string }[] = []
    const result = await convertTargets(
      profile,
      { keys, prefixes: [...new Set(prefixes.map(asFolder))] },
      { formats: [...new Set(formats)], quality, optimize, deleteOriginals: false },
      {
        createOnly: true,
        checkAccess: () => requireProfileAccess(profileId),
        onFailure: (key, error) => errors.push({ key, error: errorMessage(error) }),
      },
    )
    return { ...result, errors }
  }))
}
