import sharp from 'sharp'
import { extname } from 'node:path'
import type {
  ImageConvertOptions,
  ImageConvertResult,
  ImageConvertTargets,
  ImageFormat,
  ProgressEvent,
  S3Profile,
} from '../shared/types'
import * as s3 from './s3'

// Какие целевые форматы допустимы для каждого исходного расширения.
const CONVERSIONS: Record<string, ImageFormat[]> = {
  '.jpg': ['webp', 'avif'],
  '.jpeg': ['webp', 'avif'],
  '.png': ['webp', 'avif'],
  '.webp': ['avif', 'png'],
}

/** Заменить расширение ключа на целевое (напр. a/b/pic.jpg → a/b/pic.webp). */
function targetKey(key: string, format: ImageFormat): string {
  const ext = extname(key)
  const base = ext ? key.slice(0, -ext.length) : key
  return `${base}.${format}`
}

/** Кодирует изображение в целевой формат. PNG — без потерь, quality к нему не применяется. */
function encode(input: Buffer, format: ImageFormat, quality: number, optimize: boolean): Promise<Buffer> {
  const img = sharp(input)
  if (format === 'png') return img.png({ compressionLevel: optimize ? 9 : 6 }).toBuffer()
  // effort: avif 0..9, webp 0..6
  return img[format]({ quality, effort: optimize ? 6 : 4 }).toBuffer()
}

/** Целевые форматы для ключа из запрошенных; пусто — ключ не конвертируется (в т.ч. маркер папки). */
function formatsFor(key: string, requested: ImageFormat[]): ImageFormat[] {
  if (key.endsWith('/')) return []
  const allowed = CONVERSIONS[extname(key).toLowerCase()] ?? []
  return requested.filter((f) => allowed.includes(f))
}

/**
 * Конвертирует выбранные изображения в заданные форматы: jpg/png → WebP/AVIF,
 * webp → AVIF/PNG (см. CONVERSIONS). Папки из targets
 * обходятся рекурсивно, отдельные ключи берутся как есть (прочие форматы игнорируются).
 * Работает транзитом в памяти: скачал → сконвертировал → загрузил. На локальный диск
 * ничего не пишется. Пропускает те цели, что уже существуют. По желанию удаляет
 * оригиналы после успешной генерации.
 */
export async function convertTargets(
  profile: S3Profile,
  targets: ImageConvertTargets,
  options: ImageConvertOptions,
  handlers: {
    onProgress?: (ev: ProgressEvent) => void
    onFailure?: (key: string, error: unknown) => void
    checkAccess?: () => void
    createOnly?: boolean
  } = {},
): Promise<ImageConvertResult> {
  const { onProgress, onFailure, checkAccess, createOnly } = handlers
  const formats = options.formats.filter((f): f is ImageFormat => f === 'webp' || f === 'avif' || f === 'png')
  if (formats.length === 0) throw new Error('Не выбран ни один формат для конвертации.')
  const quality = Math.min(100, Math.max(1, Math.round(options.quality)))

  // Листинг выбранных папок заодно даёт полную картину уже существующих целей в них.
  const scanned: string[] = []
  const existing = new Set<string>()
  const candidates = new Set<string>()

  for (const prefix of targets.prefixes ?? []) {
    checkAccess?.()
    const norm = prefix.endsWith('/') ? prefix : prefix + '/'
    scanned.push(norm)
    for (const key of await s3.listAllKeys(profile, norm)) {
      existing.add(key)
      if (formatsFor(key, formats).length) candidates.add(key)
    }
  }
  for (const key of targets.keys ?? []) if (formatsFor(key, formats).length) candidates.add(key)

  /** Цель уже есть? Внутри обойдённых папок листинг исчерпывающий, иначе — HEAD. */
  async function destTaken(dest: string): Promise<boolean> {
    if (existing.has(dest)) return true
    if (scanned.some((p) => dest.startsWith(p))) return false
    return s3.exists(profile, dest)
  }

  const result: ImageConvertResult = {
    total: candidates.size,
    converted: 0,
    skipped: 0,
    deleted: 0,
    failed: 0,
  }
  const originalsToDelete: string[] = []

  for (const key of candidates) {
    let buffer: Buffer | null = null
    let producedAny = false

    for (const format of formatsFor(key, formats)) {
      const dest = targetKey(key, format)
      try {
        checkAccess?.()
        if (await destTaken(dest)) {
          result.skipped++
          continue
        }
        if (!buffer) {
          const got = await s3.getObjectBuffer(profile, key)
          buffer = got.buffer
        }
        onProgress?.({ id: dest, loaded: 0, total: 1, done: false })
        const out = await encode(buffer, format, quality, options.optimize)
        if (createOnly) {
          checkAccess?.()
          if (!await s3.putObjectIfMissing(profile, dest, out, out.length)) {
            existing.add(dest)
            result.skipped++
            continue
          }
        } else {
          await s3.uploadBuffer(profile, out, dest, (loaded, total) => {
            onProgress?.({ id: dest, loaded, total, done: false })
          })
        }
        existing.add(dest)
        result.converted++
        producedAny = true
        onProgress?.({ id: dest, loaded: 1, total: 1, done: true })
      } catch (e: any) {
        result.failed++
        onFailure?.(dest, e)
        onProgress?.({ id: dest, loaded: 1, total: 1, done: true, error: e?.message ?? 'Ошибка' })
      }
    }

    // Удаляем оригинал только если хотя бы одна конвертация прошла успешно.
    if (!createOnly && options.deleteOriginals && producedAny) originalsToDelete.push(key)
  }

  if (originalsToDelete.length) {
    result.deleted = await s3.deleteObjects(profile, originalsToDelete)
  }

  return result
}
