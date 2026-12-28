/**
 * dsh-phone-sync — Cordis host plugin.
 *
 * Starts a small HTTP server for the mobile H5 front-end. The H5 can only:
 *   1. list the sessions selected in the desktop plugin,
 *   2. read the most recent N user/assistant pairs (default 5) and images in
 *      those pairs,
 *   3. submit a text reply.
 * Replies are admitted through the desktop Session controller's own prompt
 * path, so the desktop Harness owns execution, tools, files and terminals.
 */
import { createPhoneService } from './server.js'

export const name = 'dsh-phone-sync'
export const inject = ['sessionController', 'attachments', 'typertGateway']

export function apply(ctx, config = {}) {
  let service = null
  const logger = ctx.logger || console

  ctx.effect(() => {
    service = createPhoneService({
      controller: ctx.sessionController,
      attachments: ctx.attachments,
      gateway: ctx.typertGateway,
      config,
      logger,
    })
    const starting = service.start().catch((error) => {
      logger?.error?.(`[dsh-phone-sync] failed to start mobile server: ${error?.message || error}`)
    })
    return () => {
      const current = service
      service = null
      void starting.finally(() => current?.stop()).catch(() => {})
    }
  }, 'dsh-phone-sync: mobile H5 server')
}
