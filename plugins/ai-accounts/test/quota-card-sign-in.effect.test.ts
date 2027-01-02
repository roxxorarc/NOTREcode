// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { AccountView } from '../src/contracts.ts'
import { QuotaViewMessage, QuotaViewNoDeps } from '../src/ui/quota-view.ts'

/**
 * A quota card shows one short line under its windows when the account's sign-in ends within a week, or already ended:
 * `Sign-in ends <when>` before, `Signed out` after. A sign-in that ends later has no line.
 */

const now = 1_765_000_000_000
const hour = 3_600_000
const day = 24 * hour

const claudeSignedInUntil = (id: string, signInEndsAt: number): AccountView => ({
  account: {
    id,
    kind: 'claude',
    displayName: `Claude ${id}`,
    host: 'local',
    profileDir: `/profiles/${id}`,
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: now - 1_000,
  },
  auth: { account: id, state: 'authenticated', method: 'claude.ai', detail: '', checkedAt: now - 60_000, signInEndsAt },
  quota: null,
  readDueAt: null,
})

const answer = {
  next: null,
  others: [],
  spent: [],
}

const card = (id: string) => Locator.attr('data-account-card', id)
const signInLine = (id: string) => Locator.attr('data-sign-in-end', id)

describe('a quota card says when its sign-in ends', () => {
  it.effect('a sign-in that ends within a week says when, and its line is marked as soon', () =>
    Effect.gen(function* () {
      const near = claudeSignedInUntil('near', now + 2 * day)
      const scene = yield* HtmlScene.make(QuotaViewNoDeps, {})
      const s = scene.subscription(Subscription.keyOf('quota', [0]), QuotaViewMessage.Loaded({ answer, accounts: [near], now }))
      s.expect(card('near')).toExist()
      s.expect(signInLine('near')).toHaveText(/^Sign-in ends /)
      s.expect(signInLine('near')).toHaveAttribute('data-when', 'soon')
    }),
  )

  it.effect('a sign-in that already ended says so, and its line is marked as passed', () =>
    Effect.gen(function* () {
      const past = claudeSignedInUntil('past', now - hour)
      const scene = yield* HtmlScene.make(QuotaViewNoDeps, {})
      const s = scene.subscription(Subscription.keyOf('quota', [0]), QuotaViewMessage.Loaded({ answer, accounts: [past], now }))
      s.expect(card('past')).toExist()
      s.expect(signInLine('past')).toHaveText(/^Signed out /)
      s.expect(signInLine('past')).toHaveAttribute('data-when', 'passed')
    }),
  )

  it.effect('a sign-in that ends later than a week has no line', () =>
    Effect.gen(function* () {
      const later = claudeSignedInUntil('later', now + 30 * day)
      const scene = yield* HtmlScene.make(QuotaViewNoDeps, {})
      const s = scene.subscription(Subscription.keyOf('quota', [0]), QuotaViewMessage.Loaded({ answer, accounts: [later], now }))
      s.expect(card('later')).toExist()
      s.expect(signInLine('later')).toBeAbsent()
    }),
  )
})
