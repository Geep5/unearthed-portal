// The business runs on Los Angeles time: customer deadlines and the staff digest use its calendar days.

export const BUSINESS_TZ = 'America/Los_Angeles';

const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** Calendar date (YYYY-MM-DD) and hour (0-23) in Los Angeles. */
export function businessClock(at: Date): { date: string; hour: number } {
  const p = parts.formatToParts(at);
  const get = (type: string) => p.find((x) => x.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/**
 * 23:59:59 Los Angeles time on the calendar day of `at`. A customer told "pay by Saturday, December 27" has until the
 * end of that day.
 */
export function endOfBusinessDay(at: Date): Date {
  const { date } = businessClock(at);
  // Pacific time is UTC-8 (PST) or UTC-7 (PDT); exactly one of the two lands on 23:xx of the same local date.
  for (const offset of ['-08:00', '-07:00']) {
    const candidate = new Date(`${date}T23:59:59${offset}`);
    const local = businessClock(candidate);
    if (local.date === date && local.hour === 23) return candidate;
  }
  throw new Error(`No end of day found for ${date}`);
}
