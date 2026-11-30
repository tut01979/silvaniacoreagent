/**
 * Helpers puros de fechas y ventanas horarias en zona Europe/Madrid (sin desfase UTC).
 */

export function getMadridYmdParts(date: Date = new Date()): {
  yyyy: number;
  mm: number;
  dd: number;
  ymd: string;
  weekdayMon0: number;
} {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const ymd = fmt.format(date);
  const [yyyy, mm, dd] = ymd.split("-").map(Number);
  const utcDay = new Date(Date.UTC(yyyy, mm - 1, dd, 12, 0, 0)).getUTCDay(); // 0=Dom..6=Sáb
  const weekdayMon0 = (utcDay + 6) % 7; // 0=Lun..6=Dom
  return { yyyy, mm, dd, ymd, weekdayMon0 };
}

export function addDaysToYmd(ymd: string, deltaDays: number): string {
  const [yyyy, mm, dd] = ymd.split("-").map(Number);
  const d = new Date(Date.UTC(yyyy, mm - 1, dd + deltaDays, 12, 0, 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function getMadridOffsetStrForYmd(ymd: string): string {
  try {
    const [yyyy, mm, dd] = ymd.split("-").map(Number);
    const probe = new Date(Date.UTC(yyyy, mm - 1, dd, 12, 0, 0));
    const tzParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Madrid",
      timeZoneName: "shortOffset",
    }).formatToParts(probe);
    const tzName = tzParts.find(p => p.type === "timeZoneName")?.value || "GMT+1";
    const m = tzName.match(/([+-])(\d{1,2})(?::?(\d{2}))?/);
    if (m) {
      return `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}`;
    }
  } catch {}
  return "+01:00";
}

export function buildMadridBoundaryDate(
  rawDate: string | undefined,
  endOfDay: boolean = false
): { date: Date; ymd: string } {
  const fallbackYmd = getMadridYmdParts(new Date()).ymd;
  if (!rawDate || !String(rawDate).trim()) {
    const offset = getMadridOffsetStrForYmd(fallbackYmd);
    const suffix = endOfDay ? "23:59:59" : "00:00:00";
    return { date: new Date(`${fallbackYmd}T${suffix}${offset}`), ymd: fallbackYmd };
  }

  const trimmed = String(rawDate).trim();
  const dateOnlyMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (dateOnlyMatch) {
    const ymd = dateOnlyMatch[1];
    const offset = getMadridOffsetStrForYmd(ymd);
    const suffix = endOfDay ? "23:59:59" : "00:00:00";
    return { date: new Date(`${ymd}T${suffix}${offset}`), ymd };
  }

  const naiveIsoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)$/);
  if (naiveIsoMatch) {
    const ymd = naiveIsoMatch[1];
    const hms = naiveIsoMatch[2].length === 5 ? `${naiveIsoMatch[2]}:00` : naiveIsoMatch[2];
    const offset = getMadridOffsetStrForYmd(ymd);
    return { date: new Date(`${ymd}T${hms}${offset}`), ymd };
  }

  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    return { date: parsed, ymd: getMadridYmdParts(parsed).ymd };
  }

  const offset = getMadridOffsetStrForYmd(fallbackYmd);
  const suffix = endOfDay ? "23:59:59" : "00:00:00";
  return { date: new Date(`${fallbackYmd}T${suffix}${offset}`), ymd: fallbackYmd };
}

export function computeCalendarListWindows(
  daysAhead: number = 7,
  startDate?: string,
  now: Date = new Date()
) {
  const normalizedDays = Math.max(1, Number(daysAhead) || 7);
  const minBound = buildMadridBoundaryDate(startDate, false);
  const endYmd = addDaysToYmd(minBound.ymd, Math.max(0, normalizedDays - 1));
  const maxBound = buildMadridBoundaryDate(endYmd, true);

  const todayInfo = getMadridYmdParts(now);
  const weekMondayYmd = addDaysToYmd(todayInfo.ymd, -todayInfo.weekdayMon0);
  const weekSundayYmd = addDaysToYmd(weekMondayYmd, 6);
  const fourteenDaysYmd = addDaysToYmd(todayInfo.ymd, 14);
  const requestedExtendedYmd = addDaysToYmd(minBound.ymd, Math.max(14, normalizedDays));

  const expandedStartYmd = [minBound.ymd, todayInfo.ymd, weekMondayYmd].sort()[0];
  const expandedEndYmd = [endYmd, weekSundayYmd, fourteenDaysYmd, requestedExtendedYmd].sort().slice(-1)[0];

  const expandedMin = buildMadridBoundaryDate(expandedStartYmd, false);
  const expandedMax = buildMadridBoundaryDate(expandedEndYmd, true);

  return {
    initial: {
      minYmd: minBound.ymd,
      maxYmd: endYmd,
      timeMinIso: minBound.date.toISOString(),
      timeMaxIso: maxBound.date.toISOString(),
    },
    expanded: {
      minYmd: expandedStartYmd,
      maxYmd: expandedEndYmd,
      timeMinIso: expandedMin.date.toISOString(),
      timeMaxIso: expandedMax.date.toISOString(),
    },
  };
}
