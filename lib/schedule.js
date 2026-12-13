// Schedules for recordings ("run this every 6 hours", "every day at 09:00").
// Pure functions so the timing rules can be unit-tested.

export const SCHEDULE_CHOICES = [
  { value: 'off', label: 'Off' },
  { value: 'every:60', label: 'Every hour' },
  { value: 'every:180', label: 'Every 3 hours' },
  { value: 'every:360', label: 'Every 6 hours' },
  { value: 'every:720', label: 'Every 12 hours' },
  { value: 'daily', label: 'Every day at…' },
];

const MIN_EVERY = 15;
const MAX_EVERY = 7 * 24 * 60;

/** Validates a schedule object; returns null for "off". */
export function sanitizeSchedule(s) {
  if (!s || typeof s !== 'object') return null;
  if (s.kind === 'every') {
    const minutes = Math.round(Number(s.minutes));
    if (!Number.isFinite(minutes)) return null;
    return { kind: 'every', minutes: Math.max(MIN_EVERY, Math.min(MAX_EVERY, minutes)) };
  }
  if (s.kind === 'daily') {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s.at || ''));
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    return { kind: 'daily', at: `${m[1].padStart(2, '0')}:${m[2]}` };
  }
  return null;
}

/** The next run time (ms) after `from`, in the browser's local time zone. */
export function nextRunAt(schedule, from = Date.now()) {
  const s = sanitizeSchedule(schedule);
  if (!s) return null;
  if (s.kind === 'every') return from + s.minutes * 60000;
  const [h, m] = s.at.split(':').map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(h, m);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function describeSchedule(schedule) {
  const s = sanitizeSchedule(schedule);
  if (!s) return 'Not scheduled';
  if (s.kind === 'daily') return `Every day at ${s.at}`;
  if (s.minutes % 60 === 0) return s.minutes === 60 ? 'Every hour' : `Every ${s.minutes / 60} hours`;
  return `Every ${s.minutes} minutes`;
}

/** Recordings whose next run is due. */
export function dueMacros(macros, now = Date.now()) {
  return (macros || []).filter((m) => m && m.schedule && sanitizeSchedule(m.schedule) && Number(m.schedule.nextRunAt) <= now);
}
