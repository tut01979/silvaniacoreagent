import { google } from "googleapis";
import { getGoogleAuthForUser, resolveGoogleAuthStatus, type GoogleAuthResolutionResult } from "./googleAuth.js";
import { dbService } from "../database/db.js";
import { formatEventLink } from "../services/linkFormatter.js";
import { addDaysToYmd, buildMadridBoundaryDate, computeCalendarListWindows, getMadridYmdParts } from "./calendarDates.js";

export { addDaysToYmd, buildMadridBoundaryDate, computeCalendarListWindows, getMadridYmdParts };

const SEP = "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━";

function extractEmailFromCalendarEid(urlOrEid?: string): string | undefined {
  if (!urlOrEid) return undefined;
  try {
    const eidMatch = String(urlOrEid).match(/[?&]eid=([^&]+)/i);
    const rawEid = decodeURIComponent(eidMatch?.[1] || urlOrEid).trim();
    if (!rawEid || rawEid.includes(" ")) return undefined;
    const decoded = Buffer.from(rawEid, "base64").toString("utf8");
    const emailMatch = decoded.match(/\s([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})$/);
    return emailMatch?.[1];
  } catch {
    return undefined;
  }
}

export function normalizeCalendarEventUrl(link?: string): string | undefined {
  if (!link || typeof link !== "string") return undefined;
  const trimmed = link.trim();
  if (trimmed.length > 500) return undefined;

  if (!trimmed.startsWith("https://www.google.com/calendar/") && !trimmed.startsWith("https://calendar.google.com/")) {
    return undefined;
  }

  // Normalizar www.google.com/calendar/ -> calendar.google.com/calendar/ para soportar App Links (Android) y Universal Links (iOS)
  return trimmed.replace(/^https:\/\/www\.google\.com\/calendar\//i, "https://calendar.google.com/calendar/");
}

export function appendCalendarAuthUser(link: string, ownerEmail?: string | null): string {
  const normalized = normalizeCalendarEventUrl(link) || link;
  const cleanEmail = String(ownerEmail || extractEmailFromCalendarEid(normalized) || "").trim();
  if (!normalized || !cleanEmail || !cleanEmail.includes("@")) return normalized;
  if (/[?&]authuser=/i.test(normalized)) return normalized;
  const sep = normalized.includes("?") ? "&" : "?";
  return `${normalized}${sep}authuser=${encodeURIComponent(cleanEmail)}`;
}

export function buildCalendarDayUrl(rawIsoDate?: string | null, ownerEmail?: string | null): string {
  if (!rawIsoDate) {
    return appendCalendarAuthUser("https://calendar.google.com/calendar/r", ownerEmail);
  }
  const ymd = getMadridYmdParts(new Date(rawIsoDate)).ymd || "";
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const base = m
    ? `https://calendar.google.com/calendar/r/day/${m[1]}/${m[2]}/${m[3]}`
    : "https://calendar.google.com/calendar/r";
  return appendCalendarAuthUser(base, ownerEmail);
}

export function buildCanonicalCalendarLink(eventId?: string, htmlLink?: string, ownerEmail?: string | null): string {
  const verified = normalizeCalendarEventUrl(htmlLink);
  if (verified) return verified;
  if (eventId) {
    try {
      const acct = String(ownerEmail || "primary").trim() || "primary";
      const eid = Buffer.from(`${eventId} ${acct}`).toString("base64").replace(/=/g, "");
      return `https://calendar.google.com/calendar/event?eid=${eid}`;
    } catch {
      return `https://calendar.google.com/calendar/r/eventedit/${eventId}`;
    }
  }
  return "https://calendar.google.com/calendar/r";
}

function parseAttendeesList(attendees?: string[] | string): { email: string }[] {
  if (!attendees) return [];
  let rawList: string[] = [];
  if (Array.isArray(attendees)) {
    rawList = attendees.map(e => String(e).trim());
  } else if (typeof attendees === "string" && attendees.trim()) {
    rawList = attendees.split(/[,;\s]+/).map(e => e.trim());
  }
  return rawList
    .filter(email => email.includes("@") && email.includes("."))
    .map(email => ({ email }));
}

function translateRsvpStatus(status?: string): string {
  switch (String(status || "").trim()) {
    case "accepted":
      return "aceptada";
    case "declined":
      return "rechazada";
    case "tentative":
      return "tentativa";
    default:
      return "pendiente";
  }
}

function extractMeetLinkFromEvent(ev: any): string {
  const videoUri = ev?.conferenceData?.entryPoints?.find((ep: any) => ep.entryPointType === "video")?.uri;
  return String(ev?.hangoutLink || videoUri || "").trim();
}

function formatCalendarEvents(items: any[], ownerEmail?: string | null): string {
  if (!items || items.length === 0) return "📅 No hay eventos próximos.";

  const agendaDayUrl = buildCalendarDayUrl(items[0]?.start?.dateTime || items[0]?.start?.date, ownerEmail);
  let out = `📅 **Agenda de Silvania** (${items.length} eventos · 📱 [Abrir agenda en móvil](${agendaDayUrl}))\n${SEP}\n\n`;
  for (const e of items) {
    if (!e) continue;
    const title = e.summary || "(sin título)";
    const start = e.start?.dateTime || e.start?.date || "";
    const end   = e.end?.dateTime || e.end?.date || "";
    const location = e.location || "";
    const id    = e.id || "";
    const rawLink = buildCanonicalCalendarLink(id, e.htmlLink || undefined, ownerEmail);
    const link  = appendCalendarAuthUser(rawLink, ownerEmail);
    const meetLink = extractMeetLinkFromEvent(e);
    
    let timeStr = "";
    if (start) {
      try {
        timeStr = new Date(start).toLocaleString("es-ES", { timeZone: "Europe/Madrid", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
        if (end) {
          const endStr = new Date(end).toLocaleString("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
          timeStr += ` - ${endStr}`;
        }
      } catch { timeStr = start; }
    }

    out += `${formatEventLink(title, link)}\n`;
    if (id) out += `> 🆔 **ID:** \`${id}\`\n`;
    if (timeStr) out += `> ⏰ ${timeStr}\n`;
    if (location) out += `> 📍 ${location}\n`;
    if (meetLink) out += `> 📹 **Google Meet:** [Google Meet](${meetLink})\n`;
    if (e.attendees && e.attendees.length > 0) {
      const attendeesEmails = e.attendees
        .filter((a: any) => a?.email)
        .map((a: any) => `${a.email} (${translateRsvpStatus(a.responseStatus)})`)
        .join(", ");
      if (attendeesEmails) out += `> 👥 **Invitados:** ${attendeesEmails}\n`;
    }
    out += `\n`;
  }
  return out;
}

export const calendarList = async (userId: number, daysAhead = 7, startDate?: string) => {
  try {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const calendar = google.calendar({ version: "v3", auth });
    const windows = computeCalendarListWindows(daysAhead, startDate);

    const response = await calendar.events.list({
      calendarId: "primary",
      timeMin: windows.initial.timeMinIso,
      timeMax: windows.initial.timeMaxIso,
      timeZone: "Europe/Madrid",
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 100,
    });

    const ownerEmail = await dbService.getUserEmail(userId).catch(() => null);
    const initialItems = response.data.items || [];
    if (initialItems.length > 0) {
      return formatCalendarEvents(initialItems, ownerEmail);
    }

    // Reintento automático ampliado en Europe/Madrid: semana actual (lunes-domingo) + próximos 14 días
    const retryResponse = await calendar.events.list({
      calendarId: "primary",
      timeMin: windows.expanded.timeMinIso,
      timeMax: windows.expanded.timeMaxIso,
      timeZone: "Europe/Madrid",
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 100,
    });

    const expandedItems = retryResponse.data.items || [];
    if (expandedItems.length > 0) {
      return (
        `ℹ️ En la ventana inicial (${windows.initial.minYmd} a ${windows.initial.maxYmd}, Europe/Madrid) no aparecieron eventos; ` +
        `ampliando automáticamente a la semana actual y próximos 14 días (${windows.expanded.minYmd} a ${windows.expanded.maxYmd}):\n\n` +
        formatCalendarEvents(expandedItems, ownerEmail)
      );
    }

    return `📅 No se encontraron eventos en Google Calendar (primary) entre ${windows.expanded.minYmd} y ${windows.expanded.maxYmd} (Europe/Madrid, incluyendo semana actual y próximos 14 días).`;
  } catch (error: any) {
    return `❌ Error listando eventos: ${error.message}`;
  }
};

export type MorningCalendarState =
  | "linked_with_events"
  | "linked_empty"
  | "not_linked"
  | "token_expired_or_revoked"
  | "calendar_error";

export interface MorningCalendarInspection {
  state: MorningCalendarState;
  oauthTier: "beta" | "prod";
  oauthSource: string;
  dateYmd: string;
  timezone: string;
  events: Array<{
    title: string;
    startLabel: string;
    endLabel: string;
    isAllDay: boolean;
    location?: string;
    hasMeet: boolean;
    eventUrl: string;
  }>;
  tokenRevokedByGoogle?: boolean;
  errorDetail?: string;
}

export interface InspectMorningCalendarDeps {
  resolveAuth?: (userId: number) => Promise<GoogleAuthResolutionResult>;
  listDayEvents?: (authClient: any, timeMinIso: string, timeMaxIso: string, timezone: string) => Promise<any[]>;
}

function formatHmInTimezone(isoOrDate: string, timezone: string): string {
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  return new Intl.DateTimeFormat("es-ES", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function getZonedDayWindow(date: Date, timezone: string): { tz: string; ymd: string; timeMinIso: string; timeMaxIso: string } {
  let safeTz = timezone || "Europe/Madrid";
  let ymd = "";
  try {
    ymd = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    safeTz = "Europe/Madrid";
    ymd = getMadridYmdParts(date).ymd;
  }

  if (safeTz === "Europe/Madrid") {
    return {
      tz: safeTz,
      ymd,
      timeMinIso: buildMadridBoundaryDate(ymd, false).date.toISOString(),
      timeMaxIso: buildMadridBoundaryDate(ymd, true).date.toISOString(),
    };
  }

  try {
    const [yyyy, mm, dd] = ymd.split("-").map(Number);
    const probe = new Date(Date.UTC(yyyy, mm - 1, dd, 12, 0, 0));
    const tzName =
      new Intl.DateTimeFormat("en-US", { timeZone: safeTz, timeZoneName: "shortOffset" })
        .formatToParts(probe)
        .find((p) => p.type === "timeZoneName")?.value || "GMT+0";
    const m = tzName.match(/([+-])(\d{1,2})(?::?(\d{2}))?/);
    const offsetStr = m ? `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}` : "+00:00";
    return {
      tz: safeTz,
      ymd,
      timeMinIso: new Date(`${ymd}T00:00:00${offsetStr}`).toISOString(),
      timeMaxIso: new Date(`${ymd}T23:59:59${offsetStr}`).toISOString(),
    };
  } catch {
    return {
      tz: safeTz,
      ymd,
      timeMinIso: buildMadridBoundaryDate(ymd, false).date.toISOString(),
      timeMaxIso: buildMadridBoundaryDate(ymd, true).date.toISOString(),
    };
  }
}

/**
 * Inspecciona la agenda real del día en la zona horaria del dueño sin mezclar estados ni exponer PII de terceros.
 */
export async function inspectMorningCalendarState(
  userId: number,
  timezone: string = "Europe/Madrid",
  now: Date = new Date(),
  deps?: InspectMorningCalendarDeps
): Promise<MorningCalendarInspection> {
  const win = getZonedDayWindow(now, timezone);
  const safeTz = win.tz;
  const todayYmd = win.ymd;
  const resolveFn = deps?.resolveAuth || resolveGoogleAuthStatus;
  const authRes = await resolveFn(userId);

  if (!authRes.ok || !authRes.client) {
    if (authRes.status === "tier_mismatch") {
      return {
        state: "token_expired_or_revoked",
        oauthTier: authRes.profile.tier,
        oauthSource: authRes.profile.source,
        dateYmd: todayYmd,
        timezone: safeTz,
        events: [],
        tokenRevokedByGoogle: false,
        errorDetail: authRes.reason,
      };
    }
    return {
      state: "not_linked",
      oauthTier: authRes.profile.tier,
      oauthSource: authRes.profile.source,
      dateYmd: todayYmd,
      timezone: safeTz,
      events: [],
      tokenRevokedByGoogle: false,
      errorDetail: authRes.reason,
    };
  }

  const timeMinIso = win.timeMinIso;
  const timeMaxIso = win.timeMaxIso;

  try {
    const items = deps?.listDayEvents
      ? await deps.listDayEvents(authRes.client, timeMinIso, timeMaxIso, safeTz)
      : (
          await google.calendar({ version: "v3", auth: authRes.client }).events.list({
            calendarId: "primary",
            timeMin: timeMinIso,
            timeMax: timeMaxIso,
            timeZone: safeTz,
            singleEvents: true,
            orderBy: "startTime",
            maxResults: 30,
          })
        ).data.items || [];

    if (!items || items.length === 0) {
      return {
        state: "linked_empty",
        oauthTier: authRes.profile.tier,
        oauthSource: authRes.profile.source,
        dateYmd: todayYmd,
        timezone: safeTz,
        events: [],
      };
    }

    const mapped = items.slice(0, 12).map((ev: any) => {
      const startIso = ev?.start?.dateTime || ev?.start?.date || "";
      const endIso = ev?.end?.dateTime || ev?.end?.date || "";
      const isAllDay = Boolean(ev?.start?.date && !ev?.start?.dateTime);
      const cleanLoc = ev?.location ? String(ev.location).replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "").trim() : "";
      const rawUrl = buildCanonicalCalendarLink(ev?.id, ev?.htmlLink, authRes.email);
      return {
        title: String(ev?.summary || "(Sin título)").trim(),
        startLabel: isAllDay ? "Todo el día" : formatHmInTimezone(startIso, safeTz),
        endLabel: isAllDay ? "" : formatHmInTimezone(endIso, safeTz),
        isAllDay,
        location: cleanLoc || undefined,
        hasMeet: Boolean(extractMeetLinkFromEvent(ev)),
        eventUrl: appendCalendarAuthUser(rawUrl, authRes.email),
      };
    });

    return {
      state: "linked_with_events",
      oauthTier: authRes.profile.tier,
      oauthSource: authRes.profile.source,
      dateYmd: todayYmd,
      timezone: safeTz,
      events: mapped,
    };
  } catch (err: any) {
    const rawMsg = String(err?.response?.data?.error || err?.message || err || "");
    const lower = rawMsg.toLowerCase();
    const isAuthRevoked =
      lower.includes("invalid_grant") ||
      lower.includes("unauthorized_client") ||
      lower.includes("invalid_client") ||
      lower.includes("token has been expired") ||
      lower.includes("token has been revoked") ||
      lower.includes("401") ||
      lower.includes("invalid credentials");

    if (isAuthRevoked) {
      return {
        state: "token_expired_or_revoked",
        oauthTier: authRes.profile.tier,
        oauthSource: authRes.profile.source,
        dateYmd: todayYmd,
        timezone: safeTz,
        events: [],
        tokenRevokedByGoogle: true,
        errorDetail: "Sesión Google expirada o revocada.",
      };
    }

    return {
      state: "calendar_error",
      oauthTier: authRes.profile.tier,
      oauthSource: authRes.profile.source,
      dateYmd: todayYmd,
      timezone: safeTz,
      events: [],
      errorDetail: rawMsg.slice(0, 180) || "Error temporal leyendo Google Calendar",
    };
  }
};

export interface CalendarCreateResult {
  ok: boolean;
  eventId: string;
  eventTitle: string;
  eventLink: string;
  meetLink?: string;
  startIso: string;
  formattedMessage: string;
  error?: string;
}

export const calendarCreateStructured = async (
  userId: number,
  summary: string,
  start: string,
  end: string,
  description?: string,
  attendees?: string[] | string,
  location?: string
): Promise<CalendarCreateResult> => {
  const cleanTitleFallback = (summary || "Evento").replace(/[\[\]\r\n]+/g, " ").trim();
  try {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      const msg = "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
      return {
        ok: false,
        eventId: "",
        eventTitle: cleanTitleFallback,
        eventLink: "",
        startIso: start,
        formattedMessage: msg,
        error: msg,
      };
    }

    const calendar = google.calendar({ version: "v3", auth });
    const attendeeList = parseAttendeesList(attendees);
    const hasAttendees = attendeeList.length > 0;
    const shouldAddMeet = Boolean(
      hasAttendees ||
      /meet|videollamada|reuni[oó]n|demo|call|llamada/i.test(`${summary} ${description || ""} ${location || ""}`)
    );

    const event: any = {
      summary,
      description: description || "",
      start: { dateTime: start, timeZone: "Europe/Madrid" },
      end: { dateTime: end, timeZone: "Europe/Madrid" },
      ...(location ? { location } : {}),
      ...(hasAttendees ? { attendees: attendeeList } : {}),
      ...(shouldAddMeet ? {
        conferenceData: {
          createRequest: {
            requestId: `silvania-${Date.now()}`,
            conferenceSolutionKey: { type: "hangoutsMeet" }
          }
        }
      } : {})
    };

    const response = await calendar.events.insert({
      calendarId: "primary",
      requestBody: event,
      conferenceDataVersion: shouldAddMeet ? 1 : 0,
      sendUpdates: hasAttendees ? "all" : "none"
    });

    const eventData = response.data;
    const eventId = eventData.id || "";
    const videoEntryUri = eventData.conferenceData?.entryPoints?.find((ep: any) => ep.entryPointType === "video")?.uri;
    const meetLink = (eventData.hangoutLink || videoEntryUri || "").trim() || undefined;
    const realStartIso = eventData.start?.dateTime || eventData.start?.date || start;
    const startStr = new Date(realStartIso).toLocaleString("es-ES", {
      timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit"
    });

    const ownerEmail = await dbService.getUserEmail(userId).catch(() => null);
    const eventTitle = (eventData.summary || summary || "Evento").replace(/[\[\]\r\n]+/g, " ").trim();
    const realLink = buildCanonicalCalendarLink(eventId, eventData.htmlLink || undefined, ownerEmail);
    const ownerEventLink = appendCalendarAuthUser(realLink, ownerEmail);
    const dayMobileLink = buildCalendarDayUrl(realStartIso, ownerEmail);
    const fullMarkdown = `[${eventTitle}](${ownerEventLink})`;
    const attendeesStr = hasAttendees
      ? `\n> 👥 **Invitados:** ${attendeeList.map(a => a.email).join(", ")} (notificación de invitación enviada por email)`
      : "";
    const meetStr = meetLink
      ? `\n> 📹 **Google Meet:** [Google Meet](${meetLink})`
      : "";

    const formattedMessage =
      `✅ **EVENTO PROGRAMADO CON ÉXITO**\n${SEP}\n\n` +
      `CALENDAR_MARKDOWN=${fullMarkdown}\n` +
      `${fullMarkdown}\n` +
      `> 🆔 **ID:** \`${eventId}\`\n` +
      `> ⏰ **Cuándo:** ${startStr}\n` +
      `> 📍 **Lugar:** ${eventData.location || "Google Meet"}` +
      `${meetStr}` +
      `${attendeesStr}\n` +
      `> 🔗 **Enlace directo:** ${fullMarkdown}\n` +
      `> 📱 **Ver día en móvil:** [Abrir día en Calendar](${dayMobileLink})\n\n` +
      `⚠️ OBLIGATORIO: En tu respuesta al usuario incluye SIEMPRE en una línea el Markdown completo: ${fullMarkdown} (prohibido dejar solo "Abrir" o el título sin URL).`;

    return {
      ok: true,
      eventId,
      eventTitle,
      eventLink: realLink,
      meetLink,
      startIso: realStartIso,
      formattedMessage,
    };
  } catch (error: any) {
    console.error("Error en calendarCreate:", error);
    const formattedMessage = `❌ **Error al crear el evento:** ${error.message}\n\n_Asegúrate de que las fechas estén en formato ISO (ej: 2026-10-26T10:00:00+02:00) o consulta las fechas relativas en el chat._`;
    return {
      ok: false,
      eventId: "",
      eventTitle: cleanTitleFallback,
      eventLink: "",
      startIso: start,
      formattedMessage,
      error: error.message,
    };
  }
};

export const calendarCreate = async (
  userId: number,
  summary: string,
  start: string,
  end: string,
  description?: string,
  attendees?: string[] | string,
  location?: string
): Promise<string> => {
  const res = await calendarCreateStructured(userId, summary, start, end, description, attendees, location);
  return res.formattedMessage;
};

export const calendarDelete = async (userId: number, eventId: string) => {
  try {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const calendar = google.calendar({ version: "v3", auth });

    // Obtener información del evento antes de borrarlo
    let summary = "Evento";
    try {
      const existing = await calendar.events.get({ calendarId: "primary", eventId });
      summary = existing.data.summary || "Sin título";
    } catch {}

    await calendar.events.delete({
      calendarId: "primary",
      eventId,
      sendUpdates: "none"
    });

    return `🗑️ **Evento eliminado**\n${SEP}\n📌 **${summary}**\n🆔 **ID:** ${eventId}\n${SEP}`;
  } catch (error: any) {
    return `❌ Error eliminando evento: ${error.message}`;
  }
};

export const calendarUpdate = async (
  userId: number,
  eventId: string,
  summary?: string,
  start?: string,
  end?: string,
  description?: string,
  attendees?: string[] | string,
  sendUpdates?: string,
  location?: string,
  calendarClientOverride?: any
) => {
  try {
    const auth = calendarClientOverride ? null : await getGoogleAuthForUser(userId);
    if (!calendarClientOverride && !auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const calendar = calendarClientOverride || google.calendar({ version: "v3", auth: auth ?? undefined });

    // Obtener el evento actual para preservar otros campos y combinar asistentes
    const existing = await calendar.events.get({ calendarId: "primary", eventId });
    const eventData = existing.data;

    const normText = (v: any) => String(v ?? "").replace(/\r\n/g, "\n").trim();
    const parseIsoMs = (iso?: string | null): number | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? ms : null;
    };
    const existingSummary = normText(eventData.summary);
    const existingDesc = normText(eventData.description);
    const existingLoc = normText(eventData.location);
    const existingStartMs = parseIsoMs(eventData.start?.dateTime || eventData.start?.date);
    const existingEndMs = parseIsoMs(eventData.end?.dateTime || eventData.end?.date);

    const summaryChanged = summary !== undefined && normText(summary) !== existingSummary;
    const descriptionChanged = description !== undefined && normText(description) !== existingDesc;
    const locationChanged = location !== undefined && normText(location) !== existingLoc;
    const startMs = start ? parseIsoMs(start) : null;
    const startChanged = Boolean(start && (existingStartMs === null || startMs === null || startMs !== existingStartMs));
    const endMs = end ? parseIsoMs(end) : null;
    const endChanged = Boolean(end && (existingEndMs === null || endMs === null || endMs !== existingEndMs));

    const patchBody: any = {};
    if (summaryChanged) patchBody.summary = summary;
    if (descriptionChanged) patchBody.description = description;
    if (locationChanged) patchBody.location = location;
    if (startChanged && start) {
      patchBody.start = { dateTime: start, timeZone: eventData.start?.timeZone || "Europe/Madrid" };
    }
    if (endChanged && end) {
      patchBody.end = { dateTime: end, timeZone: eventData.end?.timeZone || "Europe/Madrid" };
    }

    const newAttendees = parseAttendeesList(attendees);
    const addedEmails: string[] = [];
    const alreadyInvitedEmails: string[] = [];

    if (newAttendees.length > 0) {
      const existingList: any[] = Array.isArray(eventData?.attendees) ? eventData.attendees : [];
      const existingEmails = new Set<string>(
        existingList
          .map((a: any) => a?.email?.toLowerCase())
          .filter((e: unknown): e is string => typeof e === "string" && e.length > 0)
      );
      const finalAttendees: { email: string }[] = existingList
        .filter((a: any) => Boolean(a?.email))
        .map((a: any) => ({ email: String(a.email) }));

      for (const na of newAttendees) {
        const low = na.email.toLowerCase();
        if (!existingEmails.has(low)) {
          finalAttendees.push(na);
          existingEmails.add(low);
          addedEmails.push(na.email);
        } else {
          alreadyInvitedEmails.push(na.email);
        }
      }
      if (addedEmails.length > 0) {
        patchBody.attendees = finalAttendees;
      }
    }

    const hasOtherChanges =
      summaryChanged ||
      descriptionChanged ||
      locationChanged ||
      startChanged ||
      endChanged;
    const willNotifyByCalendar = hasOtherChanges || addedEmails.length > 0;
    const effectiveSendUpdates = sendUpdates || (addedEmails.length > 0 ? "all" : "none");

    const updatedEvent =
      hasOtherChanges || addedEmails.length > 0
        ? (
            await calendar.events.patch({
              calendarId: "primary",
              eventId,
              requestBody: patchBody,
              sendUpdates: effectiveSendUpdates as any,
            })
          ).data
        : eventData;

    const ownerEmail = calendarClientOverride
      ? extractEmailFromCalendarEid(updatedEvent.htmlLink) || null
      : await dbService.getUserEmail(userId).catch(() => null);
    const updatedStartRaw = updatedEvent.start?.dateTime || updatedEvent.start?.date || "";
    const startStr = new Date(updatedStartRaw).toLocaleString("es-ES", {
      timeZone: "Europe/Madrid", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit"
    });

    const realLink = buildCanonicalCalendarLink(eventId, updatedEvent.htmlLink || undefined, ownerEmail);
    const ownerEventLink = appendCalendarAuthUser(realLink, ownerEmail);
    const dayMobileLink = buildCalendarDayUrl(updatedStartRaw, ownerEmail);
    const linkStr = formatEventLink(updatedEvent.summary || summary || "Evento", ownerEventLink);
    const meetLink = extractMeetLinkFromEvent(updatedEvent);
    const meetStr = meetLink ? `\n> 📹 **Google Meet:** [Google Meet](${meetLink})` : "";

    const attendeesStr = updatedEvent.attendees && updatedEvent.attendees.length > 0
      ? `\n> 👥 **Asistentes:** ${updatedEvent.attendees
          .filter((a: any) => Boolean(a?.email))
          .map((a: any) => `${a.email} (${translateRsvpStatus(a.responseStatus)})`)
          .join(", ")}${addedEmails.length > 0 ? " _(invitación enviada por email)_" : ""}`
      : "";

    const headerLine = willNotifyByCalendar
      ? `✅ **EVENTO ACTUALIZADO CON ÉXITO**`
      : `ℹ️ **INVITACIÓN YA EXISTENTE EN GOOGLE CALENDAR**`;
    const honestNote = !willNotifyByCalendar && alreadyInvitedEmails.length > 0
      ? `\n\n⚠️ Nota: ${alreadyInvitedEmails.join(", ")} ya figuraba como invitado/a en este evento (estado actual en Calendar: ${updatedEvent.attendees?.filter((a: any) => Boolean(a?.email)).map((a: any) => translateRsvpStatus(a.responseStatus)).join(", ") || "pendiente"}). Google Calendar ya envió su invitación oficial al añadirlo y NO envía correos duplicados desde la API si no cambia la fecha, hora o lista de asistentes. Si deseas recordárselo por correo directo, envía un email con \`gmail_send\` incluyendo el enlace de Meet.`
      : "";

    return `${headerLine}\n${SEP}\n\n` +
           `${linkStr}\n` +
           `> 🆔 **ID:** \`${eventId}\`\n` +
           `> ⏰ **Cuándo:** ${startStr}\n` +
           `> 📍 **Lugar:** ${updatedEvent.location || "Google Meet"}` +
           `${meetStr}` +
           `${attendeesStr}\n` +
           `> 📱 **Ver día en móvil:** [Abrir día en Calendar](${dayMobileLink})\n` +
           `> 🔗 **Enlace directo:** ${ownerEventLink}${honestNote}`;
  } catch (error: any) {
    return `❌ **Error al actualizar el evento:** ${error.message}`;
  }
};

export {
  calendarFindFreeSlots,
  isCalendarSlotFree,
  parseWidgetRequestedSlotPreference,
  resolveWidgetBookingState,
  enforceWidgetReplySlotConsistency,
  type FreeSlotOption,
  type FindFreeSlotsOptions,
  type FindFreeSlotsResult,
  type SlotAvailabilityResult,
  type WidgetRequestedSlotPreference,
  type WidgetResolvedSlotState,
} from "./calendarSlots.js";


