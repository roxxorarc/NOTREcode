// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { AccountView } from '../src/contracts.ts'
import { AccountParts } from '../src/ui/parts.ts'

/**
 * The card's sign-in words and colours: a signed-in account is never offered Sign in, a passed
 * sign-in reads red like any signed-out account, and a clock time drops its leading zero (`1:54 PM`).
 */

type View = AccountView
type Patch = Partial<Pick<View, 'auth' | 'quota'>>

const at = (id: string, patch: Patch = {}): View => ({
  account: {
    id,
    kind: 'claude',
    displayName: `claude ${id}`,
    host: 'local',
    profileDir: `/home/me/.claude`,
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: 0,
  },
  auth: null,
  readDueAt: null,
  quota: null,
  ...patch,
})

const day = 24 * 60 * 60_000
const now = Date.UTC(2027, 0, 2, 12, 0)

describe('sign-in words on the account card', () => {
  it('counts an account whose CLI just read its windows as signed in, so it offers Details, not Sign in', () => {
    const held = at('claude-held', {
      quota: {
        account: 'claude-held',
        state: 'known',
        windows: [
          {
            id: 'api-credit',
            label: 'API credit',
            kind: 'monthly',
            usedPercent: 100,
            resetsAt: now + day,
            windowMinutes: null,
            used: 25.5,
            limit: 25.5,
            currency: 'EUR',
          },
        ],
        extraUsage: null,
        exhausted: true,
        exhaustedUntil: now + day,
        remainingPercent: 0,
        reason: null,
        checkedAt: now,
      },
    })
    assert.isTrue(AccountParts.isSignedIn(held))
  })

  it('reads a signed-out account as not signed in, so it offers Sign in', () => {
    const out = at('claude-out', {
      auth: { account: 'claude-out', state: 'unauthenticated', method: 'claude.ai', detail: 'signed out', checkedAt: now },
    })
    assert.isFalse(AccountParts.isSignedIn(out))
  })

  it('shows a passed sign-in as Signed out in the red of a signed-out account, not in amber', () => {
    const passed = at('claude-past', {
      auth: {
        account: 'claude-past',
        state: 'authenticated',
        method: 'claude.ai',
        detail: 'signed in',
        signInEndsAt: now - day,
        checkedAt: now,
      },
    })
    const status = AccountParts.accountStatus(passed, now)
    assert.strictEqual(status.label, 'Signed out')
    assert.strictEqual(status.health, 'down')
  })

  it('writes a clock time without a leading zero, whatever the host locale (1:54 PM or 13:54)', () => {
    const text = AccountParts.momentText(new Date(2027, 0, 5, 13, 54).getTime())
    assert.isTrue(text.includes('54'), text)
    assert.isFalse(/(^|\D)0\d:\d{2}/.test(text), text)
  })
})
