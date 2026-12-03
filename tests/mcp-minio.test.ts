import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CreateBucketCommand, DeleteBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import sharp from 'sharp'
import { startMcpServer } from '../electron/mcp/server'
import { deleteObjects, getClient, getObjectBuffer, listAllKeys } from '../electron/s3'
import type { S3Profile } from '../shared/types'

const endpoint = process.env.S3_UI_TEST_MINIO
const suffix = randomUUID()
const first: S3Profile = {
  id: 'one', name: 'First', bucket: 's3-ui-first-' + suffix, region: 'us-east-1', endpoint,
  accessKeyId: process.env.MINIO_ROOT_USER ?? 's3uitest',
  secretAccessKey: process.env.MINIO_ROOT_PASSWORD ?? 's3ui-test-only-key',
  forcePathStyle: true,
}
const second = { ...first, id: 'two', name: 'Second', bucket: 's3-ui-second-' + suffix }
const token = 'm'.repeat(43)
let directory: string
let server: Awaited<ReturnType<typeof startMcpServer>>
let client: Client
let png: Buffer
const created: S3Profile[] = []

function call(name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args })
}

async function seed(profile: S3Profile, Key: string, Body: string | Buffer) {
  await getClient(profile).send(new PutObjectCommand({ Bucket: profile.bucket, Key, Body }))
}

beforeAll(async () => {
  if (!endpoint) return
  directory = await realpath(await mkdtemp(join(tmpdir(), 's3-ui-minio-')))
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ff00ff' } }).png().toBuffer()
  await writeFile(join(directory, 'image.png'), png)
  for (const profile of [first, second]) {
    await getClient(profile).send(new CreateBucketCommand({ Bucket: profile.bucket }))
    created.push(profile)
  }
  server = await startMcpServer({
    getAccess: () => ({ token, profileIds: ['one', 'two'], uploadRoots: [directory] }),
    listProfiles: () => [first, second],
    getProfile: id => [first, second].find(profile => profile.id === id) ?? null,
    privateDirectory: directory + '-private',
  }, 0)
  client = new Client({ name: 's3-ui-minio-tests', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }))
})

afterAll(async () => {
  await client?.close()
  await server?.close()
  await Promise.all([
    ...created.map(async profile => {
      await deleteObjects(profile, await listAllKeys(profile, ''))
      await getClient(profile).send(new DeleteBucketCommand({ Bucket: profile.bucket }))
    }),
    ...(directory ? [rm(directory, { recursive: true, force: true })] : []),
  ])
})

test.skipIf(!endpoint)('lists one level and paginates without mixing buckets', async () => {
  for (let offset = 0; offset < 201; offset += 20) {
    await Promise.all(Array.from({ length: Math.min(20, 201 - offset) }, (_, i) =>
      seed(first, 'pages/' + String(offset + i).padStart(3, '0') + '.txt', 'fixture'),
    ))
  }
  await seed(first, 'another/nested/a.txt', 'fixture')
  await seed(second, 'second-only.txt', 'fixture')
  expect((await call('list_objects', { profileId: 'two' })).structuredContent).toMatchObject({
    files: [{ key: 'second-only.txt' }],
  })
  expect((await call('list_objects', { profileId: 'one' })).structuredContent).toMatchObject({
    folders: [{ prefix: 'another/' }, { prefix: 'pages/' }],
    files: [],
  })
  const { structuredContent: page } = await call('list_objects', { profileId: 'one', prefix: 'pages' })
  expect(page?.files).toHaveLength(200)
  expect(typeof page?.continuationToken).toBe('string')
  expect((await call('list_objects', { profileId: 'one', prefix: 'pages/', continuationToken: page?.continuationToken })).structuredContent).toMatchObject({
    files: [{ key: 'pages/200.txt' }],
    continuationToken: null,
  })
}, 15_000)

test.skipIf(!endpoint)('uploads valid files alongside failures and keeps the first write to a key', async () => {
  const valid = join(directory, 'image.png')
  const missing = join(directory, 'missing.png')
  const result = await call('upload_files', { profileId: 'two', prefix: 'upload', paths: [missing, valid] })
  expect(result.structuredContent).toMatchObject({
    files: [
      { path: missing, status: 'failed' },
      { path: valid, key: 'upload/image.png', status: 'uploaded' },
    ],
  })
  expect((await getObjectBuffer(second, 'upload/image.png')).buffer).toEqual(png)
  await expect(getObjectBuffer(first, 'upload/image.png')).rejects.toMatchObject({ name: 'NoSuchKey' })

  await writeFile(valid, 'different bytes')
  expect((await call('upload_files', { profileId: 'two', prefix: 'upload', paths: [valid] })).structuredContent).toMatchObject({
    files: [{ key: 'upload/image.png', status: 'skipped' }],
  })
  expect((await getObjectBuffer(second, 'upload/image.png')).buffer).toEqual(png)

  const args = { profileId: 'two', prefix: 'race', paths: [valid] }
  const simultaneous = await Promise.all([call('upload_files', args), call('upload_files', args)])
  const statuses = simultaneous.flatMap(result =>
    (result.structuredContent?.files as { status: string }[]).map(file => file.status),
  )
  expect(statuses.sort()).toEqual(['skipped', 'uploaded'])
})

test.skipIf(!endpoint)('creates correctly encoded copies for a key and nested prefix while keeping originals', async () => {
  await Promise.all([
    seed(first, 'one.png', png),
    seed(first, 'images/nested/two.png', png),
    seed(first, 'images/broken.png', 'invalid image'),
    seed(first, 'images/keep.png', png),
    seed(first, 'images/keep.webp', 'existing output'),
  ])
  expect((await call('convert_images', { profileId: 'one', keys: ['one.png'], formats: ['avif'] })).structuredContent).toMatchObject({
    converted: 1, skipped: 0, deleted: 0, failed: 0, errors: [],
  })
  expect((await sharp((await getObjectBuffer(first, 'one.avif')).buffer).metadata()).compression).toBe('av1')

  const args = { profileId: 'one', prefixes: ['images'], formats: ['webp'] }
  expect((await call('convert_images', args)).structuredContent).toMatchObject({
    converted: 1, skipped: 1, deleted: 0, failed: 1,
    errors: [{ key: 'images/broken.webp' }],
  })
  expect((await sharp((await getObjectBuffer(first, 'images/nested/two.webp')).buffer).metadata()).format).toBe('webp')
  expect((await call('convert_images', args)).structuredContent).toMatchObject({ converted: 0, skipped: 2, deleted: 0, failed: 1 })
  expect((await getObjectBuffer(first, 'images/keep.webp')).buffer.toString()).toBe('existing output')
  expect((await getObjectBuffer(first, 'one.png')).buffer).toEqual(png)
  expect((await getObjectBuffer(first, 'images/nested/two.png')).buffer).toEqual(png)
})

test.skipIf(!endpoint)('deletes only the named keys from the selected profile', async () => {
  const firstKey = 'remove/one.txt'
  const secondKey = 'remove/nested/two.txt'
  const sibling = 'remove/one-copy.txt'
  await Promise.all([
    seed(first, firstKey, 'first target'),
    seed(first, secondKey, 'second target'),
    seed(first, sibling, 'keep in first bucket'),
    seed(second, firstKey, 'keep in second bucket'),
  ])
  const result = await call('delete_objects', { profileId: 'one', keys: [firstKey, secondKey, firstKey] })
  expect(result.structuredContent).toEqual({ deleted: 2, errors: [] })
  await expect(getObjectBuffer(first, firstKey)).rejects.toMatchObject({ name: 'NoSuchKey' })
  await expect(getObjectBuffer(first, secondKey)).rejects.toMatchObject({ name: 'NoSuchKey' })
  expect((await getObjectBuffer(first, sibling)).buffer.toString()).toBe('keep in first bucket')
  expect((await getObjectBuffer(second, firstKey)).buffer.toString()).toBe('keep in second bucket')
})
