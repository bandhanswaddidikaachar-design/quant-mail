import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const cardSource = readFileSync(
  new URL('../apps/mobile/src/components/ThreadCard.tsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

const between = (start: string, end: string): string => {
  const from = cardSource.indexOf(start);
  const to = cardSource.indexOf(end, from + start.length);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(-1);
  return cardSource.slice(from, to);
};

describe('ThreadCard preview readability (Wave 69)', () => {
  it('cleans and bounds previews before rendering two lines', () => {
    expect(cardSource).toContain('const MAX_PREVIEW_CHARS = 120;');
    expect(cardSource).toContain('function cleanPreviewText(');
    expect(cardSource).toContain('function subjectPreview(');
    expect(cardSource).toContain('function snippetPreview(');
    expect(cardSource).toContain('clean.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()');
    expect(cardSource).toContain("snippetPreview(thread.snippet, 'No preview text')");
    expect(cardSource).toContain("snippetPreview(snippet, 'No content yet')");
    expect(cardSource.match(/numberOfLines=\{2\}/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('speaks row state, preview, and visual metadata in the accessible name', () => {
    const helper = between('function threadRowAccessibilityLabel(', 'function specFor(');
    for (const state of ['Selected', 'Unread', 'Flagged', 'Pinned']) {
      expect(helper).toContain(`'${state}'`);
    }
    expect(helper).toContain('input.riskLabel');
    expect(helper).toContain('snippetPreview(input.snippet');
    expect(helper).toContain('input.messageCount > 1');
    expect(helper).toContain('input.hasAttachment');
    expect(helper).toContain('input.snoozed');
    expect(helper).toContain('parts.join(');

    const card = between('export function ThreadCard(', 'export function DraftRow(');
    expect(card).toContain('const rowLabel = threadRowAccessibilityLabel({');
    expect(card).toContain('accessibilityLabel={rowLabel}');
    expect(card).toContain('snippet: thread.snippet');
  });

  it('keeps draft preview, date, and delete action in the draft accessible name', () => {
    const draft = between('export function DraftRow(', 'const SKELETON_WIDTHS');
    expect(draft).toContain('accessibilityLabel={`Draft to ${cleanPreviewText(recipientText)');
    expect(draft).toContain("snippetPreview(snippet, 'No content yet')");
    expect(draft).toContain('formatMailDate(draft.updatedAt)');
    expect(draft).toContain('accessibilityHint="Tap to continue editing, swipe to delete"');
    expect(draft).toContain("accessibilityActions={[{ name: 'delete', label: 'Delete draft' }]}");
    expect(draft).toContain("if (event.nativeEvent.actionName === 'delete') onDelete(draft);");
  });
});

describe('ThreadCard accessible actions and gestures retained (Wave 69)', () => {
  it('keeps swipe physics, release resolution, and folder-aware action ordering', () => {
    expect(cardSource).toContain('rn.PanResponder.create');
    expect(cardSource).toContain('decideSwipe(');
    expect(cardSource).toContain('resolveRelease(');
    expect(cardSource).toContain('usableSwipeActions(');
    expect(cardSource).toContain('accessibilityActionOrder(');
    expect(cardSource).toContain('onSwipeStart');
  });

  it('keeps row accessibility actions, canonical labels, and selection-mode guards', () => {
    const actions = between('function a11yLabel(', 'interface SwipeRowProps');
    expect(actions).toContain("return 'Move to Trash';");
    expect(actions).toContain("return thread.unread ? 'Mark as read' : 'Mark as unread';");

    const card = between('export function ThreadCard(', 'export function DraftRow(');
    expect(card).toContain('accessibilityActions={[');
    expect(card).toContain('onAccessibilityAction={');
    expect(card).toContain("const selectActionName = 'select';");
    expect(card).toContain('A11Y_ACTION[name]');
    expect(card).toContain('if (action && !selectionMode) onAction(action, thread);');
    expect(card).toContain('accessibilityState={{ selected }}');
    expect(card).toContain('accessibilityRole="checkbox"');
  });

  it('hides decorative metadata icons and exposes flag state', () => {
    const card = between('export function ThreadCard(', 'export function DraftRow(');
    for (const icon of ['<PinIcon size={12}', '<ShieldAlert size={13}', '<Clock size={12}', '<Paperclip size={13}']) {
      const at = card.indexOf(icon);
      expect(at).toBeGreaterThan(-1);
      const wrapper = card.slice(Math.max(0, at - 320), at);
      expect(wrapper).toContain('accessible={false}');
      expect(wrapper).toContain('accessibilityElementsHidden');
      expect(wrapper).toContain('importantForAccessibility="no-hide-descendants"');
    }
    expect(card).not.toContain('accessibilityLabel="Pinned"');
    expect(card).not.toContain('accessibilityLabel="Has attachments"');
    expect(card).toContain("accessibilityLabel={thread.flagged ? 'Remove flag' : 'Flag conversation'}");
    expect(card).toContain('accessibilityState={{ disabled: selectionMode, selected: thread.flagged }}');
    expect(card).toContain('disabled={selectionMode}');
  });

  it('retains the 44pt flag hit target and flexible row height', () => {
    const styles = between('const useStyles = makeStyles', 'labelMore:');
    expect(styles).toContain('minWidth: 44');
    expect(styles).toContain('minHeight: 44');
    expect(styles).toContain('minHeight: 64');
    expect(styles).not.toMatch(/height:\s*64/);
  });
});
