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

export interface WidgetRequestedSlotPreference {
  requestedYmd?: string;
  requestedHm?: string;
  requestedWeekdayNorm?: string;
  partOfDay?: "morning" | "afternoon";
  hasExplicitDateOrDay: boolean;
  hasExplicitTime: boolean;
}

export interface WidgetResolvedSlotState {
  slots: FreeSlotOption[];
  autoOpenSlot: FreeSlotOption | null;
  requestedSlotStatus: "none" | "exact_free" | "exact_busy" | "day_part_resolved";
  requestedLabel?: string;
  unavailableReason?: string;
}

const WIDGET_WEEKDAY_TO_MON0: Record<string, number> = {
  lunes: 0,
  martes: 1,
  miercoles: 2,
  jueves: 3,
  viernes: 4,
  sabado: 5,
  domingo: 6,
};

function normalizeEsText(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function parseWidgetRequestedSlotPreference(
  userMessage: string,
  now: Date = new Date()
): WidgetRequestedSlotPreference {
  const normRaw = normalizeEsText(userMessage);
  // Quitar frases de franja horaria antes de detectar la palabra "mañana" como día
  const normForDay = normRaw
    .replace(/\b(?:por|de|en)\s+la\s+manana\b/g, " ")
    .replace(/\bmanana\s+(?:y|o)\s+tarde\b/g, " ");

  const today = getMadridYmdParts(now);
  let requestedYmd: string | undefined;
  let requestedWeekdayNorm: string | undefined;

  if (/\bpasado\s+manana\b/.test(normForDay)) {
    requestedYmd = addDaysToYmd(today.ymd, 2);
  } else if (/\bhoy\b/.test(normForDay)) {
    requestedYmd = today.ymd;
  } else if (/\bmanana\b/.test(normForDay)) {
    requestedYmd = addDaysToYmd(today.ymd, 1);
  } else {
    const wdMatch = normForDay.match(/\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)(?:,?\s*(\d{1,2})\b)?/);
    if (wdMatch) {
      requestedWeekdayNorm = wdMatch[1];
      const targetMon0 = WIDGET_WEEKDAY_TO_MON0[requestedWeekdayNorm];
      const explicitDom = wdMatch[2] ? parseInt(wdMatch[2], 10) : NaN;
      let delta = (targetMon0 - today.weekdayMon0 + 7) % 7;

      if (Number.isFinite(explicitDom) && explicitDom >= 1 && explicitDom <= 31) {
        for (let d = 0; d <= 21; d++) {
          const cand = addDaysToYmd(today.ymd, d);
          const candParts = cand.split("-").map(Number);
          const candMon0 = (new Date(Date.UTC(candParts[0], candParts[1] - 1, candParts[2], 12, 0, 0)).getUTCDay() + 6) % 7;
          if (candParts[2] === explicitDom && candMon0 === targetMon0) {
            delta = d;
            break;
          }
        }
      }
      requestedYmd = addDaysToYmd(today.ymd, delta);
    }
  }

  let requestedHm: string | undefined;
  const timeSanitized = normRaw.replace(/\b24\s*\/\s*7\b/g, " ");
  const hhmmMatch = timeSanitized.match(/\b(\d{1,2}):(\d{2})\b(?:\s*(am|pm|h|hs|hrs)\b)?/);
  const phrasedHourMatch =
    !hhmmMatch &&
    timeSanitized.match(/\b(?:a\s+las?|a\s+tus|sobre\s+las?|hacia\s+las?|alas)\s+(\d{1,2})(?:[:.](\d{2}))?(?:\s*(am|pm|h|hs|hrs)\b)?/);
  const suffixedHourMatch =
    !hhmmMatch &&
    !phrasedHourMatch &&
    timeSanitized.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|h|hs|hrs)\b/);

  const rawHourMatch = hhmmMatch || phrasedHourMatch || suffixedHourMatch;
  if (rawHourMatch) {
    let h = parseInt(rawHourMatch[1], 10);
    const min = parseInt(rawHourMatch[2] || "0", 10);
    const meridiem = (rawHourMatch[3] || "").toLowerCase();
    const isAfternoonContext =
      meridiem === "pm" ||
      (/\b(?:por|de)\s+la\s+tarde\b/.test(normRaw) && meridiem !== "am") ||
      (h >= 1 && h <= 7 && meridiem !== "am" && !/\bmadrugada\b/.test(normRaw));
    if (isAfternoonContext && h >= 1 && h <= 11) {
      h += 12;
    } else if (meridiem === "am" && h === 12) {
      h = 0;
    }
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      requestedHm = `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
  }

  let partOfDay: "morning" | "afternoon" | undefined;
  if (/\b(?:por|de)\s+la\s+tarde\b/.test(normRaw) || (requestedHm && parseInt(requestedHm.slice(0, 2), 10) >= 14)) {
    partOfDay = "afternoon";
  } else if (/\b(?:por|de)\s+la\s+manana\b/.test(normRaw) || (requestedHm && parseInt(requestedHm.slice(0, 2), 10) < 14)) {
    partOfDay = "morning";
  }

  return {
    requestedYmd,
    requestedHm,
    requestedWeekdayNorm,
    partOfDay,
    hasExplicitDateOrDay: Boolean(requestedYmd),
    hasExplicitTime: Boolean(requestedHm),
  };
}

function getSlotWeekdayNorm(slot: FreeSlotOption): string {
  const fromLabel = normalizeEsText(String(slot.label || "").split(",")[0] || "").trim();
  if (WIDGET_WEEKDAY_TO_MON0[fromLabel] !== undefined) return fromLabel;
  if (slot.dateYmd && /^\d{4}-\d{2}-\d{2}$/.test(slot.dateYmd)) {
    const [y, m, d] = slot.dateYmd.split("-").map(Number);
    const wd = new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", weekday: "long" }).format(
      new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
    );
    return normalizeEsText(wd);
  }
  return "";
}

function buildOptionFromStartIso(startIso: string, durationMinutes: number = 30): FreeSlotOption | null {
  const startMs = new Date(startIso).getTime();
  if (!Number.isFinite(startMs)) return null;
  const endMs = startMs + durationMinutes * 60_000;
  const startParts = formatMadridDateTimeParts(startMs);
  const endParts = formatMadridDateTimeParts(endMs);
  const endOffset = getMadridOffsetStrForYmd(endParts.dateYmd);
  return {
    startIso,
    endIso: `${endParts.dateYmd}T${endParts.timeHm}:00${endOffset}`,
    dateYmd: startParts.dateYmd,
    timeHm: startParts.timeHm,
    label: formatMadridSlotLabel(startMs, startParts.timeHm),
  };
}

function matchExistingSlotUnambiguously(
  userMessage: string,
  slots: FreeSlotOption[],
  historyMentionedSlots: boolean,
  pref: WidgetRequestedSlotPreference
): FreeSlotOption | null {
  if (!slots.length) return null;
  const normUser = normalizeEsText(userMessage);

  // Nunca permitir que una coincidencia solo por nombre de día ("martes") fuerce otro horario distinto ("10:30")
  if (historyMentionedSlots) {
    if (/\b(?:primer[oa]?|opci[oó]n\s*1)\b/i.test(normUser) && !pref.hasExplicitTime) {
      return slots[0];
    }
    if (/\b(?:segund[oa]?|opci[oó]n\s*2)\b/i.test(normUser) && slots[1] && !pref.hasExplicitTime) {
      return slots[1];
    }
  }

  const matches = slots.filter((slot) => {
    const slotWd = getSlotWeekdayNorm(slot);
    if (pref.hasExplicitDateOrDay && pref.hasExplicitTime) {
      return slot.dateYmd === pref.requestedYmd && slot.timeHm === pref.requestedHm;
    }
    if (pref.hasExplicitTime && !pref.hasExplicitDateOrDay) {
      return slot.timeHm === pref.requestedHm && historyMentionedSlots;
    }
    if (pref.hasExplicitDateOrDay && !pref.hasExplicitTime) {
      return (
        historyMentionedSlots &&
        (slot.dateYmd === pref.requestedYmd || Boolean(pref.requestedWeekdayNorm && slotWd === pref.requestedWeekdayNorm))
      );
    }
    return false;
  });

  if (matches.length === 1) {
    return matches[0];
  }
  return null;
}

export async function resolveWidgetBookingState(
  ownerUserId: number,
  opts: {
    userMessage: string;
    history?: Array<{ role: string; content: string }>;
    now?: Date;
    durationMinutes?: number;
    calendarClientOverride?: FindFreeSlotsOptions["calendarClientOverride"];
    eventsOverride?: any[];
  }
): Promise<WidgetResolvedSlotState> {
  const now = opts.now || new Date();
  const durationMinutes = opts.durationMinutes ?? 30;
  const calOpts: Omit<FindFreeSlotsOptions, "startDateYmd" | "durationMinutes" | "count"> = {
    now,
    calendarClientOverride: opts.calendarClientOverride,
    eventsOverride: opts.eventsOverride,
  };

  const defaultRes = await calendarFindFreeSlots(ownerUserId, {
    ...calOpts,
    count: 2,
    durationMinutes,
    daysAhead: 10,
    allowSameDay: false,
    preferDifferentDays: true,
  });
  let baseSlots = defaultRes.slots;
  const pref = parseWidgetRequestedSlotPreference(opts.userMessage, now);

  const historyMentionedSlots = Array.isArray(opts.history)
    ? opts.history.some(
        (m) =>
          m?.role === "assistant" &&
          (/(?:huecos|tengo libres|tengo disponibles|te viene mejor|te encajar)/i.test(m.content || "") ||
            baseSlots.some((s) => (m.content || "").toLowerCase().includes(getSlotWeekdayNorm(s))))
      )
    : false;

  // 1. Coincidencia exacta con uno de los huecos base propuestos (respetando hora Y día)
  const directExistingMatch = matchExistingSlotUnambiguously(
    opts.userMessage,
    baseSlots,
    historyMentionedSlots,
    pref
  );
  if (directExistingMatch) {
    return {
      slots: baseSlots,
      autoOpenSlot: directExistingMatch,
      requestedSlotStatus: pref.hasExplicitDateOrDay || pref.hasExplicitTime ? "exact_free" : "none",
      requestedLabel: directExistingMatch.label,
    };
  }

  // 2. Si el visitante pidió explícitamente otro día + hora (ej: "martes a las 16:30"), verificarlo en vivo
  if (pref.requestedYmd && pref.requestedHm) {
    const todayYmd = getMadridYmdParts(now).ymd;
    let candidateYmd = pref.requestedYmd;
    const offset = getMadridOffsetStrForYmd(candidateYmd);
    let candidateIso = `${candidateYmd}T${pref.requestedHm}:00${offset}`;
    let candidateMs = new Date(candidateIso).getTime();

    // Si pidió hoy por nombre de día (ej. "martes") y esa hora ya pasó hoy, probar la semana siguiente
    if (
      candidateYmd === todayYmd &&
      pref.requestedWeekdayNorm &&
      !/\bhoy\b/i.test(opts.userMessage) &&
      candidateMs < now.getTime() + 60 * 60_000
    ) {
      candidateYmd = addDaysToYmd(candidateYmd, 7);
      const nextOffset = getMadridOffsetStrForYmd(candidateYmd);
      candidateIso = `${candidateYmd}T${pref.requestedHm}:00${nextOffset}`;
      candidateMs = new Date(candidateIso).getTime();
    }

    const requestedOption = buildOptionFromStartIso(candidateIso, durationMinutes);
    const inPastOrTooSoon = !Number.isFinite(candidateMs) || candidateMs < now.getTime() + 60 * 60_000;

    if (requestedOption && !inPastOrTooSoon) {
      const check = await isCalendarSlotFree(ownerUserId, candidateIso, durationMinutes, calOpts);
      if (check.free) {
        const secondOption =
          baseSlots.find((s) => s.startIso !== requestedOption.startIso) ||
          check.alternatives.find((s) => s.startIso !== requestedOption.startIso);
        const mergedSlots = secondOption ? [requestedOption, secondOption] : [requestedOption];
        return {
          slots: mergedSlots,
          autoOpenSlot: requestedOption,
          requestedSlotStatus: "exact_free",
          requestedLabel: requestedOption.label,
        };
      }

      // Horario explícitamente solicitado NO está libre → buscar huecos reales cercanos empezando en ese día
      const altSameDayRes = await calendarFindFreeSlots(ownerUserId, {
        ...calOpts,
        startDateYmd: candidateYmd,
        allowSameDay: candidateYmd === todayYmd,
        count: 2,
        durationMinutes,
        daysAhead: 10,
        preferDifferentDays: false,
        preferredHours: pref.partOfDay === "afternoon" ? DEFAULT_AFTERNOON_FIRST_HOURS : DEFAULT_MORNING_FIRST_HOURS,
      });
      const altSlots = altSameDayRes.slots.length > 0 ? altSameDayRes.slots : baseSlots;
      return {
        slots: altSlots,
        autoOpenSlot: null,
        requestedSlotStatus: "exact_busy",
        requestedLabel: requestedOption.label,
        unavailableReason: check.conflictingSummary || "Ese horario ya está ocupado en Google Calendar",
      };
    }

    if (requestedOption && inPastOrTooSoon) {
      return {
        slots: baseSlots,
        autoOpenSlot: null,
        requestedSlotStatus: "exact_busy",
        requestedLabel: requestedOption.label,
        unavailableReason: "Ese horario ya ha pasado o requiere más antelación",
      };
    }
  }

  // 3. Si pidió un día o franja horaria concreta (ej. "miércoles o jueves por la tarde"), buscar huecos reales de ese día/franja
  if (pref.hasExplicitDateOrDay || pref.partOfDay) {
    const todayYmd = getMadridYmdParts(now).ymd;
    const startYmd = pref.requestedYmd || addDaysToYmd(todayYmd, 1);
    const targetedRes = await calendarFindFreeSlots(ownerUserId, {
      ...calOpts,
      startDateYmd: startYmd,
      allowSameDay: startYmd === todayYmd,
      count: 2,
      durationMinutes,
      daysAhead: 10,
      preferDifferentDays: !pref.hasExplicitDateOrDay,
      preferredHours: pref.partOfDay === "afternoon" ? DEFAULT_AFTERNOON_FIRST_HOURS : DEFAULT_MORNING_FIRST_HOURS,
    });
    if (targetedRes.slots.length > 0) {
      baseSlots = targetedRes.slots;
      return {
        slots: baseSlots,
        autoOpenSlot: null,
        requestedSlotStatus: "day_part_resolved",
        requestedLabel: baseSlots[0]?.label,
      };
    }
  }

  return {
    slots: baseSlots,
    autoOpenSlot: null,
    requestedSlotStatus: "none",
  };
}

export function enforceWidgetReplySlotConsistency(
  replyText: string,
  state: WidgetResolvedSlotState,
  opts: { wantsBooking: boolean }
): string {
  const cleanReply = String(replyText || "").trim();
  const slots = state.slots || [];
  if (!cleanReply || slots.length === 0) return cleanReply;

  const primary = slots[0];
  const secondary = slots[1] && slots[1].startIso !== primary.startIso ? slots[1] : null;
  const slotsOfferPhrase = secondary ? `${primary.label} o ${secondary.label}` : primary.label;

  // Caso 1: pidió explícitamente un hueco y está OCUPADO o PASADO -> nunca dejar una falsa confirmación
  if (state.requestedSlotStatus === "exact_busy" && state.requestedLabel) {
    const norm = normalizeEsText(cleanReply);
    const falselyConfirmed =
      /\b(perfecto|genial|confirmad|reservad|apuntad|te envio|abro el formulario|introduce tu nombre|te he abierto)\b/.test(norm) ||
      !/\b(ocupad|no est[aá] disponible|ya pas[oó]|otro hueco|alternativ)\b/i.test(cleanReply);
    if (falselyConfirmed || !cleanReply.includes(primary.timeHm)) {
      return `Ese horario (${state.requestedLabel}) no está disponible en nuestra agenda ahora mismo. Los huecos libres más cercanos que tengo son ${slotsOfferPhrase}. ¿Cuál de los dos prefieres?`;
    }
  }

  // Extraer todas las horas explícitas HH:MM del reply (ignorando frases no horarias como "24/7")
  const textWithout247 = cleanReply.replace(/\b24\s*\/\s*7\b/g, " ");
  const mentionedTimes = Array.from(textWithout247.matchAll(/\b(\d{1,2}:\d{2})\b/g)).map((m) => {
    const [hh, mm] = m[1].split(":");
    return `${hh.padStart(2, "0")}:${mm}`;
  });
  const allowedTimes = new Set(slots.map((s) => s.timeHm));
  const hasUnknownTime = mentionedTimes.some((t) => !allowedTimes.has(t));

  // Detectar cruces tipo "martes a las 16:30" cuando los huecos reales son "martes ... 10:30" y "miércoles ... 16:30"
  const normReply = normalizeEsText(textWithout247);
  const weekdayTimeRegex = /\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b[^.\n?!]{0,36}?\b(\d{1,2}:\d{2})\b/g;
  let hasCrossedDayTime = false;
  for (const match of normReply.matchAll(weekdayTimeRegex)) {
    const mentionedWd = match[1];
    const [hh, mm] = match[2].split(":");
    const mentionedHm = `${hh.padStart(2, "0")}:${mm}`;
    const validPair = slots.some((s) => getSlotWeekdayNorm(s) === mentionedWd && s.timeHm === mentionedHm);
    if (!validPair) {
      hasCrossedDayTime = true;
      break;
    }
  }

  // Caso 2: si hay autoOpenSlot verificado, asegurarnos de que el texto no contradiga esa fecha/hora
  if (state.autoOpenSlot) {
    const chosen = state.autoOpenSlot;
    const chosenWd = getSlotWeekdayNorm(chosen);
    const mentionsWrongSlotTime = mentionedTimes.some((t) => t !== chosen.timeHm);
    const mentionsWrongDay = Array.from(normReply.matchAll(/\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/g)).some(
      (m) => m[1] !== chosenWd
    );
    if (mentionsWrongSlotTime || mentionsWrongDay || hasCrossedDayTime) {
      return `¡Perfecto! Para enviarte la invitación de Google Meet para el ${chosen.label} sin errores, por favor introduce tu nombre y tu correo electrónico en el formulario verde que acabo de abrirte aquí abajo.`;
    }
    return cleanReply;
  }

  // Caso 3: si el reply propone cita o menciona horarios que NO coinciden con los huecos verificados, reparar preservando el pitch previo
  if ((opts.wantsBooking || mentionedTimes.length > 0) && (hasUnknownTime || hasCrossedDayTime)) {
    const splitMatch = cleanReply.match(
      /^([\s\S]*?)(?:[¿?]\s*(?:Te\s+encajar|Qu[eé]\s+te\s+parece|Cu[aá]l)|Tengo\s+(?:disponibles?|libres?)|Los\s+huecos\s+(?:disponibles|libres))/i
    );
    const prefix = splitMatch?.[1] ? splitMatch[1].trim() : "";
    const hasNoTimeInPrefix =
      prefix.length >= 25 &&
      !/\b\d{1,2}:\d{2}\b/.test(prefix) &&
      !/\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/i.test(prefix);
    const offerClosing = `Tengo disponibles ${slotsOfferPhrase}. ¿Cuál de los dos te viene mejor?`;
    return hasNoTimeInPrefix ? `${prefix} ${offerClosing}` : offerClosing;
  }

  return cleanReply;
}
