import * as Effect from 'effect/Effect';
import type { CallerPath } from '@tasdiq/local';
import { TasdiqCliError } from '../../errors/cli-error.js';
import { ask, requiredInput, type PromptContext } from '../shared/required-input.js';

type DefaultPrompt = {
  value?: string;
  question: string;
  /** Shown in brackets and used for an empty answer or a non-interactive command. */
  fallback: string;
};

type ChoicePrompt<Choice extends string> = {
  question: string;
  choices: readonly [Choice, ...Choice[]];
  fallback: Choice;
  /** The flag that answers the same question, when there is one. */
  path?: CallerPath;
};

/** Returns a flag value, or asks with a documented default. */
const promptDefault = Effect.fn('promptDefault')(function* (
  context: PromptContext,
  { value, question, fallback }: DefaultPrompt,
) {
  if (value?.trim()) return value.trim();

  if (!context.interactive) return fallback;

  return (yield* ask(context, `${question} [${fallback}]: `)).trim() || fallback;
});

/** Returns a flag value, or asks and treats an empty answer as no value. */
const promptOptional = Effect.fn('promptOptional')(function* (
  value: string | undefined,
  question: string,
  context: PromptContext,
) {
  if (value?.trim()) return value.trim();

  if (!context.interactive) return undefined;

  const answer = (yield* ask(context, `${question} [none]: `)).trim();

  return answer.length === 0 ? undefined : answer;
});

/** Asks with a default and accepts only one of the listed answers. */
const promptChoice = Effect.fn('promptChoice')(function* <const Choice extends string>(
  context: PromptContext,
  { question, choices, fallback, path }: ChoicePrompt<Choice>,
) {
  const answer = yield* promptDefault(context, { question, fallback });
  const choice = choices.find((candidate) => candidate === answer);

  if (choice !== undefined) return choice;

  return yield* new TasdiqCliError(
    'cli_usage',
    `${question} must be one of ${choices.join(', ')}.`,
    { path },
  );
});

/** Asks for a required wizard value and retains the flag in missing-input diagnostics. */
const promptRequired = (context: PromptContext, path: CallerPath, question: string) =>
  requiredInput(undefined, { path, question: `${question}: ` }, context);

/** Asks for a list and leaves an empty answer undefined for the caller's own default. */
const promptList = Effect.fn('promptList')(function* (context: PromptContext, question: string) {
  const entries = (yield* ask(context, question))
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  return entries.length === 0 ? undefined : entries;
});

export { promptChoice, promptDefault, promptList, promptOptional, promptRequired };
