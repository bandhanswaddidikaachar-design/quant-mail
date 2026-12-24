import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const screen = read('../apps/mobile/src/screens/EventDetailScreen.tsx');
const calendarApi = read('../apps/mobile/src/lib/api-calendar.ts');
const calendarTypes = read('../apps/mobile/src/lib/calendar-types.ts');

const slice = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  expect(from, `missing start: ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('EventDetailScreen cancelled events (#934)', () => {
  it('relies on getEvent returning cancelled events that the type allows', () => {
    expect(calendarTypes).toContain("status: 'confirmed' | 'cancelled';");
    // Only the list call filters; the by-id call does not, so the screen must handle it.
    expect(slice(calendarApi, 'export async function getEvent', '\n}\n')).not.toContain('cancelled');
    expect(calendarApi).toContain("event.status !== 'cancelled'");
  });

  it('derives cancelled state from the loaded event', () => {
    expect(screen).toContain("const isCancelled = event?.status === 'cancelled';");
  });

  it('shows an accessible cancelled banner and a struck-through title', () => {
    const banner = slice(screen, '{isCancelled ? (\n          <View style={styles.cancelledBanner}', ') : null}');
    expect(banner).toContain('accessibilityRole="alert"');
    expect(banner).toContain('This event was cancelled.');
    expect(screen).toContain("isCancelled ? styles.titleCancelled : null");
    expect(screen).toContain("textDecorationLine: 'line-through'");
  });

  it('hides Join, RSVP and Edit for cancelled events', () => {
    expect(screen).toContain('{event.onlineMeetingUrl && !isCancelled ? (');
    const rsvp = slice(screen, 'Your response:', '</>\n        ) : null}');
    expect(rsvp).toContain('{isCancelled ? null : (\n              <View style={styles.rsvpRow}>');
    const header = slice(screen, '  const header = (', '  if (loading || error || !event)');
    expect(header).toContain('{isCancelled ? null : (\n              <HeaderIconButton label="Edit event"');
  });

  it('keeps Delete, details and attendee list available for cancelled events', () => {
    const header = slice(screen, '  const header = (', '  if (loading || error || !event)');
    const deleteButton = header.indexOf('<HeaderIconButton label="Delete event"');
    expect(deleteButton).toBeGreaterThan(-1);
    // The Delete button is not inside the cancelled gate.
    const gate = header.indexOf('{isCancelled ? null : (');
    const gateEnd = header.indexOf(')}', gate);
    expect(deleteButton).toBeGreaterThan(gateEnd);
    expect(screen).toContain("<Text style={styles.primary}>{event.location}</Text>");
    expect(screen).toContain('{attendees.length} {attendees.length === 1 ? \'attendee\' : \'attendees\'}');
  });

  it('leaves confirmed events unchanged: the RSVP and Join handlers are still wired', () => {
    expect(screen).toContain('onPress={() => void onRespond(option.key)}');
    expect(screen).toContain('onPress={() => void onJoin()}');
  });
});
