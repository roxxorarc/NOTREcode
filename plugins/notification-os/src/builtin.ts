import { definePlugin } from '@notrecode/kernel/plugin'
import type { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'
import { RuntimeConfig, RuntimeServerAddress, WebAppMount } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Ref } from 'effect'
import { OsNotificationsSettings } from './settings.ts'

/** Loopback host for a wildcard bind address, so a desktop click opens a reachable local URL. */
const clickableHost = (host: string): string => (host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host)

/**
 * The `notification-os` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * OS notifications with one-click Approve / Deny for the person at this machine (the installation's participant). Off
 * by default: a popup interrupts the user and spawns a process. `notre plugins enable notification-os` on the machine
 * that runs `notre serve` inside a desktop session; a server with no session degrades to one warning and the inbox.
 */
export const notificationOsBuiltin = {
  id: 'notification-os',
  description:
    'OS notifications with one-click Approve / Deny for access requests, through notify-send (Linux) or terminal-notifier / osascript (macOS), or forwarded to a phone or a mailbox through a command you configure.',
  enabledByDefault: false,
  config: OsNotificationsSettings,
  manifest: {
    tags: ['integrations'] as const satisfies ReadonlyArray<PluginTag>,
    area: 'general' as const,
    name: 'OS notifications',
    requires: { plugins: ['inbox', 'threads', 'runs'] },
    capabilities: { permissions: ['process'] as const },
  },
  load: async (config: OsNotificationsSettings) => {
    const { osNotificationsPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'notification-os',
        version: '0.1.0',
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          const webMount = yield* Effect.serviceOption(WebAppMount)
          const serverAddress = yield* Effect.serviceOption(RuntimeServerAddress)
          const webOrigin = Effect.gen(function* () {
            if (Option.isNone(webMount) || Option.isNone(yield* Ref.get(webMount.value.app))) return undefined
            const bound = yield* Ref.get(webMount.value.address)
            if (Option.isSome(bound) && bound.value.trim() !== '') return `http://${bound.value.trim()}`
            if (Option.isSome(serverAddress) && serverAddress.value.port > 0)
              return `http://${clickableHost(serverAddress.value.host)}:${String(serverAddress.value.port)}`

            return undefined
          })

          return yield* osNotificationsPlugin({
            recipient: runtimeConfig.participant,
            kinds: config.kinds,
            commands: config.commands,
            forward: config.forward,
            webOrigin,
          }).setup
        }),
      }),
    ]
  },
}
