import { describe, expect, it } from 'vitest';
import { isSuggestionStale, suggestionCopyText } from './quanty-preview';

describe('isSuggestionStale', () => {
  const requested = { subject: 'Plan', body: 'Hi Asha,\nCan we meet?' };

  it('is fresh when nothing changed apart from surrounding whitespace or line endings', () => {
    expect(isSuggestionStale(requested, { subject: 'Plan ', body: 'Hi Asha,\r\nCan we meet?\n' })).toBe(false);
  });

  it('is stale when the body was edited while Quanty was writing', () => {
    expect(isSuggestionStale(requested, { subject: 'Plan', body: 'Hi Asha,\nCan we meet Friday?' })).toBe(true);
  });

  it('is stale when the subject was edited', () => {
    expect(isSuggestionStale(requested, { subject: 'Plan v2', body: requested.body })).toBe(true);
  });
});

describe('suggestionCopyText', () => {
  it('copies only the body when the subject is unchanged', () => {
    expect(suggestionCopyText({ subject: 'Plan', body: '  Hello\r\nthere  ' }, 'Plan')).toBe('Hello\nthere');
  });

  it('adds a Subject line when the suggestion changes the subject', () => {
    expect(suggestionCopyText({ subject: 'New plan', body: 'Hello' }, 'Plan')).toBe('Subject: New plan\n\nHello');
  });

  it('never adds an empty Subject line', () => {
    expect(suggestionCopyText({ subject: '  ', body: 'Hello' }, 'Plan')).toBe('Hello');
  });
});
