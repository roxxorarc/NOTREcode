/**
 * The times Send later offers and reads, in the time zone of the person's browser: its quick choices, and the value of a
 * `datetime-local` field, which names no zone.
 */

const two = (value: number) => String(value).padStart(2, '0')

/** Today's `hour`, or that of `days` later, in local time. */
const atHour = (now: number, days: number, hour: number) => {
  const day = new Date(now)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days, hour).getTime()
}

/** This evening is 18:00, 21:00 once that passed, and no choice after it. */
const evenings = [18, 21]
const morning = 9
const hour = 60 * 60 * 1000

interface LaterChoice {
  readonly id: 'hour' | 'evening' | 'morning'
  readonly label: string
  readonly at: number
}

const choices = (now: number): ReadonlyArray<LaterChoice> => {
  const evening = evenings.map(each => atHour(now, 0, each)).find(at => at > now)
  return [
    { id: 'hour', label: 'In 1 hour', at: now + hour },
    ...(evening === undefined ? [] : [{ id: 'evening' as const, label: 'This evening', at: evening }]),
    { id: 'morning', label: 'Tomorrow morning', at: atHour(now, 1, morning) },
  ]
}

/** A time as a `datetime-local` field holds it: local, to the minute. */
const field = (at: number): string => {
  const time = new Date(at)
  return `${String(time.getFullYear()).padStart(4, '0')}-${two(time.getMonth() + 1)}-${two(time.getDate())}T${two(time.getHours())}:${two(time.getMinutes())}`
}

/** What a field's value says: its time, or why it cannot be used. */
const read = (value: string, now: number): { readonly at: number } | { readonly problem: string } => {
  // A date and time without a zone is local time.
  const at = new Date(value).getTime()
  if (value === '' || !Number.isFinite(at)) return { problem: 'Choose a date and a time.' }
  return at > now ? { at } : { problem: 'That time has passed. Choose a later one.' }
}

export const LaterTimes = { choices, field, read, zone: () => Intl.DateTimeFormat().resolvedOptions().timeZone } as const
