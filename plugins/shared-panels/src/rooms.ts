import type { PanelPlaces } from '@notrecode/runtime-contracts/shared-panels'
import { type PanelPlace, SharedPanelRefused, type SharedPanelsLookElement } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Clock, Effect, Predicate, PubSub, Scope, Stream } from 'effect'

/** The most often one view's place goes out to the others: ten a second, the latest always sent. */
const showEveryMillis = 100

/** Who looks: a person, the name presence gives them, whether they may be shown, and whether they see the others. */
export interface Looker {
  readonly person: string
  /** As presence names them (`presenceIdOf`), so the page that follows them finds their view. */
  readonly participant: string
  readonly name: string | null
  readonly seen: boolean
  /** False when the person turned See others off: they hear nobody else, and are still shown to everyone. */
  readonly seesOthers: boolean
}

interface View {
  readonly person: string
  readonly participant: string
  name: string | null
  readonly session: string
  at: PanelPlace | null
  shown: boolean
  /** Follows the person's own choice while their look lasts (`rechoose`). */
  seesOthers: boolean
  sentAt: number
  waiting: boolean
}

/** The views of one panel, and whether the kind carries anybody at all (`secret`). */
interface Room {
  readonly carries: boolean
  readonly views: Map<string, View>
}

const notLooking = () =>
  new SharedPanelRefused({
    reason: 'not-looking',
    message: 'This view does not look at the panel with that session, so nobody can be shown where it is.',
    hint: 'Look at the panel with sharedPanels.look and the same `session` first, then say where you are.',
  })

/**
 * The place of a kind that keeps only some of it: `all` keeps it as it came; a list of item starts keeps the item when it
 * starts with one of them, with how far down it the person is, and drops every other item, the pointer and the selection;
 * left out of a kind, only the part of the view somebody scrolls goes.
 */
export const cutPlace = (places: PanelPlaces, at: PanelPlace | null): PanelPlace | null => {
  if (at === null || places === 'all') return at
  const item = at.item !== undefined && places.items.some(start => at.item?.startsWith(start) === true) ? at.item : undefined
  const cut: PanelPlace = {
    ...(item === undefined ? {} : { item, ...(at.offset === undefined ? {} : { offset: at.offset }) }),
    ...(at.view === undefined ? {} : { view: at.view }),
  }

  return Object.keys(cut).length === 0 ? null : cut
}

/**
 * The people who look at each panel, in this server process alone, and nowhere stored: a view is in its room while its
 * look lasts. A room is one view id of one kind, since a place is told in that view's content.
 */
export const makeRooms = Effect.gen(function* () {
  const scope = yield* Scope.Scope
  const rooms = new Map<string, Room>()
  const events = yield* PubSub.unbounded<{ readonly room: string; readonly element: SharedPanelsLookElement }>()

  const peopleOf = (room: string): SharedPanelsLookElement => {
    const held = rooms.get(room)

    return {
      _tag: 'People',
      people:
        held === undefined || !held.carries
          ? []
          : [...held.views.values()].flatMap(view =>
              view.shown ? [{ person: view.person, participant: view.participant, name: view.name, session: view.session, at: view.at }] : [],
            ),
    }
  }
  const announce = (room: string) => PubSub.publish(events, { room, element: peopleOf(room) })

  const leave = (room: string, view: View) =>
    Effect.suspend(() => {
      const held = rooms.get(room)
      // A view that came back with the same session took this one's place: it stays.
      if (held?.views.get(view.session) !== view) return Effect.void
      held.views.delete(view.session)
      if (held.views.size === 0) rooms.delete(room)
      return view.shown && held.carries ? announce(room) : Effect.void
    })

  /** What one looker hears of an element: somebody who turned See others off hears only their own views, and their moves. */
  const asRead =
    (held: Room, view: View) =>
    (element: SharedPanelsLookElement): SharedPanelsLookElement | undefined => {
      if (element._tag === 'People') {
        return view.seesOthers ? element : { _tag: 'People', people: element.people.filter(person => person.person === view.person) }
      }
      if (view.seesOthers) return element

      return [...held.views.values()].some(each => each.session === element.session && each.person === view.person) ? element : undefined
    }

  /**
   * Who is in the room and where they move, for as long as the scope lasts. A person joins with their session; somebody
   * who may not be shown, or a program, only hears the others, so does somebody who turned See others off. A kind that
   * carries nobody (`carries: false`) answers an empty list, and holds nothing of anyone.
   */
  const join = (room: string, session: string, looker: Looker | undefined, carries: boolean) =>
    Effect.gen(function* () {
      // Subscribe first: the list sent at the join is then the first thing heard, and no other view's coming or going
      // falls between. The room is read and written after it, so two first looks cannot each create one.
      const subscription = yield* PubSub.subscribe(events)
      const heard = Stream.fromSubscription(subscription).pipe(
        Stream.filter(event => event.room === room),
        Stream.map(event => event.element),
      )
      const held = rooms.get(room) ?? { carries, views: new Map<string, View>() }
      const taken = held.views.get(session)
      if (looker !== undefined && taken !== undefined && taken.person !== looker.person) {
        return yield* new SharedPanelRefused({
          reason: 'bad-value',
          message: 'Another person looks at this panel with the same session.',
          hint: 'Open the panel again: each view picks a new session.',
        })
      }
      if (looker === undefined) return Stream.concat(Stream.succeed(peopleOf(room)), heard)

      rooms.set(room, held)
      const view: View = {
        person: looker.person,
        participant: looker.participant,
        name: looker.name,
        session,
        at: null,
        shown: looker.seen,
        seesOthers: looker.seesOthers,
        sentAt: Number.NEGATIVE_INFINITY,
        waiting: false,
      }
      held.views.set(session, view)
      yield* Effect.addFinalizer(() => leave(room, view))
      const read = (stream: Stream.Stream<SharedPanelsLookElement>) => stream.pipe(Stream.map(asRead(held, view)), Stream.filter(Predicate.isNotUndefined))

      // A kind that carries nobody says so once at each look, to everybody who looks: who is there is nobody.
      if (!held.carries || view.shown) {
        yield* announce(room)

        return read(heard)
      }

      return read(Stream.concat(Stream.succeed(peopleOf(room)), heard))
    })

  const moved = (room: string, view: View) => PubSub.publish(events, { room, element: { _tag: 'Moved', session: view.session, at: view.at } })

  /** Sends a view's place, at most every `showEveryMillis`: a place that comes sooner waits, and the latest one goes. */
  const send = (held: Room, room: string, view: View) =>
    Effect.gen(function* () {
      // A kind that carries nobody sends no move, not even of one's own view.
      if (!held.carries) return
      const now = yield* Clock.currentTimeMillis
      const wait = view.sentAt + showEveryMillis - now
      if (wait <= 0) {
        view.sentAt = now
        return yield* moved(room, view)
      }
      if (view.waiting) return
      view.waiting = true
      yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* Effect.sleep(wait)
          view.waiting = false
          view.sentAt = yield* Clock.currentTimeMillis
          if (view.shown) yield* moved(room, view)
        }),
        scope,
      )
    })

  /** Where a view is now; false when the others do not see the person, who may have hidden since. */
  const show = (room: string, session: string, looker: Looker, at: PanelPlace | null) =>
    Effect.gen(function* () {
      const held = rooms.get(room)
      const view = held?.views.get(session)
      if (held === undefined || view === undefined || view.person !== looker.person) return yield* notLooking()
      if (!looker.seen) {
        if (!view.shown) return false
        view.shown = false
        view.at = null
        yield* announce(room)
        return false
      }
      view.at = at
      view.name = looker.name
      if (!view.shown) {
        view.shown = true
        yield* announce(room)
        return true
      }
      yield* send(held, room, view)

      return true
    })

  /**
   * Removes a person who may no longer be shown from every room they look at, at once, without waiting for their next
   * move; it never shows anybody, who comes back at their next `show`. Answers how many of their views it removed.
   */
  const hide = (looker: Looker) =>
    Effect.gen(function* () {
      if (looker.seen) return 0
      let removed = 0
      for (const [room, held] of rooms) {
        const theirs = [...held.views.values()].filter(view => view.person === looker.person && view.shown)
        for (const view of theirs) {
          view.shown = false
          view.at = null
        }
        removed += theirs.length
        if (theirs.length > 0) yield* announce(room)
      }

      return removed
    })

  /**
   * A person changed their choices: every look of theirs reads the others by the new choice, and each of their panels
   * says who is there again, so an open look follows at once instead of at the next move. A room whose looks keep the
   * same choice hears nothing: who is there did not change.
   */
  const rechoose = (looker: Looker) =>
    Effect.gen(function* () {
      for (const [room, held] of rooms) {
        const theirs = [...held.views.values()].filter(view => view.person === looker.person)
        if (!theirs.some(view => view.seesOthers !== looker.seesOthers)) continue
        for (const view of theirs) view.seesOthers = looker.seesOthers
        yield* announce(room)
      }
    })

  return { join, show, hide, rechoose }
})
