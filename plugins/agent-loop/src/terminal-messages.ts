import type { Message } from '@notrecode/threads/contracts'
import { ScheduledLates } from '@notrecode/threads/scheduled-late'
import { ContextReminder } from './context-reminder.ts'
import { QuestionAnswers } from './question-answers.ts'
import { SubagentQuestions } from './subagent-question.ts'

/**
 * How a terminal reads the messages the loop writes for its agent: the terminal UI's transcript and the history a resumed
 * REPL prints say the same words, from this one module. The web page draws the same parts with its own rows.
 */
export class TerminalMessages {
  /** The quiet line a message stands for, undefined when it is no context reminder; its times written at `now`. */
  static readonly notice = (parts: Message['parts'], now: number): string | undefined => ContextReminder.lineFor(parts, now)

  /** Each question and what was answered, one line each, undefined when the message holds no answers. */
  static readonly answers = (parts: Message['parts']): string | undefined => QuestionAnswers.linesFor(parts)

  /** Who asks, each question and its choices, undefined when the message is no question of a subagent. */
  static readonly subagentQuestion = (parts: Message['parts']): string | undefined => SubagentQuestions.linesFor(parts)

  /** That a scheduled message went out late, undefined for every other message. */
  static readonly sentLate = (message: Pick<Message, 'at' | 'parts'>): string | undefined => ScheduledLates.lineOf(message)
}
