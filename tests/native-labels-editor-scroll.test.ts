import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../apps/mobile/src/components/settings/LabelsModal.tsx', import.meta.url),
  'utf8'
).replace(/\r\n/g, '\n');

const slice = (text: string, start: string, end: string): string => {
  const from = text.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return text.slice(from, to);
};

describe('LabelsModal editor visibility', () => {
  const openBlock = slice(source, '  const openDraft = (next: Draft) => {', '  const load = useCallback');
  const renderBody = slice(source, '  return (\n    <Modal', '</Modal>');

  it('keeps the editor first in the ScrollView and attaches a ref to that ScrollView', () => {
    expect(source).toContain('const scrollRef = useRef<any>(null);');
    expect(renderBody).toContain('<ScrollView\n          ref={scrollRef}');
    expect(renderBody.indexOf('{renderEditor()}')).toBeGreaterThan(renderBody.indexOf('<ScrollView'));
    expect(renderBody.indexOf('{renderEditor()}')).toBeLessThan(renderBody.indexOf('Your labels'));
  });

  it('scrolls to the top animated only when the open counter changes', () => {
    expect(openBlock).toContain('setEditorOpenCount((count) => count + 1);');
    expect(openBlock).toContain('if (editorOpenCount > 0) scrollRef.current?.scrollTo({ y: 0, animated: true });');
    expect(openBlock).toContain('}, [editorOpenCount]);');
  });

  it('does not scroll or bump the counter from typing, colour, cancel or save paths', () => {
    const editor = slice(source, '  const renderEditor = () => {', '  return (\n    <Modal');
    expect(editor).not.toContain('scrollTo');
    expect(editor).not.toContain('setEditorOpenCount');
    expect(editor).not.toContain('openDraft');
    expect(source.match(/setEditorOpenCount\(/g)).toHaveLength(1);
    expect(source.match(/scrollTo\(/g)).toHaveLength(1);
  });

  it('opens the editor through openDraft for both New and row taps, and nowhere else', () => {
    expect(renderBody).toContain('onAction={draft ? undefined : () => openDraft({ ...EMPTY_DRAFT })}');
    expect(renderBody).toMatch(/setActionError\(null\);\n\s+openDraft\(\{ id: label\.id, name: label\.name,/);
    const withoutHelper = source.replace(openBlock, '');
    expect(withoutHelper).not.toMatch(/setDraft\(\{ id:/);
    expect(withoutHelper).not.toMatch(/setDraft\(\{ \.\.\.EMPTY_DRAFT/);
  });

  it('keeps the existing editor accessibility and focus behavior', () => {
    expect(source).toContain('accessibilityLabel="Label name"');
    expect(source).toContain('autoFocus');
    expect(source).toContain('keyboardShouldPersistTaps="handled"');
  });
});
