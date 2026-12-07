/**
 * Outlook-style date buckets for the message list ("Today", "Yesterday",
 * "This week", ...). Pure functions so the list and tests share one rule.
 */

export type DateGroup =
  | 'Pinned'
  | 'Today'
  | 'Yesterday'
  | 'This week'
  | 'Last week'
  | 'This month'
  | 'Last month'
  | 'Older';

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Monday-based week start, matching Outlook's default for most locales. */
function startOfWeek(date: Date): Date {
  const day = startOfDay(date);
  const offset = (day.getDay() + 6) % 7;
  day.setDate(day.getDate() - offset);
  return day;
}

export function dateGroupLabel(iso: string | undefined, now: Date = new Date()): DateGroup {
  const date = iso ? new Date(iso) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) return 'Older';

  const today = startOfDay(now);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const thisWeek = startOfWeek(now);
  const lastWeek = new Date(thisWeek);
  lastWeek.setDate(thisWeek.getDate() - 7);
  const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  const time = date.getTime();
  // Future timestamps (clock skew, scheduled mail) read as today.
  if (time >= today.getTime()) return 'Today';
  if (time >= yesterday.getTime()) return 'Yesterday';
  if (time >= thisWeek.getTime()) return 'This week';
  if (time >= lastWeek.getTime()) return 'Last week';
  if (time >= thisMonth.getTime()) return 'This month';
  if (time >= lastMonth.getTime()) return 'Last month';
  return 'Older';
}

export interface DateGroupable {
  lastMessageAt?: string;
  pinned?: boolean;
}

/**
 * For each item, the header to render above it, or null when it continues the
 * previous item's group. Pinned items form their own group.
 */
export function dateGroupHeaders<T extends DateGroupable>(
  items: readonly T[],
  now: Date = new Date(),
): Array<DateGroup | null> {
  let previous: DateGroup | null = null;
  return items.map((item) => {
    const label: DateGroup = item.pinned ? 'Pinned' : dateGroupLabel(item.lastMessageAt, now);
    if (label === previous) return null;
    previous = label;
    return label;
  });
}
