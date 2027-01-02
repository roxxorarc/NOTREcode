import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Logger, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { Host } from '@notrecode/host/host'
import { TranscriptRetention, visitTranscripts } from '../src/transcript-leftovers.ts'
import {
  TranscriptFreeFloor,
  TranscriptLockWait,
  awaitLock,
  convertTranscript,
  holdTranscript,
  readerPrefix,
  staleMarker,
  transcriptFiles,
  lockProfile,
} from '../src/transcript-files.ts'

/** The tests' temporary folder may be a small tmpfs: the free-space floor has a test of its own below. */
const anyDisk = Effect.provideService(TranscriptFreeFloor, 0)
/** A lock held by a test fails at once; only the bounded-wait test below waits, on the TestClock. */
const noLockWait = Effect.provideService(TranscriptLockWait, 0)

it.live('managed transcripts survive gzip and restore under the launch lease, with corruption and concurrent starts blocked', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profile, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    const file = path.join(dir, session + '.jsonl')
    const data = '{"text":"a scratch line"}\n'.repeat(10000)
    yield* fs.writeFileString(file, data, { mode: 0o600 })
    const first = () =>
      Effect.map(transcriptFiles(profile), files => {
        const row = files[0]
        if (!row) return assert.fail('missing scratch transcript')
        return row
      })
    yield* convertTranscript(yield* first())
    assert.isFalse(yield* fs.exists(file))
    const resume = holdTranscript(home, profile, ['--resume', session])
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* lockProfile(profile)
        assert.isTrue(yield* Effect.isFailure(resume))
      }),
    )
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* resume
        assert.isTrue((yield* fs.readDirectory(profile)).some(name => name.startsWith('.notre-reader-')))
        assert.strictEqual(yield* fs.readFileString(file), data)
        assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600)
      }),
    )
    yield* convertTranscript(yield* first())
    const archive = (yield* first()).file
    yield* fs.writeFileString(archive, 'damaged')
    assert.isTrue(yield* Effect.isFailure(Effect.scoped(resume)))
    assert.isTrue(yield* fs.exists(archive))
    assert.isFalse(yield* fs.exists(file))
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it('requires separate opt-ins, honors pins and never deletes uncompressed history', () => {
  const plain = { session: 'a', archive: false }
  const archive = { ...plain, archive: true }
  const compress = { claudeCompressDays: 7 }
  const expire = { ...compress, claudeDeleteDays: 30 }
  assert.isUndefined(TranscriptRetention.action({}, plain, 40, 0))
  assert.isUndefined(TranscriptRetention.action(compress, archive, 40, 0))
  assert.isUndefined(TranscriptRetention.action(expire, plain, 8, 10))
  assert.strictEqual(TranscriptRetention.action(expire, plain, 40, 0), 'compress')
  assert.isUndefined(TranscriptRetention.action(expire, archive, 29, 0))
  assert.strictEqual(TranscriptRetention.action(expire, archive, 30, 0), 'delete')
  assert.isUndefined(TranscriptRetention.action({ ...expire, claudeDeleteDays: 7 }, archive, 40, 0))
  for (const item of [plain, archive]) assert.isUndefined(TranscriptRetention.action({ ...expire, claudeTranscriptPins: ['a'] }, item, 40, 0))
})

it.live('rechecks profile ownership, readers, pins and archive expiry on a fresh receipt', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profileDir = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profileDir, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    const file = path.join(dir, session + '.jsonl')
    yield* fs.writeFileString(file, '{}\n'.repeat(2048))
    yield* fs.utimes(file, 1000, 1000)
    const account = { id: 'test', kind: 'claude', host: 'local', profileDir }
    const criteria = { kind: 'claude-transcript', project: null, olderThanDays: 7 }
    const compress = { claudeCompressDays: 7 }
    const expire = { ...compress, claudeDeleteDays: 30 }
    const scan = visitTranscripts(home, compress, [{ account }], criteria)
    const receipt = new Set((yield* scan).items.map(item => item.id))
    assert.strictEqual(receipt.size, 1)
    assert.isEmpty((yield* visitTranscripts(home, compress, [{ account: { ...account, host: 'remote' } }], criteria, receipt)).items)
    assert.isEmpty((yield* visitTranscripts(home, { ...compress, claudeTranscriptPins: [session] }, [{ account }], criteria, receipt)).items)
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* holdTranscript(home, profileDir, [])
        assert.isEmpty((yield* visitTranscripts(home, compress, [{ account }], criteria, receipt)).items)
      }),
    )
    assert.isTrue(yield* fs.exists(file))
    assert.lengthOf((yield* visitTranscripts(home, compress, [{ account }], criteria, receipt)).items, 1)
    assert.isEmpty((yield* scan).items)
    assert.isFalse(yield* fs.exists(file))
    const deletion = new Set((yield* visitTranscripts(home, expire, [{ account }], criteria)).items.map(item => item.id))
    assert.strictEqual(deletion.size, 1)
    assert.isEmpty((yield* visitTranscripts(home, compress, [{ account }], criteria, deletion)).items)
    assert.lengthOf((yield* visitTranscripts(home, expire, [{ account }], criteria, deletion)).items, 1)
    assert.isEmpty(yield* fs.readDirectory(dir))
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it.live('refuses to compress when the conversion would leave less than the free-space floor', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const dir = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test', 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const file = path.join(dir, '11111111-2222-3333-4444-555555555555.jsonl')
    yield* fs.writeFileString(file, '{}\n')
    const [entry] = yield* transcriptFiles(path.join(home, 'ai-accounts', 'profiles', 'claude', 'test'))
    if (!entry) return assert.fail('missing scratch transcript')
    assert.isTrue(yield* Effect.isFailure(convertTranscript(entry).pipe(Effect.provideService(TranscriptFreeFloor, Number.MAX_SAFE_INTEGER))))
    assert.deepStrictEqual(yield* fs.readDirectory(dir), ['11111111-2222-3333-4444-555555555555.jsonl'])
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)

/** No process has this pid: Linux caps pids at 2^22 and macOS at 99 999. */
const gonePid = '99999999'

it.live('a process killed at any step of retention leaves nothing that blocks the next resume or clean-up', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profile, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    const file = path.join(dir, session + '.jsonl')
    const data = '{"text":"a scratch line"}\n'.repeat(4096)
    yield* fs.writeFileString(file, data, { mode: 0o600 })
    yield* fs.utimes(file, 1000, 1000)
    const lock = path.join(profile, '.notre-retention-lock')
    const resume = Effect.scoped(holdTranscript(home, profile, ['--resume', session]))
    const archived = Effect.gen(function* () {
      yield* Effect.scoped(convertTranscript((yield* transcriptFiles(profile))[0] ?? assert.fail('missing scratch transcript')))

      return (yield* transcriptFiles(profile))[0]?.file ?? assert.fail('missing archive')
    })

    // A lock whose writer is gone is taken over; one held by a living process, or written just now with no owner yet, is not.
    yield* fs.makeDirectory(lock)
    yield* fs.writeFileString(path.join(lock, 'owner'), gonePid)
    yield* resume
    assert.isFalse(yield* fs.exists(lock))
    yield* fs.makeDirectory(lock)
    yield* fs.writeFileString(path.join(lock, 'owner'), String(host.pid))
    assert.isTrue(yield* Effect.isFailure(resume))
    yield* fs.remove(path.join(lock, 'owner'))
    assert.isTrue(yield* Effect.isFailure(resume))
    yield* fs.utimes(lock, 1000, 1000)
    yield* resume
    assert.isFalse(yield* fs.exists(lock))

    // Killed after the archive was linked but before its temporary copy went: that copy is a second link to the archive.
    const archive = yield* archived
    const temp = path.join(dir, '.notre-convert-killed')
    yield* fs.makeDirectory(temp)
    yield* fs.link(archive, path.join(temp, 'copy'))
    yield* resume
    assert.isFalse(yield* fs.exists(temp))
    assert.strictEqual(yield* fs.readFileString(file), data)

    // Killed after the new copy was linked but before the old one went: both hold the same transcript, the plain one stays.
    yield* fs.copyFile(file, path.join(home, 'plain'))
    const again = yield* archived
    yield* fs.copyFile(path.join(home, 'plain'), file)
    yield* resume
    assert.isFalse(yield* fs.exists(again))
    assert.strictEqual(yield* fs.readFileString(file), data)

    // A launch killed while it read leaves its reader marker: clean-up skips it only while its process lives.
    const reader = path.join(profile, '.notre-reader-killed')
    yield* fs.makeDirectory(reader)
    yield* fs.writeFileString(path.join(reader, 'owner'), String(host.pid))
    const account = { id: 'test', kind: 'claude', host: 'local', profileDir: profile }
    const criteria = { kind: 'claude-transcript', project: null, olderThanDays: 7 }
    const scan = visitTranscripts(home, { claudeCompressDays: 7 }, [{ account }], criteria)
    yield* fs.utimes(file, 1000, 1000)
    assert.isEmpty((yield* scan).items)
    yield* fs.writeFileString(path.join(reader, 'owner'), gonePid)
    const receipt = new Set((yield* scan).items.map(item => item.id))
    assert.strictEqual(receipt.size, 1)
    assert.lengthOf((yield* visitTranscripts(home, { claudeCompressDays: 7 }, [{ account }], criteria, receipt)).items, 1)
    assert.isFalse(yield* fs.exists(reader))
    assert.isFalse(yield* fs.exists(file))
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it.live('a session opened before markers named their process keeps its marker and transcript while its record is there', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profile, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const file = path.join(dir, '11111111-2222-3333-4444-555555555555.jsonl')
    const data = '{"text":"a scratch line"}\n'.repeat(4096)
    yield* fs.writeFileString(file, data)
    yield* fs.utimes(file, 1000, 1000)
    const account = { id: 'test', kind: 'claude', host: 'local', profileDir: profile }
    const visit = (receipt?: ReadonlySet<string>) =>
      visitTranscripts(home, { claudeCompressDays: 7 }, [{ account }], { kind: 'claude-transcript', project: null, olderThanDays: 7 }, receipt)
    const receipt = new Set((yield* visit()).items.map(item => item.id))
    assert.strictEqual(receipt.size, 1)

    // The earlier version's marker is an empty folder: old enough, it alone would count as left behind.
    const reader = path.join(profile, '.notre-reader-before-update')
    yield* fs.makeDirectory(reader)
    yield* fs.utimes(reader, 1000, 1000)
    const keepers = path.join(home, 'agent-runtimes', 'keepers')
    const record = path.join(keepers, 'open-session.json')
    yield* fs.makeDirectory(keepers, { recursive: true })
    yield* fs.writeFileString(record, '{}')
    assert.isEmpty((yield* visit()).items)
    assert.isEmpty((yield* visit(receipt)).items)
    assert.isTrue(yield* fs.exists(reader))
    assert.strictEqual(yield* fs.readFileString(file), data)

    // Once the session ended and its record is gone, the same marker no longer blocks the clean-up.
    yield* fs.remove(record)
    assert.lengthOf((yield* visit(receipt)).items, 1)
    assert.isFalse(yield* fs.exists(reader))
    assert.isFalse(yield* fs.exists(file))
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it.live('names the cause when a live lock or the free-space floor blocks a restore, not one message for both', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profile, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    yield* fs.writeFileString(path.join(dir, session + '.jsonl'), '{}\n')
    const lock = path.join(profile, '.notre-retention-lock')
    yield* fs.makeDirectory(lock)
    yield* fs.writeFileString(path.join(lock, 'owner'), String(host.pid))
    const locked = yield* Effect.flip(Effect.scoped(holdTranscript(home, profile, ['--resume', session])))
    assert.strictEqual(locked._tag, 'TranscriptUnavailable')
    assert.include(locked.message, 'locked')
    yield* fs.remove(lock, { recursive: true })
    const [entry] = yield* transcriptFiles(profile)
    if (!entry) return assert.fail('missing scratch transcript')
    const space = yield* Effect.flip(convertTranscript(entry).pipe(Effect.provideService(TranscriptFreeFloor, Number.MAX_SAFE_INTEGER)))
    assert.strictEqual(space._tag, 'TranscriptUnavailable')
    assert.include(space.message, 'free disk space')
    assert.notStrictEqual(space.message, locked.message)
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

/** The error a held lock gives: the shape `lockProfile` fails with, so `awaitLock` reads it as a lock held by a live process. */
const heldLock = Effect.fail({ reason: { _tag: 'AlreadyExists' as const } })

it.effect('waits up to 15 s for a lock a live process holds, and a lock freed in time lets the next attempt through', () =>
  Effect.gen(function* () {
    let freed = false
    let attempts = 0
    const attempt = Effect.suspend(() => {
      attempts += 1
      return freed ? Effect.void : heldLock
    })
    const early = yield* Effect.forkChild(awaitLock(attempt))
    yield* TestClock.adjust('5 seconds')
    freed = true
    yield* TestClock.adjust('1 second')
    assert.isTrue(Exit.isSuccess(yield* Fiber.await(early)))

    freed = false
    attempts = 0
    const late = yield* Effect.forkChild(Effect.flip(awaitLock(attempt)))
    yield* TestClock.adjust('14 seconds')
    assert.isUndefined(late.pollUnsafe())
    yield* TestClock.adjust('2 seconds')
    const error = yield* Fiber.join(late)
    assert.strictEqual(error.reason._tag, 'AlreadyExists')
    assert.isAtLeast(attempts, 50)
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live('a lock whose pid now belongs to a process that started after the lock was written is taken over', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    yield* fs.makeDirectory(profile, { recursive: true })
    const lock = path.join(profile, '.notre-retention-lock')
    yield* fs.makeDirectory(lock)
    // The pid is alive (this process) but the lock was written in 1970, before this process started: the number was reused.
    yield* fs.writeFileString(path.join(lock, 'owner'), String(host.pid))
    yield* fs.utimes(lock, 1000, 1000)
    const taken = yield* Effect.exit(Effect.scoped(lockProfile(profile)))
    assert.isTrue(Exit.isSuccess(taken))
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it.live('a lease this process holds stays held when its mtime is set back, as after a clock jump', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    yield* fs.makeDirectory(profile, { recursive: true })
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* holdTranscript(home, profile, [])
        const [name] = (yield* fs.readDirectory(profile)).filter(entry => entry.startsWith(readerPrefix))
        if (!name) return assert.fail('missing lease')
        const lease = path.join(profile, name)
        // The server's own pid, written 1970: a clock set forward makes the process look younger than its lease.
        yield* fs.utimes(lease, 1000, 1000)
        assert.isFalse(yield* staleMarker(lease))
      }),
    )
  }).pipe(Effect.scoped, anyDisk, noLockWait, Effect.provide(NodeServices.layer)),
)

it.live('an interrupt ends a wait for a lock a live process holds at once, and leaves no lease behind', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    yield* fs.makeDirectory(profile, { recursive: true })
    const lock = path.join(profile, '.notre-retention-lock')
    yield* fs.makeDirectory(lock)
    yield* fs.writeFileString(path.join(lock, 'owner'), String(host.pid))
    // The turn logs that it waits for the lock before it waits: the interrupt comes after that, never before the wait starts.
    const waitingNow = yield* Deferred.make<void>()
    const logger = Logger.make<unknown, void>(options => {
      if (String(options.message).includes('held by a live process')) Deferred.doneUnsafe(waitingNow, Effect.void)
    })
    // The lock is held by this live process, so the turn waits a minute for it; the interrupt must not wait that minute out.
    const waiting = yield* Effect.forkChild(
      Effect.scoped(holdTranscript(home, profile, [])).pipe(
        Effect.provideService(TranscriptLockWait, Duration.minutes(1)),
        anyDisk,
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    )
    yield* Deferred.await(waitingNow)
    yield* Fiber.interrupt(waiting)
    const leases = (yield* fs.readDirectory(profile)).filter(entry => entry.startsWith(readerPrefix))
    assert.deepStrictEqual(leases, [])
    assert.isTrue(yield* fs.exists(lock))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
