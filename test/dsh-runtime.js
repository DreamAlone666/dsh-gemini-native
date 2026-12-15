import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve every service from the same DSH installation as the test's Cordis host.
// The caller owns the fibers and disposes them in reverse order after the agent loop.
export async function mountSessionServices(ctx, fibers, root) {
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const load = spec => import(pathToFileURL(require.resolve(`@deepseek-ai/${spec}`)).href)
  const { PersistedSessionDataService } = await load('dsh-session-data-persisted')
  const { SessionStore } = await load('dsh-session-store')
  const { SessionProjectionRegistry } = await load('dsh-session-projection')
  if (root) {
    const persistence = await load('dsh-session-persistence-jsonl')
    const fiber = ctx.plugin(persistence, { root, compression: 'none' })
    fibers.push(fiber)
    await fiber
  }
  for (const service of [PersistedSessionDataService, SessionStore, SessionProjectionRegistry]) {
    const fiber = ctx.plugin(service)
    fibers.push(fiber)
    await fiber
  }
}

// Publish a writable test session without starting an agent loop.
export async function openTestSession(ctx, id) {
  const data = await ctx.sessionData.create(id)
  let detach
  async function close() {
    detach?.()
    await data.close()
  }
  try {
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    await data.flush()
    detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    return { session, close }
  } catch (error) {
    await close()
    throw error
  }
}
