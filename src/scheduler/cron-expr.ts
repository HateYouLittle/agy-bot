export interface ParsedCronExpression {
  raw: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const SHORTCUTS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_SHORT_TO_NUM: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseValue(
  token: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsZero = false,
  keepSeven = false,
): number {
  const lowered = token.trim().toLowerCase();
  if (aliases && lowered in aliases) {
    return aliases[lowered];
  }
  if (!/^\d+$/.test(lowered)) {
    throw new Error(`Invalid cron value "${token}"`);
  }
  const num = Number(lowered);
  if (allowSevenAsZero && num === 7) {
    return keepSeven ? 7 : 0;
  }
  if (num < min || num > max) {
    throw new Error(`Cron value "${token}" out of range (${min}-${max})`);
  }
  return num;
}

function parseField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  allowSevenAsZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new Error('Empty cron field');
  }

  const values = new Set<number>();
  const isWildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const piece = part.trim();
    if (!piece) {
      throw new Error(`Empty list item in cron field "${field}"`);
    }

    const slashParts = piece.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax in cron field "${field}"`);
    }
    const base = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const rawStep = slashParts[1].trim();
      if (!/^\d+$/.test(rawStep)) {
        throw new Error(`Invalid step "${slashParts[1]}" in cron field "${field}"`);
      }
      step = Number(rawStep);
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new Error(`Invalid step "${slashParts[1]}" in cron field "${field}"`);
      }
    }

    if (base === '*') {
      for (let v = min; v <= max; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
      continue;
    }

    if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${base}" in cron field "${field}"`);
      }
      const start = parseValue(bounds[0], min, max, aliases, allowSevenAsZero, true);
      const end = parseValue(bounds[1], min, max, aliases, allowSevenAsZero, true);
      if (start > end) {
        throw new Error(`Invalid range "${base}": start > end`);
      }
      for (let v = start; v <= end; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseValue(base, min, max, aliases, allowSevenAsZero, allowSevenAsZero);
    if (slashParts.length === 2) {
      const upper = allowSevenAsZero && single === 7 ? 7 : max;
      for (let v = single; v <= upper; v += step) {
        values.add(allowSevenAsZero && v === 7 ? 0 : v);
      }
    } else {
      values.add(allowSevenAsZero && single === 7 ? 0 : single);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${field}" matched no values`);
  }

  return { values, isWildcard };
}

export function normalizeTimeZone(timeZone?: string): string | undefined {
  const trimmed = timeZone?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto' || trimmed.toLowerCase() === 'local') {
    return undefined;
  }
  // Validate via Intl.DateTimeFormat
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
  } catch {
    throw new Error(`Invalid IANA timeZone "${trimmed}"`);
  }
  return trimmed;
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error('Cron expression cannot be empty');
  }
  const expanded = SHORTCUTS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Expected 5-field cron expression (minute hour day month weekday) or shortcut (@hourly/@daily/@weekly/@monthly), got "${expr}"`,
    );
  }

  const min = parseField(fields[0], 0, 59);
  const hour = parseField(fields[1], 0, 23);
  const dom = parseField(fields[2], 1, 31);
  const month = parseField(fields[3], 1, 12, MONTH_ALIASES);
  const dow = parseField(fields[4], 0, 6, DOW_ALIASES, true);

  return {
    raw: trimmed,
    minutes: min.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

function hasReachableCalendarDate(parsed: ParsedCronExpression): boolean {
  if (parsed.domWildcard || !parsed.dowWildcard) {
    return true;
  }
  for (const month of parsed.months) {
    const maxDay = MAX_DAYS_IN_MONTH[month] ?? 0;
    for (const day of parsed.daysOfMonth) {
      if (day <= maxDay) return true;
    }
  }
  return false;
}

export function validateCronExpression(expr: string, timeZone?: string): ParsedCronExpression {
  const tz = normalizeTimeZone(timeZone);
  const parsed = parseCronExpression(expr);
  if (getNextRunAt(parsed, Date.now(), tz) === null) {
    throw new Error(
      `Cron expression "${expr}" has no reachable execution date within the next 4 years`,
    );
  }
  return parsed;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? '__local__';
  const existing = formatterCache.get(key);
  if (existing) return existing;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  formatterCache.set(key, fmt);
  return fmt;
}

export function getZonedDateParts(date: Date, timeZone?: string): ZonedParts {
  const fmt = getPartsFormatter(timeZone);
  const parts = fmt.formatToParts(date);
  const lookup = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';

  const rawHour = Number(lookup('hour'));
  return {
    year: Number(lookup('year')),
    month: Number(lookup('month')),
    day: Number(lookup('day')),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(lookup('minute')),
    weekday: WEEKDAY_SHORT_TO_NUM[lookup('weekday')] ?? 0,
  };
}

export function matchesCron(
  parsed: ParsedCronExpression,
  date: Date,
  timeZone?: string,
): boolean {
  const tz = normalizeTimeZone(timeZone);
  const parts = getZonedDateParts(date, tz);
  if (!parsed.months.has(parts.month)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.minutes.has(parts.minute)) return false;

  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.weekday);

  if (parsed.domWildcard && parsed.dowWildcard) {
    return true;
  }
  if (parsed.domWildcard) {
    return dowMatch;
  }
  if (parsed.dowWildcard) {
    return domMatch;
  }
  // Standard Vixie cron semantics: OR when both DOM and DOW are restricted
  return domMatch || dowMatch;
}

/**
 * Computes the next trigger timestamp (in ms, aligned to :00 seconds) strictly after `afterMs`.
 */
export function getNextRunAt(
  exprOrParsed: string | ParsedCronExpression,
  afterMs: number,
  timeZone?: string,
): number | null {
  const parsed =
    typeof exprOrParsed === 'string' ? parseCronExpression(exprOrParsed) : exprOrParsed;
  const tz = normalizeTimeZone(timeZone);
  if (!hasReachableCalendarDate(parsed)) {
    return null;
  }

  // Start at the next whole minute strictly after afterMs
  let cursorMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxMs = afterMs + 4 * 366 * 24 * 60 * 60_000; // up to 4 years (covers leap day Feb 29)

  while (cursorMs <= maxMs) {
    const parts = getZonedDateParts(new Date(cursorMs), tz);

    if (!parsed.months.has(parts.month)) {
      const remainingMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
      const stepMinutes =
        remainingMinutesInDay > 120 ? remainingMinutesInDay - 60 : Math.max(1, remainingMinutesInDay);
      cursorMs += stepMinutes * 60_000;
      continue;
    }

    const domMatch = parsed.daysOfMonth.has(parts.day);
    const dowMatch = parsed.daysOfWeek.has(parts.weekday);
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      // Subtract 60 min buffer on large jumps so spring-forward DST transitions never overshoot 00:xx
      const remainingMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
      const stepMinutes =
        remainingMinutesInDay > 120 ? remainingMinutesInDay - 60 : Math.max(1, remainingMinutesInDay);
      cursorMs += stepMinutes * 60_000;
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      const remainingMinutesInHour = 60 - parts.minute;
      cursorMs += Math.max(60_000, remainingMinutesInHour * 60_000);
      continue;
    }

    if (parsed.minutes.has(parts.minute)) {
      return cursorMs;
    }

    cursorMs += 60_000;
  }

  return null;
}

export function formatScheduledTime(timestampMs: number | null, timeZone?: string): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '暂无';
  const tz = normalizeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestampMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
