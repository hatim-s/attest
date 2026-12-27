import { describe, expect, it } from 'vitest';
import { readValue } from '../read-value.js';

const user = { role: 'user', content: 'Where is my order?' };

describe('readValue', () => {
  it('shows a string as text and other data as JSON', () => {
    expect(readValue('Hello\nthere')).toEqual({ kind: 'text', text: 'Hello\nthere' });
    expect(readValue({ total: 3 })).toEqual({ kind: 'json', text: '{\n  "total": 3\n}' });
    expect(readValue(null)).toEqual({ kind: 'json', text: 'null' });
    expect(readValue([])).toEqual({ kind: 'json', text: '[]' });
  });

  it('reads messages from a bare list and from a `messages` field', () => {
    const messages = [{ role: 'user', text: 'Where is my order?', rest: undefined }];

    expect(readValue([user])).toEqual({ kind: 'messages', messages, rest: undefined });
    expect(readValue({ messages: [user] })).toEqual({
      kind: 'messages',
      messages,
      rest: undefined,
    });
  });

  it('keeps every field a message view leaves out', () => {
    const call = { id: 'c1', name: 'lookup' };

    const shown = readValue({
      messages: [
        { role: 'assistant', content: null, tool_calls: [call] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'See this' },
            { type: 'image', url: 'x' },
          ],
        },
      ],
      locale: 'en',
    });

    if (shown.kind !== 'messages') throw new Error('expected messages');

    expect(JSON.parse(shown.rest ?? '')).toEqual({ locale: 'en' });
    expect(shown.messages.map((message) => message.text)).toEqual(['', 'See this']);
    expect(JSON.parse(shown.messages[0]?.rest ?? '')).toEqual({ tool_calls: [call] });
    expect(JSON.parse(shown.messages[1]?.rest ?? '')).toEqual({
      content: [{ type: 'image', url: 'x' }],
    });
  });

  it('treats a list as data when any item is not a message', () => {
    expect(readValue([user, { role: 'admin', name: 'Sam' }]).kind).toBe('json');
    expect(readValue([{ role: 'admin', content: 7 }]).kind).toBe('json');
    expect(readValue({ messages: ['hi'] }).kind).toBe('json');
  });
});
