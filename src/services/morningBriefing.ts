import { dbService } from "../database/db.js";
import { configManager } from "./configManager.js";
import { config } from "../config/config.js";
import { MOTIVATIONAL_QUOTES } from "../config/quotes.js";
import { llmService } from "./llm.js";
import { resolveUserCapabilities, hasExecutiveToolsAccess, isMetricsAdminUser } from "./planCapabilities.js";
import { clearUserGogCredentials } from "../tools/gogWrapper.js";
import {
  inspectMorningCalendarState,
  type InspectMorningCalendarDeps,
  type MorningCalendarInspection,
} from "../tools/calendar.js";
import {
  hashQuoteText,
  morningRadarService,
  type MorningRadarDeps,
  type MorningRadarResult,
} from "./morningRadar.js";
import { formatSafeErrorForLog } from "./security.js";

export type ReflectionThemeKey =
  | "foco"
  | "constancia"
  | "clientes"
  | "aprendizaje"
  | "energia"
  | "orden"
  | "valentia_comercial";

const REFLECTION_THEMES: Array<{
  key: ReflectionThemeKey;
  labelEs: string;
  labelEn: string;
  fallbackActionEs: string;
  fallbackActionEn: string;
}> = [
  {
    key: "foco",
    labelEs: "Foco",
    labelEn: "Focus",
    fallbackActionEs: "Elige una sola tarea prioritaria antes de abrir notificaciones y dale los primeros 45 minutos sin interrupciones.",
    fallbackActionEn: "Pick one priority deliverable before checking notifications and give it 45 uninterrupted minutes.",
  },
  {
    key: "constancia",
    labelEs: "Constancia",
    labelEn: "Consistency",
    fallbackActionEs: "Avanza hoy un bloque concreto de producto o seguimiento comercial aunque sea pequeño: la constancia diaria gana al sprint aislado.",
    fallbackActionEn: "Move one concrete product or follow-up block forward today—daily consistency beats one-off sprints.",
  },
  {
    key: "clientes",
    labelEs: "Clientes",
    labelEn: "Customers",
    fallbackActionEs: "Contacta hoy con una persona o negocio real para escuchar cómo usa lo que construyes y detectar un ajuste útil.",
    fallbackActionEn: "Check in with one real customer or prospect today to learn how they use your work and spot one practical improvement.",
  },
  {
    key: "aprendizaje",
    labelEs: "Aprendizaje",
    labelEn: "Learning",
    fallbackActionEs: "Anota al terminar el bloque de la mañana qué funcionó mejor y qué fricción puedes simplificar hoy mismo.",
    fallbackActionEn: "Write down one friction point you noticed this morning and simplify it before wrapping up today.",
  },
  {
    key: "energia",
    labelEs: "Energía",
    labelEn: "Energy",
    fallbackActionEs: "Cuida el ritmo desde primera hora: hidrátate, marca bloques cortos con descanso breve y protege el cierre de tu jornada.",
    fallbackActionEn: "Protect your energy from hour one: work in focused blocks with brief breaks and guard your end-of-day shutdown.",
  },
  {
    key: "orden",
    labelEs: "Orden",
    labelEn: "Clarity",
    fallbackActionEs: "Deja cerrados dos pendientes menores en los próximos 20 minutos para despejar la cabeza antes de entrar en lo importante.",
    fallbackActionEn: "Clear two small loose ends in the next 20 minutes to free mental space for your main work.",
  },
  {
    key: "valentia_comercial",
    labelEs: "Valentía comercial",
    labelEn: "Commercial courage",
    fallbackActionEs: "Envía hoy esa propuesta, seguimiento o mensaje pendiente que llevas posponiendo; cada conversación real aporta claridad.",
    fallbackActionEn: "Send the one proposal, follow-up, or outreach message you have been postponing—real conversations bring clarity.",
  },
];

export interface MorningBriefingDeps {
  now?: () => Date;
  calendarDeps?: InspectMorningCalendarDeps;
  radarDeps?: MorningRadarDeps;
  loadUserLocale?: (userId: number) => Promise<string>;
  generateReflectionText?: (prompt: string) => Promise<string>;
  purgeRevokedToken?: (userId: number, email?: string | null) => Promise<void>;
}

export interface MorningBriefingBuildResult {
  text: string;
  calendar: MorningCalendarInspection;
  radar: MorningRadarResult;
  reflectionTheme: ReflectionThemeKey;
  quoteHash: string;
  needsAdminAuthReport?: "not_linked" | "expired_or_revoked";
}

function getZonedDateLabel(date: Date, timezone: string, locale: string): { ymd: string; displayDate: string } {
  const tz = timezone || "Europe/Madrid";
  try {
    const ymd = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
    const displayDate = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "es-ES", {
      timeZone: tz,
      weekday: "long",
      day: "2-digit",
      month: "long",
    }).format(date);
    return { ymd, displayDate };
  } catch {
    return { ymd: date.toISOString().slice(0, 10), displayDate: date.toDateString() };
  }
}

function pickNextNonRepeatingThemeAndQuote(
  userId: number,
  now: Date
): { theme: (typeof REFLECTION_THEMES)[number]; quote: string; quoteHash: string } {
  const recent = dbService.listRecentMorningReflections(userId, 14);
  const recentThemes = new Set(recent.slice(0, 4).map((r) => r.themeKey));
  const recentHashes = new Set(recent.map((r) => r.quoteHash));

  const dayOffset = Math.floor(now.getTime() / 86_400_000) + Math.abs(userId % 7);

  let chosenTheme = REFLECTION_THEMES[dayOffset % REFLECTION_THEMES.length];
  for (let i = 0; i < REFLECTION_THEMES.length; i++) {
    const cand = REFLECTION_THEMES[(dayOffset + i) % REFLECTION_THEMES.length];
    if (!recentThemes.has(cand.key)) {
      chosenTheme = cand;
      break;
    }
  }

  let chosenQuote = MOTIVATIONAL_QUOTES[dayOffset % MOTIVATIONAL_QUOTES.length];
  let chosenHash = hashQuoteText(chosenQuote);
  for (let i = 0; i < MOTIVATIONAL_QUOTES.length; i++) {
    const cand = MOTIVATIONAL_QUOTES[(dayOffset + i) % MOTIVATIONAL_QUOTES.length];
    const h = hashQuoteText(cand);
    if (!recentHashes.has(h)) {
      chosenQuote = cand;
      chosenHash = h;
      break;
    }
  }

  return { theme: chosenTheme, quote: chosenQuote, quoteHash: chosenHash };
}

function buildAgendaSection(
  userId: number,
  cal: MorningCalendarInspection,
  locale: string
): { blockText: string; firstFocusHint?: string; needsAdminAuthReport?: "not_linked" | "expired_or_revoked" } {
  const isEn = locale === "en";
  const pendingOwnerTasks = dbService
    .listBackgroundTasksForUser(userId, { statuses: ["pending", "waiting_approval"], limit: 4 })
    .filter((t) => t.taskType !== "cron_morning" && t.taskType !== "cron_evening" && t.taskType !== "cron_briefing_0630");

  if (cal.state === "linked_with_events") {
    const lines = [
      isEn ? `🗓️ **Your schedule today (${cal.timezone})**` : `🗓️ **Tu agenda de hoy (${cal.timezone})**`,
    ];
    for (const ev of cal.events) {
      const timeStr = ev.isAllDay ? (isEn ? "All day" : "Todo el día") : `${ev.startLabel}–${ev.endLabel}`;
      const extraParts = [
        ev.location ? `📍 ${ev.location}` : "",
        ev.hasMeet ? "📹 Meet" : "",
      ].filter(Boolean);
      lines.push(
        `• **${timeStr}** — [${ev.title}](${ev.eventUrl})${extraParts.length > 0 ? ` (${extraParts.join(" · ")})` : ""}`
      );
    }
    if (pendingOwnerTasks.length > 0) {
      lines.push(
        isEn
          ? `📌 _You also have ${pendingOwnerTasks.length} pending item(s) in \`/tareas\`._`
          : `📌 _Además tienes ${pendingOwnerTasks.length} asunto(s) pendiente(s) en \`/tareas\`._`
      );
    }
    return {
      blockText: lines.join("\n"),
      firstFocusHint: cal.events[0]?.title,
    };
  }

  if (cal.state === "linked_empty") {
    const lines: string[] = [];
    if (pendingOwnerTasks.length > 0) {
      const topTask = pendingOwnerTasks[0].instruction.slice(0, 90);
      lines.push(
        isEn
          ? `🗓️ **Schedule:** Google Calendar connected (${cal.oauthTier}), no events scheduled today. Priority focus from your queue: _${topTask}_.`
          : `🗓️ **Agenda:** Tu Google Calendar está conectado (${cal.oauthTier}) y hoy no tienes citas programadas. Foco sugerido de tus pendientes: _${topTask}_.`
      );
      return { blockText: lines.join("\n"), firstFocusHint: topTask };
    }
    lines.push(
      isEn
        ? `🗓️ **Schedule:** Google Calendar connected (${cal.oauthTier}), no events scheduled today.`
        : `🗓️ **Agenda:** Tu Google Calendar está conectado (${cal.oauthTier}) y hoy no tienes eventos programados.`
    );
    return { blockText: lines.join("\n") };
  }

  if (cal.state === "not_linked") {
    return {
      blockText: isEn
        ? `🔗 **Schedule:** Google account is not linked yet, so Calendar could not be checked. Run \`/auth\` when you want to connect it.`
        : `🔗 **Agenda:** Aún no tienes cuenta de Google vinculada, por lo que no pude consultar Calendar. Usa \`/auth\` cuando quieras conectarla.`,
      needsAdminAuthReport: "not_linked",
    };
  }

  if (cal.state === "token_expired_or_revoked") {
    return {
      blockText: isEn
        ? `⚠️ **Schedule:** Your Google connection expired or needs re-authorization, so today's Calendar could not be read. Reconnect once with \`/auth\`.`
        : `⚠️ **Agenda:** Tu sesión de Google caducó o requiere reautorización y no se pudo leer Calendar. Reconecta una vez con \`/auth\`.`,
      needsAdminAuthReport: "expired_or_revoked",
    };
  }

  return {
    blockText: isEn
      ? `⚠️ **Schedule:** Temporary error reading Google Calendar today; your link stays intact and we do not assume an empty day.`
      : `⚠️ **Agenda:** Hubo un error temporal al leer Google Calendar; tu vinculación sigue intacta y lo reintentaremos más tarde.`,
  };
}

async function generateWarmBuilderReflection(opts: {
  userId: number;
  locale: string;
  theme: (typeof REFLECTION_THEMES)[number];
  quote: string;
  focusHint?: string;
  deps?: MorningBriefingDeps;
}): Promise<string> {
  const isEn = opts.locale === "en";
  const recentExcerpts = dbService
    .listRecentMorningReflections(opts.userId, 5)
    .map((r) => String(r.reflectionExcerpt || "").trim())
    .filter(Boolean);

  const fallbackText =
    `✨ _"${opts.quote}"_\n\n` +
    (isEn
      ? `Today's angle (**${opts.theme.labelEn}**): keep steady momentum on what moves your business forward without trying to solve everything at once. 👉 **Small action for today:** ${opts.focusHint ? `Advance your block on "${opts.focusHint}" first.` : opts.theme.fallbackActionEn}`
      : `Enfoque de hoy (**${opts.theme.labelEs}**): avanza con calma y constancia en lo que realmente construye valor, sin dispersarte en frentes secundarios. 👉 **Acción pequeña de hoy:** ${opts.focusHint ? `Dedica tu primer bloque de foco a «${opts.focusHint}».` : opts.theme.fallbackActionEs}`);

  const hasLlmKey = Boolean(process.env.OPENROUTER_API_KEY || process.env.GROQ_API_KEY);
  if (!hasLlmKey && !opts.deps?.generateReflectionText) {
    return fallbackText;
  }

  const avoidLine =
    recentExcerpts.length > 0
      ? `Evita repetir aperturas o ideas literales recientes como: ${recentExcerpts.slice(0, 3).map((x) => `"${x.slice(0, 80)}"`).join(" | ")}.`
      : "";

  const prompt = isEn
    ? `Write a brief, warm, practical and genuinely motivating morning reflection (3 sentences max, ~280 chars) for a solo founder building a product. Focus angle today: ${opts.theme.labelEn}. Quote to weave in briefly: "${opts.quote}". ${opts.focusHint ? `Anchor the closing micro-action subtly to: "${opts.focusHint}".` : `Close with one small concrete action (${opts.theme.fallbackActionEn}).`} No empty hype or clichés. ${avoidLine}`
    : `Escribe una reflexión matinal breve, cercana, positiva y práctica (máximo 3-4 líneas, sin sermones largos ni promesas vacías) para un fundador en solitario en fase de validación. Enfoque del día: **${opts.theme.labelEs}**. Cita de apoyo para integrar con naturalidad: "${opts.quote}". ${opts.focusHint ? `Conecta el cierre con una pequeña acción práctica relacionada con: "${opts.focusHint}".` : `Cierra con una acción pequeña y concreta para hoy (${opts.theme.fallbackActionEs}).`} ${avoidLine}`;

  try {
    const out = opts.deps?.generateReflectionText
      ? await opts.deps.generateReflectionText(prompt)
      : String((await llmService.chatWithoutTools([{ role: "system", content: "Eres Silvania CoreAgent, cercana, positiva, práctica y honesta." }, { role: "user", content: prompt }])) || "");
    const clean = out.trim();
    if (!clean || clean.length < 30) return fallbackText;
    return `✨ ${clean}`;
  } catch {
    return fallbackText;
  }
}

/**
 * Construye el briefing matinal personal completo y aislado por cuenta (`userId`):
 * 1. Saludo y Agenda real en zona horaria del dueño (distinguiendo estados OAuth prod/beta).
 * 2. Radar del día con noticias frescas verificadas (España/Europa/Mundo + IA).
 * 3. Reflexión diaria positiva y variada sin repetir días anteriores.
 */
export async function buildOwnerMorningBriefing(
  userId: number,
  deps?: MorningBriefingDeps
): Promise<MorningBriefingBuildResult> {
  const now = deps?.now ? deps.now() : new Date();
  const prefs = dbService.getBackgroundTaskPrefs(userId);
  const timezone = prefs.timezone || "Europe/Madrid";

  let locale = "es";
  if (deps?.loadUserLocale) {
    locale = (await deps.loadUserLocale(userId).catch(() => "es")) || "es";
  } else {
    try {
      const cfg = await configManager.loadConfig(userId);
      if (cfg?.language) locale = cfg.language;
      else if (cfg?.locale) locale = cfg.locale;
    } catch {}
  }
  const isEn = locale.toLowerCase().startsWith("en");

  const { ymd, displayDate } = getZonedDateLabel(now, timezone, locale);
  const calendar = await inspectMorningCalendarState(userId, timezone, now, deps?.calendarDeps);

  if (calendar.state === "token_expired_or_revoked" && calendar.tokenRevokedByGoogle) {
    try {
      const email = await dbService.getUserEmail(userId).catch(() => null);
      if (deps?.purgeRevokedToken) {
        await deps.purgeRevokedToken(userId, email);
      } else {
        await dbService.deleteUserToken(userId);
        await clearUserGogCredentials(userId, email || undefined);
      }
    } catch {}
  }

  const agenda = buildAgendaSection(userId, calendar, locale);
  const effectiveRadarDeps: MorningRadarDeps = {
    ...(deps?.radarDeps || {}),
    now: deps?.radarDeps?.now || deps?.now || (() => now),
  };
  const radar = await morningRadarService.getMorningRadarDetailed({
    userId,
    locale,
    timezone,
    deps: effectiveRadarDeps,
  });

  const { theme, quote, quoteHash } = pickNextNonRepeatingThemeAndQuote(userId, now);
  const reflection = await generateWarmBuilderReflection({
    userId,
    locale,
    theme,
    quote,
    focusHint: agenda.firstFocusHint,
    deps,
  });

  // Registrar noticias y reflexión emitidas exclusivamente para esta cuenta
  if (radar.selectedItems.length > 0) {
    try {
      dbService.recordMorningNewsHistory(
        userId,
        radar.selectedItems.map((it) => ({
          canonicalUrl: it.canonicalUrl,
          normalizedTitle: it.normalizedTitle,
          section: it.section,
          source: it.source,
          publishedAt: it.publishedAtIso,
          sentDateYmd: ymd,
          createdAt: now.toISOString(),
        }))
      );
    } catch {}
  }

  try {
    dbService.recordMorningReflection(userId, {
      sentDateYmd: ymd,
      themeKey: theme.key,
      quoteHash,
      reflectionExcerpt: reflection.replace(/^✨\s*/, "").slice(0, 120),
      createdAt: now.toISOString(),
    });
  } catch {}

  const greeting = isEn
    ? `☀️ **Good morning!** Here is your briefing for **${displayDate}**:`
    : `☀️ **¡Buenos días!** Aquí tienes tu resumen para **${displayDate}**:`;

  const text = `${greeting}\n\n${agenda.blockText}\n\n${radar.markdown}\n\n${reflection}`;

  return {
    text,
    calendar,
    radar,
    reflectionTheme: theme.key,
    quoteHash,
    needsAdminAuthReport: agenda.needsAdminAuthReport,
  };
}

/**
 * Construye el aviso técnico administrativo separado y minimizado (sin emails ni IDs de usuarios)
 * sobre cuentas con vinculación pendiente o expirada.
 */
export async function buildMinimizedAdminAuthSummary(
  inspectFn: (userId: number) => Promise<MorningCalendarInspection> = (uid) => inspectMorningCalendarState(uid)
): Promise<string | null> {
  try {
    const users = await dbService.getAllUsers();
    let notLinkedCount = 0;
    let expiredCount = 0;
    let transientErrorCount = 0;

    for (const u of users) {
      const uid = Number(u.userId);
      if (!uid) continue;
      if (!isMetricsAdminUser(uid)) {
        const caps = await resolveUserCapabilities(uid).catch(() => null);
        if (!caps || !hasExecutiveToolsAccess(caps)) continue;
      }
      const res = await inspectFn(uid);
      if (res.state === "not_linked") notLinkedCount++;
      else if (res.state === "token_expired_or_revoked") expiredCount++;
      else if (res.state === "calendar_error") transientErrorCount++;
    }

    if (notLinkedCount === 0 && expiredCount === 0 && transientErrorCount === 0) {
      return null;
    }

    const parts: string[] = [];
    if (notLinkedCount > 0) parts.push(`${notLinkedCount} cuenta(s) aún sin Google vinculado`);
    if (expiredCount > 0) parts.push(`${expiredCount} sesión(es) Google expirada(s) o con desajuste`);
    if (transientErrorCount > 0) parts.push(`${transientErrorCount} lectura(s) con error temporal de Calendar`);

    return (
      `ℹ️ **Resumen técnico de vinculaciones Google (agregado, sin PII):**\n` +
      `• ${parts.join("\n• ")}`
    );
  } catch (err: any) {
    console.warn("⚠️ [MorningBriefing] Error generando resumen técnico de cuentas:", formatSafeErrorForLog(err));
    return null;
  }
}

export function getPrimaryAdminUserId(): number {
  return config.marketing?.adminIds?.[0] || 1572946817;
}
