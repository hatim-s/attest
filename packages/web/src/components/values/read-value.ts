import { isJsonArray, isJsonObject, isString, type JsonValue } from '@attest/contracts';

type Message = { role: string; text: string; rest: string | undefined };

/** How a recorded JSON value is shown. `rest` holds, as JSON, fields the messages leave out. */
type ReadableValue =
  | { kind: 'text'; text: string }
  | { kind: 'messages'; messages: Message[]; rest: string | undefined }
  | { kind: 'json'; text: string };

type JsonFields = Readonly<Record<string, JsonValue>>;

const toJson = (value: JsonValue): string => JSON.stringify(value, null, 2);

const jsonOfRest = (fields: JsonFields): string | undefined =>
  Object.keys(fields).length === 0 ? undefined : toJson(fields);

/** The text of a `{type: 'text', text}` content part, or null for any other part. */
const partText = (part: JsonValue): string | null =>
  isJsonObject(part) && part.type === 'text' && isString(part.text) ? part.text : null;

/**
 * Reads one chat message: a string `role`, and `content` that is a string, a list of parts or
 * null. Text parts join into the text. Anything else, such as tool calls, stays as JSON.
 */
const readMessage = (value: JsonValue): Message | null => {
  if (!isJsonObject(value)) return null;

  const { role, content, ...rest } = value;

  if (!isString(role) || content === undefined) return null;

  if (isString(content)) return { role, text: content, rest: jsonOfRest(rest) };

  if (content === null) return { role, text: '', rest: jsonOfRest(rest) };

  if (!isJsonArray(content)) return null;

  const others = content.filter((part) => partText(part) === null);

  return {
    role,
    text: content
      .map(partText)
      .filter((text) => text !== null)
      .join('\n\n'),
    rest: jsonOfRest(others.length === 0 ? rest : { ...rest, content: others }),
  };
};

const readMessages = (value: JsonValue | undefined): Message[] | null => {
  if (value === undefined || !isJsonArray(value) || value.length === 0) return null;

  const messages = value.map(readMessage);

  // One item that is not a message makes the whole list plain data.
  return messages.every((message) => message !== null) ? messages : null;
};

/**
 * Picks how to show a recorded value: a string as text, a list of messages (bare or under
 * `messages`) as a conversation, and everything else as JSON.
 */
const readValue = (value: JsonValue): ReadableValue => {
  if (isString(value)) return { kind: 'text', text: value };

  const wrapped: JsonFields = isJsonObject(value) ? value : { messages: value };
  const { messages: list, ...rest } = wrapped;
  const messages = readMessages(list);

  return messages === null
    ? { kind: 'json', text: toJson(value) }
    : { kind: 'messages', messages, rest: jsonOfRest(rest) };
};

/** The text the Copy button takes: a string as it is, any other value as JSON. */
const copyText = (value: JsonValue): string => (isString(value) ? value : toJson(value));

export { copyText, readValue, type Message, type ReadableValue };
