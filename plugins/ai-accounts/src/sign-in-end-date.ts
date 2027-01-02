import type { Account, AuthStatus } from './contracts.ts'
import type { Driver } from './drivers.ts'

/** A CLI that named no end date, or did not answer, is asked again this much later. */
const askAgainAfter = 24 * 60 * 60_000

/** A sign-in that ends within this much is `soon`: its end is shown on the account, in the words of `Sign-in ends`. */
export const signInSoon = 7 * 24 * 60 * 60_000

/** Where a dated sign-in stands at `now`: it passed, ends soon, or is later. Every surface words its end from this one rule. */
export const signInWhen = (endsAt: number, now: number): 'passed' | 'soon' | 'later' =>
  endsAt <= now ? 'passed' : endsAt - now > signInSoon ? 'later' : 'soon'

/**
 * The CLI's words for a sign-in's end (`notre accounts status`, the TUI): the same three cases as the web's card. Null
 * when there is no end to word: a key, or a sign-in no check has dated yet.
 */
export const signInEndWords = (endsAt: number | null | undefined, now: number): string | null => {
  if (endsAt === undefined) return null
  if (endsAt === null) return 'when this sign-in ends: unknown'
  const when = signInWhen(endsAt, now)
  const at = new Date(endsAt).toISOString()
  if (when === 'passed') return `Signed out ${at.slice(0, 10)}`
  if (when === 'soon') return `Sign-in ends ${at.slice(0, 16).replace('T', ' ')}`
  return `sign in again before ${at.slice(0, 16).replace('T', ' ')}`
}

/**
 * When an account's CLI is asked for the date its sign-in ends. A usage read proves the sign-in without naming that date,
 * so an account read only for its usage would never learn it: it is asked once, apart from the status checks.
 */
export class SignInEndDate {
  /**
   * What the last status check said about the date, kept when a turn or a usage read proves the sign-in without naming one.
   * A passed date is kept too: the account says its sign-in ended, and a check asks its CLI again for the next one.
   */
  static kept(auth: AuthStatus | null): Pick<AuthStatus, 'signInEndsAt' | 'signInEndAskedAt'> {
    const endsAt = auth?.signInEndsAt
    return {
      ...(auth?.signInEndAskedAt === undefined ? {} : { signInEndAskedAt: auth.signInEndAskedAt }),
      ...(endsAt === undefined ? {} : { signInEndsAt: endsAt }),
    }
  }

  /**
   * What a successful turn or usage read keeps of the date: one still ahead. A passed date is dropped there, because the
   * success proves a sign-in that is not the ended one, so the account must not keep reading Signed out.
   */
  static proven(auth: AuthStatus | null, now: number): Pick<AuthStatus, 'signInEndsAt' | 'signInEndAskedAt'> {
    const kept = SignInEndDate.kept(auth)
    const endsAt = kept.signInEndsAt
    // No date, or an unknown one (null), is nothing that passed: only a date that is a time in the past is dropped.
    if (typeof endsAt !== 'number' || endsAt > now) return kept
    const { signInEndsAt: _passed, ...rest } = kept
    return rest
  }

  /**
   * The moment the CLI is due to be asked; never for an account that is off, on another machine, not signed in or whose
   * CLI names no dates, nor once a date is known. `triedAt` is the last question of this process that got no answer.
   */
  static askAt(options: {
    readonly account: Account
    readonly driver: Pick<Driver, 'namesSignInEnd'> | null
    readonly auth: AuthStatus | null
    readonly now: number
    readonly triedAt: number | undefined
    readonly localHost: string
  }) {
    const { account, auth, driver, now, triedAt, localHost } = options
    if (driver?.namesSignInEnd !== true || !account.enabled || account.host !== localHost || account.secret !== null) return Number.POSITIVE_INFINITY
    // A date still ahead is known; one that passed belongs to an earlier sign-in, so the CLI is asked for the new one.
    const known = SignInEndDate.kept(auth).signInEndsAt
    if (auth?.state !== 'authenticated' || (typeof known === 'number' && known > now)) return Number.POSITIVE_INFINITY
    const askedAt = Math.max(auth.signInEndAskedAt ?? 0, triedAt ?? 0)
    return askedAt === 0 ? 0 : askedAt + askAgainAfter
  }
}
