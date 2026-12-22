/**
 * Pure helpers for the compose Quanty suggestion preview. No DOM or React, so vitest (node) covers them.
 */

/** The draft as it was when a Quanty request started. */
export interface DraftSnapshot {
  subject: string;
  body: string;
}

const normalize = (value: string): string => value.replace(/\r\n?/g, '\n').trim();

/**
 * True when the draft was edited after the request started. Apply replaces the whole body, so a stale
 * suggestion would overwrite those edits; the preview warns before that happens.
 */
export function isSuggestionStale(requested: DraftSnapshot, current: DraftSnapshot): boolean {
  return normalize(requested.body) !== normalize(current.body) || requested.subject.trim() !== current.subject.trim();
}

/** Plain text copied by the preview's Copy button: a Subject line only when the suggestion changes it, then the body. */
export function suggestionCopyText(suggestion: DraftSnapshot, currentSubject: string): string {
  const body = suggestion.body.replace(/\r\n?/g, '\n').trim();
  const subject = suggestion.subject.trim();
  return subject && subject !== currentSubject.trim() ? `Subject: ${subject}\n\n${body}` : body;
}
