import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { registerTools, type McpAccess, type McpToolOptions } from './tools'

const HOST = '127.0.0.1'
const PATH = '/mcp'
const MCP_PORT = 32110

export const MCP_URL = `http://${HOST}:${MCP_PORT}${PATH}`

interface McpServerOptions extends McpToolOptions {
  getAccess(): McpAccess & { token: string }
}

function isAuthorized(token: string, supplied: Buffer): boolean {
  const expected = Buffer.from(`Bearer ${token}`)
  return Boolean(token) && supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

export async function startMcpServer(options: McpServerOptions, port = MCP_PORT) {
  const listener = createServer(async (req, res) => {
    if (req.url !== PATH) {
      res.writeHead(404).end()
      return
    }

    // Codex is a native client and does not send Origin.
    const expectedHost = `${HOST}:${(listener.address() as AddressInfo).port}`
    if (req.headers.host !== expectedHost || req.headers.origin !== undefined) {
      res.writeHead(403).end()
      return
    }

    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (!isAuthorized(options.getAccess().token, supplied)) {
      res.writeHead(401).end()
      return
    }

    // Stateless transport with JSON responses has no standalone event stream.
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }

    const server = new McpServer({ name: 's3-ui', version: '1.0.0' })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })

    try {
      registerTools(server, options, () => {
        const access = options.getAccess()
        return isAuthorized(access.token, supplied) ? access : null
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500).end()
      else res.destroy()
    } finally {
      await server.close()
    }
  })

  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(port, HOST, () => {
      listener.off('error', reject)
      resolve()
    })
  })

  return {
    url: `http://${HOST}:${(listener.address() as AddressInfo).port}${PATH}`,
    async close(): Promise<void> {
      // Revoke future requests immediately without cutting off an S3 write already in flight.
      await new Promise<void>(resolve => listener.close(() => resolve()))
    },
  }
}
