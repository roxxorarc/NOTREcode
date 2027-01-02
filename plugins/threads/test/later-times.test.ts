import { assert, describe, it } from '@effect/vitest'
import { LaterTimes } from '../src/ui/later-times.ts'

/** Send later's times are the person's own: every time here is built and read in the zone the tests run in. */

const local = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime()
const offered = (now: number) => LaterTimes.choices(now).map(choice => [choice.id, choice.at])

describe('the times Send later offers', () => {
  it('this evening is 18:00, then 21:00, then no choice, and tomorrow morning is 9:00', () => {
    assert.deepStrictEqual(offered(local(4, 10)), [
      ['hour', local(4, 11)],
      ['evening', local(4, 18)],
      ['morning', local(5, 9)],
    ])
    assert.deepStrictEqual(offered(local(4, 18))[1], ['evening', local(4, 21)])
    assert.deepStrictEqual(
      offered(local(4, 22)).map(([id]) => id),
      ['hour', 'morning'],
    )
  })

  it('a time goes to the field and back, across the end of a year', () => {
    assert.strictEqual(LaterTimes.field(local(4, 9, 5)), '2027-01-04T09:05')
    assert.deepStrictEqual(LaterTimes.read('2027-01-04T09:05', local(4, 9)), { at: local(4, 9, 5) })
    assert.deepStrictEqual(offered(new Date(2026, 11, 31, 12).getTime())[2], ['morning', local(1, 9)])
  })

  it('refuses an empty field and a time that passed, and says why', () => {
    assert.deepStrictEqual(LaterTimes.read('', local(4, 9)), { problem: 'Choose a date and a time.' })
    assert.deepStrictEqual(LaterTimes.read('2027-01-04T09:00', local(4, 9)), { problem: 'That time has passed. Choose a later one.' })
  })
})
