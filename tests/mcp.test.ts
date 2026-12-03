import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startMcpServer } from '../electron/mcp/server'
import type { S3Profile } from '../shared/types'

const token = 'a'.repeat(43)
const profile: S3Profile = {
  id: 'public', name: 'Test profile', bucket: 'assets', region: 'us-east-1',
  accessKeyId: 'private-id', secretAccessKey: 'private-key', forcePathStyle: true,
}
const hidden = { ...profile, id: 'hidden', bucket: 'hidden-bucket' }
let directory: string
let server: Awaited<ReturnType<typeof startMcpServer>>
let client: Client
let allowed = ['public']
let currentToken = token

function options() {
  return {
    getAccess: () => ({ token: currentToken, profileIds: allowed, uploadRoots: [join(directory, 'files')] }),
    listProfiles: () => [profile, hidden],
    getProfile: (id: string) => [profile, hidden].find(profile => profile.id === id) ?? null,
    privateDirectory: directory + '-private',
  }
}

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 's3-ui-mcp-')))
  await mkdir(join(directory, 'files'))
  await mkdir(join(directory, 'files-other'))
  const outside = join(directory, 'files-other', 'image.png')
  await writeFile(outside, 'private bytes')
  await symlink(outside, join(directory, 'files', 'link.png'), 'file')
  server = await startMcpServer(options(), 0)
  client = new Client({ name: 's3-ui-tests', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }))
})

afterAll(async () => {
  await client?.close()
  await server?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('discoverable tools expose only currently allowed profile metadata', async () => {
  const { tools } = await client.listTools()
  expect(tools.map(tool => tool.name).sort()).toEqual([
    'convert_images', 'delete_objects', 'list_objects', 'list_profiles', 'upload_files',
  ])
  expect(tools.find(tool => tool.name === 'delete_objects')?.annotations?.destructiveHint).toBe(true)
  expect((await client.callTool({ name: 'list_profiles' })).structuredContent).toEqual({
    profiles: [{ id: 'public', name: 'Test profile', bucket: 'assets' }],
  })
  allowed = ['hidden']
  try {
    expect((await client.callTool({ name: 'list_profiles' })).structuredContent).toEqual({
      profiles: [{ id: 'hidden', name: 'Test profile', bucket: 'hidden-bucket' }],
    })
  } finally {
    allowed = ['public']
  }
  expect((await client.callTool({ name: 'list_objects', arguments: { profileId: 'hidden' } })).isError).toBe(true)
})

test('delete objects requires access to the profile and a list of exact file keys', async () => {
  for (const args of [
    { profileId: 'hidden', keys: ['a.txt'] },
    { profileId: 'public', keys: [] },
    { profileId: 'public', keys: ['folder/'] },
  ]) {
    const result = await client.callTool({ name: 'delete_objects', arguments: args })
    expect(result.isError).toBe(true)
    if (args.profileId === 'hidden') {
      expect(result.content).toEqual([{
        type: 'text',
        text: 'Профиль недоступен через MCP. Проверьте настройки S3 UI.',
      }])
    }
  }
})

test('upload rejects sibling paths, symlink escapes, directories, and relative paths per file', async () => {
  const paths = [
    join(directory, 'files-other', 'image.png'),
    join(directory, 'files', 'link.png'),
    join(directory, 'files'),
    'image.png',
  ]
  const result = await client.callTool({ name: 'upload_files', arguments: { profileId: 'public', paths } })
  expect(result.structuredContent).toMatchObject({
    files: paths.map(path => ({ path, status: 'failed' })),
  })
})

test('HTTP rejects mismatched host, browser origin, invalid and rotated tokens', async () => {
  const post = (headers: Record<string, string>) => fetch(server.url, { method: 'POST', headers })
  expect((await post({ Authorization: 'Bearer wrong' })).status).toBe(401)
  expect((await post({ Authorization: 'Bearer ' + token, Origin: 'https://example.test' })).status).toBe(403)
  // Use the Node HTTP client because fetch implementations may rewrite Host.
  const { request } = await import('node:http')
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(server.url, { method: 'POST', headers: { Host: 'example.test', Authorization: 'Bearer ' + token } }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  expect(hostStatus).toBe(403)
  currentToken = 'b'.repeat(43)
  try {
    expect((await post({ Authorization: 'Bearer ' + token })).status).toBe(401)
    const replacement = new Client({ name: 'rotated-token-test', version: '1' })
    try {
      await replacement.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + currentToken } },
      }))
      expect((await replacement.listTools()).tools).toHaveLength(5)
    } finally {
      await replacement.close()
    }
  } finally {
    currentToken = token
  }
})

test('a busy port is reported and closing the listener releases it', async () => {
  const listener = await startMcpServer(options(), 0)
  const port = Number(new URL(listener.url).port)
  try {
    await expect(startMcpServer(options(), port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
  } finally {
    await listener.close()
  }
  const replacement = await startMcpServer(options(), port)
  await replacement.close()
})

test('a request whose body arrives after token rotation cannot use the old token', async () => {
  const { request } = await import('node:http')
  const base = options()
  let headersRead!: () => void
  const authenticated = new Promise<void>(resolve => { headersRead = resolve })
  const listener = await startMcpServer({
    ...base,
    getAccess: () => {
      headersRead()
      return base.getAccess()
    },
  }, 0)
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_profiles' } })
    const req = request(listener.url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    })
    const response = new Promise<{ result: { isError?: boolean } }>((resolve, reject) => {
      req.on('response', async res => {
        try {
          let json = ''
          for await (const chunk of res) json += chunk
          resolve(JSON.parse(json))
        } catch (error) {
          reject(error)
        }
      })
      req.on('error', reject)
    })
    req.flushHeaders()
    await authenticated
    currentToken = 'c'.repeat(43)
    req.end(body)
    expect((await response).result.isError).toBe(true)
  } finally {
    currentToken = token
    await listener.close()
  }
})
