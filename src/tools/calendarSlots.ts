import { getGoogleAuthForUser } from "./googleAuth.js";
import {
  addDaysToYmd,
  buildMadridBoundaryDate,
  getMadridOffsetStrForYmd,
  getMadridYmdParts,
} from "./calendarDates.js";

export interface BusyInterval {
  startMs: number;
  endMs: number;
  summary?: string;
}

export interface FreeSlotOption {
  startIso: string;
  endIso: string;
  dateYmd: string;
  timeHm: string;
  label: string;
}

export interface FindFreeSlotsOptions {
  daysAhead?: number;
  startDateYmd?: string;
  durationMinutes?: number;
  count?: number;
  preferredHours?: string[];
  preferDifferentDays?: boolean;
  minLeadMinutes?: number;
  allowSameDay?: boolean;
  includeWeekends?: boolean;
  now?: Date;
  calendarClientOverride?: {
    events: {
      list: (params: any) => Promise<{ data?: { items?: any[] } }>;
    };
  };
  eventsOverride?: any[];
}

export interface FindFreeSlotsResult {
  ok: boolean;
  verifiedWithCalendar: boolean;
  busyCount: number;
  slots: FreeSlotOption[];
  formattedMessage: string;
  error?: string;
}

export interface SlotAvailabilityResult {
  free: boolean;
  verified: boolean;
  conflictingSummary?: string;
  alternatives: FreeSlotOption[];
}

const DEFAULT_MORNING_FIRST_HOURS = [
  "10:30",
  "11:30",
  "12:30",
  "16:30",
  "17:30",
  "09:30",
  "16:00",
  "18:00",
];

const DEFAULT_AFTERNOON_FIRST_HOURS = [
  "16:30",
  "17:30",
  "10:30",
  "11:30",
  "12:30",
  "16:00",
  "09:30",
  "18:00",
];

function formatMadridDateTimeParts(ms: number): { dateYmd: string; timeHm: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));

  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  const hh = get("hour") === "24" ? "00" : get("hour");
  return {
    dateYmd: `${get("year")}-${get("month")}-${get("day")}`,
    timeHm: `${hh}:${get("minute")}`,
  };
}

export function formatMadridSlotLabel(startMs: number, timeHm: string): string {
  const dayLabel = new Date(startMs)
    .toLocaleDateString("es-ES", {
      timeZone: "Europe/Madrid",
      weekday: "long",
      day: "numeric",
      month: "short",
    })
    .replace(".", "");
  return `${dayLabel} a las ${timeHm}`;
}

export function isMadridWeekend(ymd: string): boolean {
  const noonUtc = new Date(`${ymd}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Madrid",
    weekday: "short",
  }).format(noonUtc);
  return weekday === "Sat" || weekday === "Sun";
}

export function parseGoogleEventsToBusyIntervals(items: any[]): BusyInterval[] {
  const busy: BusyInterval[] = [];
  for (const ev of items || []) {
    if (!ev || ev.status === "cancelled" || ev.transparency === "transparent") {
      continue;
    }

    let startMs = NaN;
    let endMs = NaN;

    if (ev.start?.dateTime) {
      startMs = new Date(ev.start.dateTime).getTime();
      endMs = ev.end?.dateTime ? new Date(ev.end.dateTime).getTime() : startMs + 30 * 60_000;
    } else if (ev.start?.date) {
      const startYmd = String(ev.start.date).trim();
      startMs = buildMadridBoundaryDate(startYmd, false).date.getTime();
      const endYmd = ev.end?.date ? String(ev.end.date).trim() : "";
      if (endYmd && endYmd > startYmd) {
        // En Google Calendar, end.date en eventos de día completo es exclusivo (00:00 del día siguiente).
        endMs = buildMadridBoundaryDate(endYmd, false).date.getTime();
      } else {
        endMs = buildMadridBoundaryDate(startYmd, true).date.getTime();
      }
    }

    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      busy.push({
        startMs,
        endMs,
        summary: ev.summary ? String(ev.summary) : undefined,
      });
    }
  }
  return busy;
}

async function fetchCalendarEventsForWindow(
  userId: number,
  timeMinIso: string,
  timeMaxIso: string,
  opts: FindFreeSlotsOptions
): Promise<{ ok: boolean; items: any[]; error?: string }> {
  if (Array.isArray(opts.eventsOverride)) {
    return { ok: true, items: opts.eventsOverride };
  }

  let calClient = opts.calendarClientOverride;
  if (!calClient) {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      return { ok: false, items: [], error: "Cuenta Google no vinculada." };
    }
    const { google } = await import("googleapis");
    calClient = google.calendar({ version: "v3", auth }) as any;
  }

  try {
    const res = await calClient!.events.list({
      calendarId: "primary",
      timeMin: timeMinIso,
      timeMax: timeMaxIso,
      timeZone: "Europe/Madrid",
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 250,
    });
    return { ok: true, items: res?.data?.items || [] };
  } catch (err: any) {
    return { ok: false, items: [], error: err?.message || "Error consultando Calendar" };
  }
}

function buildFallbackSlots(
  startYmd: string,
  durationMinutes: number,
  count: number,
  includeWeekends: boolean
): FreeSlotOption[] {
  const slots: FreeSlotOption[] = [];
  const defaultHours = ["10:30", "16:30", "11:30", "17:30"];
  let dayIdx = 0;

  for (let d = 0; d < 14 && slots.length < count; d++) {
    const dayYmd = addDaysToYmd(startYmd, d);
    if (!includeWeekends && isMadridWeekend(dayYmd)) continue;

    const timeHm = defaultHours[dayIdx % defaultHours.length];
    dayIdx++;
    const offsetStr = getMadridOffsetStrForYmd(dayYmd);
    const startIso = `${dayYmd}T${timeHm}:00${offsetStr}`;
    const startMs = new Date(startIso).getTime();
    const endMs = startMs + durationMinutes * 60_000;
    const endParts = formatMadridDateTimeParts(endMs);
    const endOffset = getMadridOffsetStrForYmd(endParts.dateYmd);

    slots.push({
      startIso,
      endIso: `${endParts.dateYmd}T${endParts.timeHm}:00${endOffset}`,
      dateYmd: dayYmd,
      timeHm,
      label: formatMadridSlotLabel(startMs, timeHm),
    });
  }
  return slots;
}

export async function calendarFindFreeSlots(
  userId: number,
  opts: FindFreeSlotsOptions = {}
): Promise<FindFreeSlotsResult> {
  const now = opts.now || new Date();
  const durationMinutes = Math.min(Math.max(opts.durationMinutes ?? 30, 15), 240);
  const count = Math.min(Math.max(opts.count ?? 2, 1), 12);
  const daysAhead = Math.min(Math.max(opts.daysAhead ?? 10, 1), 30);
  const minLeadMinutes = Math.max(opts.minLeadMinutes ?? 60, 0);
  const allowSameDay = opts.allowSameDay === true;
  const includeWeekends = opts.includeWeekends === true;
  const preferDifferentDays = opts.preferDifferentDays !== false && count <= 3;

  const todayYmd = getMadridYmdParts(now).ymd;
  let startYmd =
    opts.startDateYmd && /^\d{4}-\d{2}-\d{2}$/.test(opts.startDateYmd)
      ? opts.startDateYmd
      : allowSameDay
        ? todayYmd
        : addDaysToYmd(todayYmd, 1);

  if (startYmd < todayYmd) {
    startYmd = todayYmd;
  }

  const endWindowYmd = addDaysToYmd(startYmd, daysAhead);
  const timeMinIso = buildMadridBoundaryDate(startYmd, false).date.toISOString();
  const timeMaxIso = buildMadridBoundaryDate(endWindowYmd, true).date.toISOString();

  const evRes = await fetchCalendarEventsForWindow(userId, timeMinIso, timeMaxIso, opts);
  if (!evRes.ok) {
    const fallback = buildFallbackSlots(startYmd, durationMinutes, count, includeWeekends);
    const formatted =
      fallback.length > 0
        ? `⚠️ No se pudo verificar Google Calendar (${evRes.error || "sin conexión"}). Horarios orientativos:\n` +
          fallback.map((s, idx) => `${idx + 1}. ${s.label} (\`${s.startIso}\`)`).join("\n")
        : `❌ No se pudo verificar disponibilidad en Google Calendar: ${evRes.error}`;
    return {
      ok: false,
      verifiedWithCalendar: false,
      busyCount: 0,
      slots: fallback,
      formattedMessage: formatted,
      error: evRes.error,
    };
  }

  const busyIntervals = parseGoogleEventsToBusyIntervals(evRes.items);
  const minStartMs = now.getTime() + minLeadMinutes * 60_000;

  const scanSlots = (perDayCap: number, allowWeekendFallback: boolean): FreeSlotOption[] => {
    const collected: FreeSlotOption[] = [];
    const chosenStarts = new Set<string>();
    let validDayOrdinal = 0;

    for (let d = 0; d <= daysAhead && collected.length < count; d++) {
      const dayYmd = addDaysToYmd(startYmd, d);
      if (!allowWeekendFallback && isMadridWeekend(dayYmd)) continue;

      const candidateHours = opts.preferredHours?.length
        ? opts.preferredHours
        : validDayOrdinal % 2 === 0
          ? DEFAULT_MORNING_FIRST_HOURS
          : DEFAULT_AFTERNOON_FIRST_HOURS;
      validDayOrdinal++;

      const offsetStr = getMadridOffsetStrForYmd(dayYmd);
      let addedToday = 0;

      for (const rawHm of candidateHours) {
        if (collected.length >= count || addedToday >= perDayCap) break;
        const hm = rawHm.trim();
        if (!/^\d{2}:\d{2}$/.test(hm)) continue;

        const startIso = `${dayYmd}T${hm}:00${offsetStr}`;
        if (chosenStarts.has(startIso)) continue;

        const startMs = new Date(startIso).getTime();
        if (!Number.isFinite(startMs) || startMs < minStartMs) continue;

        const endMs = startMs + durationMinutes * 60_000;
        const conflicts = busyIntervals.some((b) => startMs < b.endMs && endMs > b.startMs);
        if (conflicts) continue;

        const endParts = formatMadridDateTimeParts(endMs);
        const endOffset = getMadridOffsetStrForYmd(endParts.dateYmd);

        collected.push({
          startIso,
          endIso: `${endParts.dateYmd}T${endParts.timeHm}:00${endOffset}`,
          dateYmd: dayYmd,
          timeHm: hm,
          label: formatMadridSlotLabel(startMs, hm),
        });
        chosenStarts.add(startIso);
        addedToday++;
      }
    }
    return collected;
  };

  let slots = preferDifferentDays
    ? scanSlots(1, includeWeekends)
    : scanSlots(count, includeWeekends);

  // Si un día tenía muchos huecos pero los otros estaban llenos, rellenamos con más huecos de los días disponibles
  if (slots.length < count) {
    const existingSet = new Set(slots.map((s) => s.startIso));
    const extra = scanSlots(count, includeWeekends);
    for (const item of extra) {
      if (slots.length >= count) break;
      if (!existingSet.has(item.startIso)) {
        slots.push(item);
        existingSet.add(item.startIso);
      }
    }
  }

  // Solo si toda la ventana laboral estaba bloqueada y allowWeekends no estaba forzado a false manualmente, intentar fin de semana
  if (slots.length === 0 && !includeWeekends) {
    slots = scanSlots(count, true);
  }

  const formattedMessage =
    slots.length > 0
      ? `🗓️ **Huecos libres verificados en Google Calendar** (${durationMinutes} min · \`Europe/Madrid\`):\n\n` +
        slots.map((s, idx) => `${idx + 1}. **${s.label}** (\`${s.startIso}\`)`).join("\n")
      : `ℹ️ No encontré huecos libres de ${durationMinutes} minutos entre ${startYmd} y ${endWindowYmd}.`;

  return {
    ok: true,
    verifiedWithCalendar: true,
    busyCount: busyIntervals.length,
    slots,
    formattedMessage,
  };
}

export async function isCalendarSlotFree(
  userId: number,
  startIso: string,
  durationMinutes: number = 30,
  opts: Omit<FindFreeSlotsOptions, "startDateYmd" | "durationMinutes" | "count"> = {}
): Promise<SlotAvailabilityResult> {
  const startMs = new Date(startIso).getTime();
  if (!Number.isFinite(startMs)) {
    return { free: false, verified: false, conflictingSummary: "Fecha inválida", alternatives: [] };
  }
  const endMs = startMs + Math.max(durationMinutes, 15) * 60_000;
  const targetYmd = formatMadridDateTimeParts(startMs).dateYmd;
  const timeMinIso = buildMadridBoundaryDate(targetYmd, false).date.toISOString();
  const timeMaxIso = buildMadridBoundaryDate(addDaysToYmd(targetYmd, 1), true).date.toISOString();

  const evRes = await fetchCalendarEventsForWindow(userId, timeMinIso, timeMaxIso, opts);
  if (!evRes.ok) {
    return { free: true, verified: false, alternatives: [] };
  }

  const busy = parseGoogleEventsToBusyIntervals(evRes.items);
  const conflict = busy.find((b) => startMs < b.endMs && endMs > b.startMs);
  if (!conflict) {
    return { free: true, verified: true, alternatives: [] };
  }

  const altRes = await calendarFindFreeSlots(userId, {
    ...opts,
    count: 2,
    durationMinutes,
    daysAhead: 10,
  });

  return {
    free: false,
    verified: true,
    conflictingSummary: conflict.summary || "Evento existente",
    alternatives: altRes.slots,
  };
}
