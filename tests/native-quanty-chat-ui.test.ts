import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  parseQuantyMarkdown, quantyMarkdownToPlainText, safeQuantyLink, type QuantyBlockNode, type QuantyInlineNode,
} from '../apps/mobile/src/lib/quanty-markdown.js';
import {
  canRetryQuantyChat, createQuantyChatState, isSourcesExpanded, prepareQuantySend, quantyChatHistory,
  quantyChatReducer, quantySheetPadding, turnCopyKey, type QuantyChatTurnLike,
} from '../apps/mobile/src/lib/quanty-chat-state.js';
import { quantyRequest } from '../apps/mobile/src/lib/quanty-chat.js';

function inlineText(nodes: QuantyInlineNode[]): string {
  return nodes.map((n) => (n.kind === 'text' || n.kind === 'code' ? n.text : inlineText(n.children))).join('');
}

/** Text of the inline children of a paragraph or heading block; throws if the block has another shape. */
function blockText(block: QuantyBlockNode | undefined): string {
  if (!block || (block.kind !== 'paragraph' && block.kind !== 'heading')) {
    throw new Error('expected a paragraph or heading block, got ' + (block ? block.kind : 'nothing'));
  }
  return inlineText(block.children);
}

/** Inline node kinds of a paragraph block; throws if the block is not a paragraph. */
function paragraphKinds(block: QuantyBlockNode | undefined): string[] {
  if (!block || block.kind !== 'paragraph') throw new Error('expected a paragraph, got ' + (block ? block.kind : 'nothing'));
  return block.children.map((n) => n.kind);
}

function allLinks(source: string): string[] {
  const out: string[] = [];
  const walk = (nodes: QuantyInlineNode[]) => nodes.forEach((n) => {
    if (n.kind === 'link') out.push(n.href);
    if (n.kind === 'link' || n.kind === 'strong' || n.kind === 'emphasis') walk(n.children);
  });
  for (const block of parseQuantyMarkdown(source)) {
    if (block.kind === 'paragraph' || block.kind === 'heading') walk(block.children);
    if (block.kind === 'list') block.items.forEach(walk);
  }
  return out;
}

describe('native Quanty safe link allowlist', () => {
  it.each([
    ['https://example.com/a?b=1', 'https://example.com/a?b=1'],
    ['HTTPS://Example.com', 'https://example.com/'],
    ['mailto:a@example.test', 'mailto:a@example.test'],
    ['MAILTO:a@example.test?subject=Hi', 'mailto:a@example.test?subject=Hi'],
  ])('accepts %s', (raw, expected) => {
    expect(safeQuantyLink(raw)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'java\tscript:alert(1)', ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox', 'file:///etc/passwd',
    '//evil.example', 'http://example.com', 'https:// evil', 'https://user:pw@example.com',
    'https://exa\u0000mple.com', 'mailto:', 'mailto:not-an-address', 'ftp://example.com', '',
    'intent://scan#Intent;end', 'quantmail://settings', 'mailto:a\\@example.test', 'mailto:a@exa<mple.test',
  ])('rejects %j', (raw) => {
    expect(safeQuantyLink(raw)).toBeNull();
  });
});

describe('native Quanty link allowlist without a usable URL class', () => {
  // React Native's built-in URL throws "not implemented" from its getters. The allowlist must not
  // depend on the URL class at all, or every assistant link would silently become plain text.
  const realUrl = globalThis.URL;
  beforeEach(() => {
    class BrokenUrl {
      get protocol(): string { throw new Error('not implemented'); }
      get hostname(): string { throw new Error('not implemented'); }
      get username(): string { throw new Error('not implemented'); }
      get password(): string { throw new Error('not implemented'); }
      get href(): string { throw new Error('not implemented'); }
    }
    (globalThis as { URL: unknown }).URL = BrokenUrl;
  });
  afterEach(() => { (globalThis as { URL: unknown }).URL = realUrl; });

  it('still accepts good links', () => {
    expect(safeQuantyLink('https://example.com/x')).toBe('https://example.com/x');
    expect(safeQuantyLink('https://Example.com')).toBe('https://example.com/');
    expect(safeQuantyLink('https://example.com:8443/a?b=1#c')).toBe('https://example.com:8443/a?b=1#c');
    expect(safeQuantyLink('https://example.com?q=1')).toBe('https://example.com/?q=1');
    expect(safeQuantyLink('mailto:a@example.test')).toBe('mailto:a@example.test');
    expect(allLinks('See [docs](https://example.com/x)')).toEqual(['https://example.com/x']);
  });

  it.each([
    'https://user:pw@example.com', 'https://user@example.com', 'https://example.com\\@evil.example',
    'https://example.com:0/', 'https://example.com:99999/', 'https://example.com:80a/', 'https://:443/',
    'https:///path', 'https://-bad.example/', 'https://exa mple.com', 'https://exa_mple.com',
    'https://\u0435xample.com', 'https://example.com/\u202e', 'http://example.com',
    'javascript:alert(1)', 'java\tscript:alert(1)',
  ])('rejects %j', (raw) => {
    expect(safeQuantyLink(raw)).toBeNull();
  });
});

describe('native Quanty markdown parser', () => {
  it('does not let a stripped control character turn a rejected target into a link', () => {
    for (const bad of [
      '[test](https://exam\u0000ple.com)', '[x](java\u0000script:alert(1))', '[x](https://example.com/\u0001)',
      '[x](https://example.com/\u007f)', '[x](mailto:a\u0000@example.test)', '[x](mailto:a\\@example.test)',
      '[x](https://example.com\\evil)',
    ]) {
      expect(allLinks(bad)).toEqual([]);
    }
    // The NUL itself never reaches rendered text.
    const block = parseQuantyMarkdown('[test](https://exam\u0000ple.com)')[0];
    expect(blockText(block)).toBe('[test](https://example.com)');
    expect(allLinks('a\u0000b [ok](https://example.com)')).toEqual(['https://example.com/']);
    const code = parseQuantyMarkdown('`a\u0000b`\n\n```\nx\u0000y\n```');
    expect(blockText(code[0])).toBe('ab');
    expect(code[1]).toEqual({ kind: 'code', text: 'xy' });
  });
  it('parses paragraphs, headings, lists, inline styles and fenced code', () => {
    const blocks = parseQuantyMarkdown([
      '## Today', '', 'You have **3 unread** and *one* `OTP`.', '',
      '- First', '* Second', '', '1. One', '2. Two', '', '```', '<b>x</b>', '```',
    ].join('\n'));
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'code']);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 2 });
    const para = blocks[1];
    expect(paragraphKinds(para)).toEqual(
      ['text', 'strong', 'text', 'emphasis', 'text', 'code', 'text'],
    );
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: false });
    expect(blocks[3]).toMatchObject({ kind: 'list', ordered: true, start: 1 });
    expect(blocks[4]).toEqual({ kind: 'code', text: '<b>x</b>' });
  });

  it('keeps raw HTML and entities as literal text', () => {
    for (const hostile of [
      '<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '<a href="javascript:alert(1)">x</a>',
      '&lt;b&gt;bold&lt;/b&gt;', '<iframe src="https://evil.example"></iframe>',
    ]) {
      const blocks = parseQuantyMarkdown(hostile);
      expect(blocks).toHaveLength(1);
      const block = blocks[0];
      expect(block?.kind).toBe('paragraph');
      expect(blockText(block)).toBe(hostile);
      expect(allLinks(hostile)).toEqual([]);
    }
  });

  it('renders allowlisted links only and leaves unsafe ones as text', () => {
    expect(allLinks('See [docs](https://example.com/x) and [mail](mailto:a@example.test)')).toEqual([
      'https://example.com/x', 'mailto:a@example.test',
    ]);
    for (const bad of ['[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,hi)', '[x](//evil)', '[x](http://plain.example)']) {
      expect(allLinks(bad)).toEqual([]);
      const block = parseQuantyMarkdown(bad)[0];
      expect(blockText(block)).toBe(bad);
    }
    // A link label cannot smuggle a nested link.
    expect(allLinks('[[a](https://in.example)](https://out.example)').length).toBeLessThanOrEqual(1);
  });

  it('tolerates unterminated markers without throwing', () => {
    for (const input of ['**bold', '*em', '[x](', '`', '```\nunterminated', '[label]', '** **', 'a * b * c']) {
      expect(() => parseQuantyMarkdown(input)).not.toThrow();
      expect(quantyMarkdownToPlainText(input).length).toBeGreaterThan(0);
    }
    const unterminated = parseQuantyMarkdown('**bold')[0];
    expect(blockText(unterminated)).toBe('**bold');
  });

  it('bounds the quadratic repeats: backtick spans and unmatched emphasis openers', () => {
    for (const n of [2000, 8000, 20000]) {
      const inputs = ['`x`'.repeat(n), '* aaa'.repeat(n), '**a *b '.repeat(n), '[a](b '.repeat(n), '`` ` '.repeat(n)];
      for (const input of inputs) {
        const started = Date.now();
        const blocks = parseQuantyMarkdown(input);
        expect(Date.now() - started).toBeLessThan(400);
        expect(blocks.length).toBeGreaterThan(0);
      }
    }
    // Past the work budget the remainder is literal text, never dropped.
    const block = parseQuantyMarkdown('x ' + '* aaa'.repeat(20000))[0];
    expect(blockText(block)).toContain('* aaa');
    const listed = parseQuantyMarkdown('* aaa'.repeat(20000))[0];
    expect(listed?.kind).toBe('list');
    const firstItem = listed && listed.kind === 'list' ? listed.items[0] : undefined;
    expect(firstItem ? inlineText(firstItem) : '').toContain('* aaa');
  });

  it('still parses ordinary spans under the budget', () => {
    const block = parseQuantyMarkdown('`a` and `b` and **c** and *d*')[0];
    expect(paragraphKinds(block)).toEqual(
      ['code', 'text', 'code', 'text', 'strong', 'text', 'emphasis'],
    );
  });

  it('handles pathological input in bounded time', () => {
    const inputs = [
      '*'.repeat(10000), '['.repeat(10000), '`'.repeat(10000), '**a'.repeat(4000),
      '[a]('.repeat(3000), 'x'.repeat(50000), '- '.repeat(5000), '_*`['.repeat(5000),
    ];
    const started = Date.now();
    for (const input of inputs) {
      expect(() => parseQuantyMarkdown(input)).not.toThrow();
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('copies plain text without markdown markers but keeps link targets', () => {
    expect(quantyMarkdownToPlainText('**Hi** see [docs](https://example.com)\n\n- a\n- b')).toBe(
      'Hi see docs (https://example.com/)\n\n\u2022 a\n\n\u2022 b',
    );
  });
});

type Turn = QuantyChatTurnLike;

describe('native Quanty chat state: Retry, New chat, history', () => {
  const start = (state: ReturnType<typeof createQuantyChatState<Turn>>, text: string, retry = false) => {
    const prepared = prepareQuantySend(state.turns, text, { retry, previousPrompt: state.lastPrompt, id: `u${state.turns.length}` });
    expect(prepared).not.toBeNull();
    return { prepared: prepared!, state: quantyChatReducer(state, { type: 'request-start', retry, userTurn: prepared!.userTurn, prompt: prepared!.prompt }) };
  };

  it('retry re-sends the last user prompt without duplicating it', () => {
    let state = quantyChatReducer(createQuantyChatState<Turn>(), { type: 'set-input', value: ' Summarize ' });
    let step = start(state, state.input);
    state = step.state;
    expect(state.input).toBe('');
    expect(state.turns).toHaveLength(1);
    state = quantyChatReducer(state, { type: 'request-failure', message: 'Could not reach Quanty.' });
    expect(canRetryQuantyChat(state)).toBe(true);

    step = start(state, state.lastPrompt!.text, true);
    expect(step.prepared.userTurn).toBeUndefined();
    expect(step.state.turns).toHaveLength(1);
    expect(step.prepared.history).toEqual([{ role: 'user', content: 'Summarize' }]);
    expect(quantyRequest({ messages: step.prepared.history })?.messages).toHaveLength(1);
    expect(canRetryQuantyChat(step.state)).toBe(false);
  });

  it('keeps the shortcut intent for retry without stamping it on the user turn', () => {
    const prepared = prepareQuantySend<Turn>([], 'Clean up inbox', { intent: 'cleanup', id: 'u1' })!;
    expect(prepared.userTurn).toEqual({ id: 'u1', role: 'user', content: 'Clean up inbox' });
    let state = quantyChatReducer(createQuantyChatState<Turn>(), { type: 'request-start', retry: false, userTurn: prepared.userTurn, prompt: prepared.prompt });
    state = quantyChatReducer(state, { type: 'request-failure', message: 'x' });
    const retry = prepareQuantySend(state.turns, state.lastPrompt!.text, { retry: true, previousPrompt: state.lastPrompt })!;
    expect(retry.prompt).toEqual({ text: 'Clean up inbox', intent: 'cleanup' });
  });

  it('refuses retry when the last turn is not the failed prompt', () => {
    const turns: Turn[] = [{ id: 'u1', role: 'user', content: 'a' }, { id: 'a1', role: 'assistant', content: 'b' }];
    expect(prepareQuantySend(turns, 'a', { retry: true })).toBeNull();
    const state = { ...createQuantyChatState<Turn>(), turns, error: 'x', errorRetryable: true, lastPrompt: { text: 'a' } };
    expect(canRetryQuantyChat(state)).toBe(false);
    const firstOnly: Turn[] = [{ id: 'u1', role: 'user', content: 'a' }];
    expect(canRetryQuantyChat({ ...state, turns: firstOnly, errorRetryable: false })).toBe(false);
    expect(canRetryQuantyChat({ ...state, turns: firstOnly, sending: true })).toBe(false);
  });

  it('never sends failed turns back as history and keeps the last message a user turn', () => {
    const turns: Turn[] = [
      { id: 'u1', role: 'user', content: 'a' }, { id: 'a1', role: 'assistant', content: 'oops', failed: true },
      { id: 'u2', role: 'user', content: 'b' }, { id: 'a2', role: 'assistant', content: 'ok' },
    ];
    const prepared = prepareQuantySend(turns, 'c', { id: 'u3' })!;
    expect(prepared.history).toEqual([
      { role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'c' },
    ]);
    expect(quantyChatHistory(turns).some((m) => m.content === 'oops')).toBe(false);
  });

  it('does not clear a half-written message when a chip is tapped', () => {
    let state = quantyChatReducer(createQuantyChatState<Turn>(), { type: 'set-input', value: 'my draft' });
    const prepared = prepareQuantySend(state.turns, 'Summarize my inbox', { id: 'u1' })!;
    state = quantyChatReducer(state, { type: 'request-start', retry: false, userTurn: prepared.userTurn, prompt: prepared.prompt });
    expect(state.input).toBe('my draft');
  });

  it('new chat resets turns, input, error, copy and source state', () => {
    let state = createQuantyChatState<Turn>();
    state = quantyChatReducer(state, { type: 'set-input', value: 'x' });
    state = quantyChatReducer(state, { type: 'request-start', retry: false, userTurn: { id: 'u1', role: 'user', content: 'x' }, prompt: { text: 'x' } });
    state = quantyChatReducer(state, { type: 'request-success', assistantTurn: { id: 'a1', role: 'assistant', content: 'y' } });
    state = quantyChatReducer(state, { type: 'copied', key: turnCopyKey('a1', 'reply') });
    state = quantyChatReducer(state, { type: 'toggle-sources', turnId: 'a1' });
    expect(isSourcesExpanded(state, 'a1')).toBe(true);
    state = quantyChatReducer(state, { type: 'new-chat' });
    expect(state).toEqual(createQuantyChatState());
  });

  it('stop is a neutral state with Retry, not an error', () => {
    let state = createQuantyChatState<Turn>();
    state = quantyChatReducer(state, { type: 'request-start', retry: false, userTurn: { id: 'u1', role: 'user', content: 'x' }, prompt: { text: 'x' } });
    state = quantyChatReducer(state, { type: 'request-stopped' });
    expect(state).toMatchObject({ sending: false, error: null, stopped: true });
    expect(canRetryQuantyChat(state)).toBe(true);
    const sent = quantyChatReducer(state, { type: 'request-start', retry: true, prompt: { text: 'x' } });
    expect(sent.stopped).toBe(false);
    expect(sent.turns).toHaveLength(1);
    expect(quantyChatReducer(state, { type: 'request-failure', message: 'down' }).stopped).toBe(false);
    expect(quantyChatReducer(state, { type: 'new-chat' }).stopped).toBe(false);
    expect(canRetryQuantyChat(createQuantyChatState<Turn>())).toBe(false);
  });

  it('a copy failure is not retryable and does not end an in-flight request', () => {
    let state = createQuantyChatState<Turn>();
    state = quantyChatReducer(state, { type: 'request-start', retry: false, userTurn: { id: 'u1', role: 'user', content: 'x' }, prompt: { text: 'x' } });
    state = quantyChatReducer(state, { type: 'local-error', message: 'Could not copy the reply.' });
    expect(state.sending).toBe(true);
    expect(state.error).toBe('Could not copy the reply.');
    expect(canRetryQuantyChat(state)).toBe(false);
    state = quantyChatReducer(state, { type: 'request-failure', message: 'Down' });
    expect(canRetryQuantyChat(state)).toBe(true);
  });

  it('toggles sources per turn', () => {
    let state = quantyChatReducer(createQuantyChatState<Turn>(), { type: 'toggle-sources', turnId: 'a1' });
    expect(isSourcesExpanded(state, 'a1')).toBe(true);
    expect(isSourcesExpanded(state, 'a2')).toBe(false);
    state = quantyChatReducer(state, { type: 'toggle-sources', turnId: 'a1' });
    expect(isSourcesExpanded(state, 'a1')).toBe(false);
  });
});

describe('native Quanty sheet safe-area padding', () => {
  const base = { sm: 8, base: 16 };
  it('uses the real top inset on Android and not inside the iOS pageSheet', () => {
    expect(quantySheetPadding({ top: 24, bottom: 0, left: 0, right: 0 }, 'android', false, base).headerTop).toBe(32);
    expect(quantySheetPadding({ top: 47, bottom: 34, left: 0, right: 0 }, 'ios', false, base).headerTop).toBe(8);
  });
  it('uses the bottom inset only while the keyboard is hidden', () => {
    expect(quantySheetPadding({ top: 0, bottom: 34, left: 0, right: 0 }, 'ios', false, base).composerBottom).toBe(34);
    expect(quantySheetPadding({ top: 0, bottom: 34, left: 0, right: 0 }, 'ios', true, base).composerBottom).toBe(8);
  });
  it('respects landscape side insets and ignores bogus values', () => {
    expect(quantySheetPadding({ top: 0, bottom: 21, left: 47, right: 47 }, 'ios', false, base).side).toEqual({ left: 47, right: 47 });
    expect(quantySheetPadding({ top: Number.NaN, bottom: -4, left: 0, right: 0 }, 'android', false, base))
      .toEqual({ headerTop: 8, side: { left: 16, right: 16 }, composerBottom: 8 });
  });
});
