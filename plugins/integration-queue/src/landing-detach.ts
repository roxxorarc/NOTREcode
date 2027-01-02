import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Config, Duration, Effect, FileSystem, Option } from 'effect'
import type { QueueConfig } from './landing-config.ts'

/**
 * The consumer's detach seam (2026-12-14): what a turn starts or reads may never be waited on past its window. The stall
 * of that morning was both at once — `tick` spawned main-check through a `capture` that read the shell to EOF and to its
 * exit, while the shell stayed alive as the parent of the `nohup`ed hook, so every restarted consumer hung on its first
 * turn, before composition, with both lanes idle and no ledger row.
 */

/**
 * Starts a hook from the fleet folder and returns at once: its output goes to its own log, its exit is never waited on.
 * Unref'ed, the hook is no longer owned by the caller's scope, so it outlives the consumer that started it, as `nohup` meant.
 */
export const backgroundHook = (input: { readonly fleet: string; readonly command: string; readonly logName: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            'bash',
            ['-c', '(cd "$1" && nohup bash -c "$2" >>"$3" 2>&1 </dev/null &)', 'landq-hook', input.fleet, input.command, input.logName],
            {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
              extendEnv: true,
            },
          ),
        )
        yield* handle.unref
      }),
    )
  }).pipe(Effect.ignore)

/** A word that names a script a command can run: the hooks run `node <script>` or `bash <script>`. */
const scriptWord = /\.(?:ts|mts|cts|js|mjs|cjs|sh|bash|zsh|py|rb|pl)$/u

/** One word of a shell command: its text, whether a quote wrapped it, and whether it ends the word before it. */
interface Word {
  readonly text: string
  readonly quoted: boolean
  readonly separator: boolean
}

/** The words of a shell command, with the separators that end one (`;`, `&`, `|`, a bracket). */
const wordsOf = (command: string): ReadonlyArray<Word> => {
  const words: Array<Word> = []
  let text = ''
  let quoted = false
  let close: string | undefined
  const end = () => {
    if (text !== '') words.push({ text, quoted, separator: false })
    text = ''
    quoted = false
  }
  for (const char of command) {
    if (close !== undefined) {
      if (char === close) close = undefined
      else text += char
      continue
    }
    if (char === "'" || char === '"') {
      close = char
      quoted = true
      continue
    }
    if (';&|()'.includes(char)) {
      end()
      words.push({ text: char, quoted: false, separator: true })
      continue
    }
    if (/\s/u.test(char)) end()
    else text += char
  }
  end()

  return words
}

/** `~/x` and `$HOME/x` as one path from the environment the check runs in; none for a word this machine cannot name. */
const expanded = (word: string, home: Option.Option<string>): Option.Option<string> => {
  const head = word === '~' || word.startsWith('~/') ? '~' : word === '$HOME' || word.startsWith('$HOME/') ? '$HOME' : undefined
  if (head !== undefined) return Option.map(home, root => `${root.replace(/\/+$/u, '')}${word.slice(head.length)}`)

  return word.includes('$') || word.includes('`') ? Option.none() : Option.some(word)
}

/**
 * The scripts a command runs where it runs: the words that name a script file and whose path this machine can name. It
 * stays silent about what it cannot place — a variable or a substitution, `~user`, a folder a `cd` moved to that it cannot
 * resolve, anything an `ssh` hands to another host (quoted or not) — because a hook reported wrongly stops every landing.
 */
const namedScripts = (input: { readonly command: string; readonly folder: string; readonly home: Option.Option<string> }): ReadonlyArray<string> => {
  const named: Array<string> = []
  // The folder the words run in; `undefined` once a `cd` went somewhere this machine cannot name.
  let folder: string | undefined = input.folder
  let awaiting: 'cd' | undefined
  let remote = false
  for (const word of wordsOf(input.command)) {
    if (word.separator) {
      awaiting = undefined
      remote = false
      continue
    }
    if (remote) continue
    if (awaiting === 'cd') {
      awaiting = undefined
      folder = Option.getOrUndefined(Option.filter(expanded(word.text, input.home), found => found.startsWith('/')))
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word.text)) continue
    // Another host's command, quoted or not: none of its words names a file here.
    if (word.text === 'ssh' || word.text.endsWith('/ssh')) {
      remote = true
      continue
    }
    if (word.text === 'cd') {
      awaiting = 'cd'
      continue
    }
    if (word.quoted) continue
    const path = expanded(word.text, input.home)
    if (Option.isNone(path) || !scriptWord.test(path.value)) continue
    if (path.value.startsWith('/')) named.push(path.value)
    else if (folder !== undefined) named.push(`${folder.replace(/\/+$/u, '')}/${path.value}`)
  }

  return named
}

/** A hook whose file the consumer must find before it starts: a path, or a command that runs one. */
interface HookToCheck {
  readonly key: string
  readonly script: Option.Option<string>
  /**
   * Set for a hook whose value is a command (`retake_main`), not a path: the folder the queue runs it from, which a script
   * it names without a folder lives in.
   */
  readonly runsIn?: string
  /** Set for a hook that only warns when its file is gone: a broken retake costs pictures, a stopped queue every landing. */
  readonly warnsOnly?: boolean
}

/** A hook whose file is gone, and whether that stops the consumer (`main_check`, `delete_landed`) or only warns. */
export interface HookGone {
  readonly key: string
  readonly script: string
  readonly refuses: boolean
}

export class HookRules {
  /** A `.ts` hook runs under node, anything else under bash: `bash main-check.ts` kept main-check dead 2026-12-17..20. */
  static command(script: string) {
    return `${script.endsWith('.ts') ? 'node' : 'bash'} '${script.replaceAll("'", "'\\''")}'`
  }

  /** The hooks both consumers check before they start, so neither keeps a key the other refuses. */
  static hooksOf(config: Pick<QueueConfig, 'mainCheck' | 'deleteLanded' | 'retakeMain' | 'fleet'>): ReadonlyArray<HookToCheck> {
    return [
      { key: 'main_check', script: config.mainCheck },
      { key: 'delete_landed', script: config.deleteLanded },
      { key: 'retake_main', script: config.retakeMain, runsIn: config.fleet, warnsOnly: true },
    ]
  }

  /** `key=path does not exist`, the line both consumers print for the hooks a consumer must see. */
  static lines(gone: ReadonlyArray<HookGone>): ReadonlyArray<string> {
    return gone.map(hook => `${hook.key}=${hook.script} does not exist`)
  }

  /** Each configured hook whose file is gone, with whether it stops the consumer; `main_check` and `delete_landed` do. */
  static missing = Effect.fnUntraced(function* (hooks: ReadonlyArray<HookToCheck>) {
    const fs = yield* FileSystem.FileSystem
    // `~` and `$HOME` come from the environment the check runs in, through its `ConfigProvider`, never the process global.
    const home = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
    const refuses = (hook: HookToCheck) => hook.warnsOnly !== true
    const configured = hooks.flatMap(hook =>
      Option.match(hook.script, {
        onNone: () => [],
        onSome: script =>
          hook.runsIn === undefined
            ? [{ key: hook.key, script, refuses: refuses(hook) }]
            : namedScripts({ command: script, folder: hook.runsIn, home }).map(named => ({ key: hook.key, script: named, refuses: refuses(hook) })),
      }),
    )
    const gone = yield* Effect.filter(configured, hook =>
      fs.exists(hook.script).pipe(
        Effect.map(found => !found),
        Effect.orElseSucceed(() => true),
      ),
    )

    return gone
  })
}

/** A read the consumer's turn may not wait on forever: none once it passes `seconds` (a stuck host or ssh). */
export const readWithin = <A, E, R>(input: { readonly seconds: number; readonly effect: Effect.Effect<A, E, R> }): Effect.Effect<Option.Option<A>, E, R> =>
  Effect.timeoutOption(input.effect, Duration.seconds(input.seconds))
