import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const swipe = read('../apps/mobile/src/components/settings/SwipeSettingsModal.tsx');
const labels = read('../apps/mobile/src/components/settings/LabelsModal.tsx');
const blocked = read('../apps/mobile/src/components/settings/BlockedSendersModal.tsx');

/** Reads a style object's balanced body so formatting changes do not break the guard. */
function styleBody(source: string, name: string): string {
  const marker = `${name}: {`;
  const start = source.indexOf(marker);
  expect(start, `style ${name}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start + marker.length - 1; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced style ${name}`);
}

function px(body: string, prop: string): number {
  const match = body.match(new RegExp(`${prop}:\\s*(\\d+)`));
  expect(match, `${prop} in style`).toBeTruthy();
  return Number(match![1]);
}

describe('settings modal touch targets', () => {
  it('swipe row swap/remove actions use at least 44dp targets without losing labels', () => {
    const iconButton = styleBody(swipe, 'iconButton');
    expect(px(iconButton, 'minWidth')).toBeGreaterThanOrEqual(44);
    expect(px(iconButton, 'minHeight')).toBeGreaterThanOrEqual(44);
    expect(swipe).toContain('accessibilityLabel={`Make ${meta.label} the short swipe`}');
    expect(swipe).toContain('accessibilityLabel={`Remove ${meta.label}`}');
    expect(px(styleBody(swipe, 'actionRow'), 'minHeight')).toBeGreaterThanOrEqual(44);
  });

  it('swipe changes still write the local mirror and PUT swipeActions', () => {
    expect(swipe).toContain('persistSwipePrefs(next)');
    expect(swipe).toContain(
      'await savePrefs({ swipeActions: { left: [...next.left], right: [...next.right] } });',
    );
    expect(swipe).toContain("onSave(next);");
  });

  it('label delete, color swatches, and editor buttons use at least 44dp targets', () => {
    const deleteButton = styleBody(labels, 'deleteButton');
    expect(px(deleteButton, 'minWidth')).toBeGreaterThanOrEqual(44);
    expect(px(deleteButton, 'minHeight')).toBeGreaterThanOrEqual(44);
    const swatchHit = styleBody(labels, 'swatchHit');
    expect(px(swatchHit, 'width')).toBeGreaterThanOrEqual(44);
    expect(px(swatchHit, 'height')).toBeGreaterThanOrEqual(44);
    expect(px(styleBody(labels, 'button'), 'minHeight')).toBeGreaterThanOrEqual(44);
    expect(labels).toContain('accessibilityRole="radio"');
    expect(labels).toContain('accessibilityLabel={`Color ${color}`}');
    expect(labels).toContain('accessibilityState={{ selected: active }}');
  });

  it('label delete still confirms before the API delete and keeps label wiring', () => {
    expect(labels).toContain("Alert.alert('Delete label?',");
    expect(labels).toContain("text: 'Delete'");
    expect(labels).toContain("style: 'destructive'");
    expect(labels).toContain('onPress={() => confirmDelete(label)}');
    expect(labels).toContain('await createLabel({ name, color: draft.color });');
    expect(labels).toContain('await updateLabel(draft.id, { name, color: draft.color });');
    expect(labels).toContain('await deleteLabel(label.id);');
  });

  it('blocked add and unblock controls use at least 44dp targets', () => {
    const addButton = styleBody(blocked, 'addButton');
    expect(px(addButton, 'width')).toBeGreaterThanOrEqual(44);
    expect(px(addButton, 'height')).toBeGreaterThanOrEqual(44);
    const unblockButton = styleBody(blocked, 'unblockButton');
    expect(px(unblockButton, 'minWidth')).toBeGreaterThanOrEqual(44);
    expect(px(unblockButton, 'minHeight')).toBeGreaterThanOrEqual(44);
  });
});

describe('blocked senders confirmation', () => {
  it('asks before unblocking and never calls unblockSender straight from the button', () => {
    expect(blocked).toContain("Alert.alert('Unblock sender?',");
    expect(blocked).toContain("text: 'Cancel'");
    expect(blocked).toContain("text: 'Unblock'");
    expect(blocked).toContain("style: 'destructive'");
    expect(blocked).toContain('onPress={() => confirmUnblock(sender.address)}');
    expect(blocked).not.toContain('onPress={() => remove(sender.address)}');
    expect(blocked).toContain('void remove(address);');
    expect(blocked.match(/\bunblockSender\(/g) ?? []).toHaveLength(1);
    expect(blocked.indexOf('await unblockSender(address);')).toBeGreaterThan(
      blocked.indexOf('const remove = async'),
    );
  });

  it('keeps block add validation, accessible labels, and real service calls', () => {
    expect(blocked).toContain('await blockSender(address);');
    expect(blocked).toContain('setSenders(await listBlockedSenders());');
    expect(blocked).toContain('normalizeBlockTarget(draft)');
    expect(blocked).toContain('accessibilityLabel={`Unblock ${sender.address}`}');
    expect(blocked).toContain('accessibilityLabel="Block sender"');
    expect(blocked).toContain('busyAddress === sender.address ? \'Removing...\' : \'Unblock\'');
  });
});
