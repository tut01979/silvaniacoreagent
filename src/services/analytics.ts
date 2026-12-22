import crypto from "crypto";
import { dbService } from "../database/db.js";
import type { AnalyticsRangeKey } from "../database/db.js";

export type { AnalyticsRangeKey };

export const ANALYTICS_EVENTS = {
  WEB_LANDING_VIEW: "web_landing_view",
  WEB_WIDGET_OPEN: "web_widget_open",
  WEB_CHAT_MESSAGE: "web_chat_message",
  WEB_BOOKING_COMPLETED: "web_booking_completed",
  TG_START: "tg_start",
  TG_MESSAGE: "tg_message",
  TG_AUTH_REQUESTED: "tg_auth_requested",
  TG_AUTH_COMPLETED: "tg_auth_completed",
  TG_AUTH_FAILED: "tg_auth_failed",
  TG_BILLING_BLOCKED: "tg_billing_blocked",
  YT_AUTH_COMPLETED: "yt_auth_completed",
  YT_VIDEO_PUBLISHED: "yt_video_published",
  MODULE_MARKETING: "module_marketing",
  MODULE_EVA: "module_eva",
  MODULE_SETTER: "module_setter",
  UNIPILE_LEAD_INBOUND: "unipile_lead_inbound",
  UNIPILE_BOOKING_COMPLETED: "unipile_booking_completed",
  UNIPILE_ACCOUNT_LINKED: "unipile_account_linked",
  UNIPILE_ACCOUNT_UNLINKED: "unipile_account_unlinked",
  CHECKOUT_STARTED: "checkout_started",
  CHECKOUT_COMPLETED: "checkout_completed",
  SUBSCRIPTION_CANCELED: "subscription_canceled",
} as const;

export type AnalyticsChannel = "web" | "telegram" | "oauth" | "stripe" | "modules";

const BOT_UA_REGEX = /bot|crawler|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegrambot|uptime|healthcheck|curl|wget|python-requests/i;

export function isLikelyBotRequest(req: any): boolean {
  const ua = String(req?.headers?.["user-agent"] || "").trim();
  if (!ua) return true;
  return BOT_UA_REGEX.test(ua);
}

/**
 * Construye un identificador estable pero anonimizado para visitantes web (sin almacenar IP en claro).
 */
export function buildWebActorId(req: any, explicitSessionId?: unknown): string {
  const rawSid = typeof explicitSessionId === "string" ? explicitSessionId.trim() : "";
  if (rawSid && /^[a-zA-Z0-9_-]{6,64}$/.test(rawSid)) {
    return `web:${rawSid}`;
  }
  const forwarded = req?.headers?.["x-forwarded-for"];
  const ip = (Array.isArray(forwarded) ? forwarded[0] : String(forwarded || req?.ip || req?.socket?.remoteAddress || "anon"))
    .split(",")[0]
    .trim();
  const ua = String(req?.headers?.["user-agent"] || "").slice(0, 120);
  const digest = crypto.createHash("sha256").update(`${ip}|${ua}`).digest("hex").slice(0, 16);
  return `web:${digest}`;
}

export function normalizeTelegramActorId(userId: number | string): string {
  return `tg:${userId}`;
}

const PII_ANALYTICS_KEY_RE = /^(?:name|nombre|email|correo|phone|telefono|tlf|leadName|content|text|message|transcript|eventLink|sheetLink|meetLink|url)$/i;

function sanitizeAnalyticsMetadata(rawMeta?: Record<string, any>): Record<string, any> | null {
  if (!rawMeta || typeof rawMeta !== "object") return null;
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    if (PII_ANALYTICS_KEY_RE.test(k)) continue;
    if (typeof v === "string") {
      if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(v)) continue;
      clean[k] = v.slice(0, 120);
    } else if (typeof v === "number" || typeof v === "boolean") {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Registra un evento de analítica de forma totalmente no bloqueante y sin PII.
 */
export function trackEvent(
  eventType: string,
  channel: AnalyticsChannel,
  actorId: string | number,
  metadata?: Record<string, any>
): void {
  try {
    const cleanActor = typeof actorId === "number"
      ? normalizeTelegramActorId(actorId)
      : String(actorId || "anon").slice(0, 80);

    let metaJson: string | null = null;
    const safeMeta = sanitizeAnalyticsMetadata(metadata);
    if (safeMeta) {
      metaJson = JSON.stringify(safeMeta).slice(0, 600);
    }
    dbService.recordAnalyticsEvent(eventType, channel, cleanActor, metaJson);
  } catch (err: any) {
    console.warn("⚠️ [Analytics] Error silencioso en trackEvent:", err?.message || err);
  }
}

export function trackWebPageView(req: any, page: string): void {
  if (isLikelyBotRequest(req)) return;
  trackEvent(ANALYTICS_EVENTS.WEB_LANDING_VIEW, "web", buildWebActorId(req), { page });
}

export function normalizeRange(raw?: unknown): AnalyticsRangeKey {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "today" || val === "hoy" || val === "1d") return "today";
  if (val === "30d" || val === "mes" || val === "month") return "30d";
  if (val === "all" || val === "todo" || val === "historico" || val === "histórico") return "all";
  return "7d";
}

function pct(part: number, whole: number): string {
  if (!whole || whole <= 0) return "0%";
  return `${Math.round((part / whole) * 100)}%`;
}

export function formatTelegramMetricsReport(range: AnalyticsRangeKey, dashboardUrl?: string): string {
  const data = dbService.getAnalyticsDashboardData(range);
  const s = data.summary;
  const snap = data.snapshot;

  const rangeLabel =
    range === "today"
      ? "Hoy"
      : range === "7d"
        ? "Últimos 7 días"
        : range === "30d"
          ? "Últimos 30 días"
          : "Histórico completo";

  const authRate = pct(s.tgAuthCompletedUsers, s.tgAuthRequestedUsers);
  const webConv = pct(s.webBookings, s.webChatUsers);

  let text = `📊 **MÉTRICAS DE CRECIMIENTO — SILVANIA AI**\n`;
  text += `🗓️ *Periodo:* ${rangeLabel}\n\n`;

  text += `🌐 **Web Oficial (\`silvania.ai\`):**\n`;
  text += `• Visitas únicas landing: \`${s.webUniqueVisitors}\` (${s.webLandingViews} vistas)\n`;
  text += `• Personas que abren el chat web: \`${s.webWidgetOpens}\`\n`;
  text += `• Personas que hablan en web: \`${s.webChatUsers}\` (${s.webChatMessages} mensajes)\n`;
  text += `• Citas agendadas desde web: \`${s.webBookings}\` (conv. chat→cita: ${webConv})\n\n`;

  text += `🤖 **Bot de Telegram:**\n`;
  text += `• Personas que dan \`/start\`: \`${s.tgStartUsers}\` (${s.tgStartNewUsers} nuevos · ${s.tgStartsTotal} pulsaciones)\n`;
  text += `• Usuarios activos en Telegram: \`${s.tgActiveUsers}\` (${s.tgMessagesTotal} mensajes)\n`;
  text += `• Solicitan \`/auth\`: \`${s.tgAuthRequestedUsers}\` (${s.tgAuthRequested} intentos)\n`;
  text += `• Google vinculado (OAuth OK): \`${s.tgAuthCompletedUsers}\` (tasa éxito: ${authRate})\n`;
  if (s.tgAuthFailed > 0) {
    text += `• Fallos OAuth detectados: \`${s.tgAuthFailed}\`\n`;
  }
  text += `\n`;

  const activeUnipile = dbService.countActiveUnipileAccounts();
  const maxUnipile = Math.max(1, parseInt(process.env.UNIPILE_MAX_ACCOUNTS || "10", 10) || 10);

  text += `💳 **Cuentas, Módulos y Negocio:**\n`;
  text += `• Cuentas Google conectadas (total real): \`${snap.linkedGoogleEmails}\` (${snap.activeGoogleTokens} tokens)\n`;
  text += `• Plazas Unipile (WhatsApp/LinkedIn): \`${activeUnipile}/${maxUnipile}\`\n`;
  text += `• Suscripciones: Activas \`${snap.subscriptions.active}\` · Trial \`${snap.subscriptions.trialing}\` · Canceladas \`${snap.subscriptions.canceled}\`\n`;
  text += `• Checkout iniciados / pagados: \`${s.checkoutStarted}\` / \`${s.checkoutCompleted}\`\n`;
  text += `• Uso módulos (Marketing / Setter / Eva): \`${s.moduleMarketing}\` / \`${s.moduleSetter}\` / \`${s.moduleEva}\`\n`;
  if (s.unipileBookings > 0) {
    text += `• Citas agendadas desde Setter (WhatsApp/LinkedIn): \`${s.unipileBookings}\`\n`;
  }
  if (s.ytVideosPublished > 0) {
    text += `• Vídeos publicados en YouTube: \`${s.ytVideosPublished}\`\n`;
  }
  text += `• Incidentes seguridad (${rangeLabel}): \`${s.securityIncidentsInRange}\` (total: ${snap.totalSecurityIncidents})\n\n`;

  if (dashboardUrl) {
    text += `📈 **Dashboard visual completo:** [Abrir Panel de Métricas](${dashboardUrl})\n\n`;
  }
  text += `💡 *Comandos rápidos:* \`/metricas hoy\` · \`/metricas 7d\` · \`/metricas 30d\` · \`/metricas todo\` · \`/metricas exportar\``;
  return text;
}

export function buildAnalyticsCsv(range: AnalyticsRangeKey): string {
  const rows = dbService.getAnalyticsEventsForExport(range);
  let csv = "ID,EventType,Channel,ActorID,Metadata,CreatedAtLocal\n";
  for (const r of rows) {
    const meta = (r.metadata || "").replace(/"/g, '""');
    const actor = (r.actorId || "").replace(/"/g, '""');
    csv += `${r.id},"${r.eventType}","${r.channel}","${actor}","${meta}","${r.createdAt}"\n`;
  }
  return csv;
}
