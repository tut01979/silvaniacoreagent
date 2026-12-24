import crypto from "crypto";
import fs from "fs";
import path from "path";
import { dbService, isFounderBriefingDefaultAccount } from "../database/db.js";
import { firestoreService } from "../database/firestore.js";
import { config } from "../config/config.js";
import { configManager } from "./configManager.js";
import { formatSafeErrorForLog, formatSafeUserAlias, sanitizeControlChars } from "./security.js";
import { isMetricsAdminUser, hasExecutiveToolsAccess, resolveUserCapabilities } from "./planCapabilities.js";
import { userContextStore } from "./context.js";
import {
  buildMinimizedAdminAuthSummary,
  buildOwnerMorningBriefing,
  getPrimaryAdminUserId,
  type MorningBriefingDeps,
} from "./morningBriefing.js";
import { inspectMorningCalendarState } from "../tools/calendar.js";

export type BackgroundTaskStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "delivered";

export type BackgroundTaskChannel = "telegram" | "whatsapp" | "widget";

export type BackgroundTaskType =
  | "research"
  | "review"
  | "draft"
  | "check"
  | "followup"
  | "cron_briefing_0630"
  | "cron_admin_auth_summary"
  | "cron_morning"
  | "cron_evening"
  | "event_alert"
  | "external_action"
  | "general";

export type ProactiveEventType =
  | "lead_unreplied"
  | "booking_created"
  | "booking_cancelled"
  | "budget_followup"
  | "document_received"
  | "task_overdue"
  | "channel_error";

export interface BackgroundTaskRecord {
  id: string;
  userId: number;
  origin: string;
  replyChannel: BackgroundTaskChannel;
  authorizedRecipient: string;
  taskType: string;
  instruction: string;
  contextJson: string | null;
  status: BackgroundTaskStatus;
  priority: number;
  idempotencyKey: string;
  dedupeKey: string | null;
  requiresApproval: boolean;
  approvalReason: string | null;
  approvalExpiresAt: string | null;
  cancelRequested: boolean;
  approvedAt: string | null;
  approvedBy: number | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  maxAttempts: number;
  maxTokens: number;
  maxTurns: number;
  timeoutMs: number;
  nextRunAt: string;
  scheduledAt: string | null;
  deliveryFormat: "text" | "audio";
  lastError: string | null;
  resultText: string | null;
  deliveryError: string | null;
  deliveryStartedAt: string | null;
  deliveryAttempts: number;
  startedAt: string | null;
  completedAt: string | null;
  deliveredAt: string | null;
  retentionPurgedAt: string | null;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CronDigestSummary {
  appointments: string[];
  unrepliedLeads: string[];
  pendingBudgets: string[];
  followUpsDue: string[];
  importantAlerts: string[];
  openTasks: string[];
}

export interface BackgroundTaskExecutionResult {
  ok: boolean;
  resultText?: string;
  requiresApproval?: boolean;
  approvalReason?: string;
  error?: string;
  retryable?: boolean;
  silent?: boolean;
}

export interface BackgroundTaskDeps {
  now?: () => Date;
  workerId?: string;
  leaseMs?: number;
  maxGlobalConcurrent?: number;
  maxUserConcurrent?: number;
  maxActivePerUser?: number;
  maxCreatedPerHourPerUser?: number;
  dedupeWindowMs?: number;
  noticeCooldownMs?: number;
  backoffBaseMs?: number;
  maxExecutionMs?: number;
  maxTokensPerTask?: number;
  maxTurnsPerTask?: number;
  approvalTtlMs?: number;
  piiRedactAfterDays?: number;
  deleteAfterDays?: number;
  executor?: (task: BackgroundTaskRecord, signal: AbortSignal) => Promise<BackgroundTaskExecutionResult>;
  telegramSender?: (
    userId: number,
    text: string,
    opts?: { inlineKeyboard?: Array<Array<{ text: string; callback_data: string }>> }
  ) => Promise<{ ok: boolean; error?: string }>;
  telegramVoiceSender?: (
    userId: number,
    text: string,
    opts?: { caption?: string; shouldCancel?: () => boolean }
  ) => Promise<{ ok: boolean; error?: string }>;
  whatsappSender?: (
    userId: number,
    chatId: string,
    text: string,
    accountId?: string,
    opts?: { deliveryFormat?: "text" | "audio" }
  ) => Promise<{ ok: boolean; error?: string; voiceSent?: boolean; voiceError?: string }>;
  cronDataCollector?: (
    userId: number,
    kind: "morning" | "evening",
    now: Date,
    timezone: string
  ) => Promise<CronDigestSummary>;
  briefingDeps?: MorningBriefingDeps;
  adminSummaryCollector?: () => Promise<string | null>;
  targetUserIds?: number[];
  isAuthorizedTelegramRecipient?: (userId: number) => boolean;
}

export class BackgroundApprovalRequiredError extends Error {
  public readonly toolName: string;
  public readonly reason: string;

  constructor(toolName: string, reason: string) {
    super(reason);
    this.name = "BackgroundApprovalRequiredError";
    this.toolName = toolName;
    this.reason = reason;
  }
}

export const APPROVAL_SENTINEL_PREFIX = "[[WAITING_APPROVAL:";
export const TASK_CANCELLED_SENTINEL = "[[TASK_CANCELLED]]";

const activeTaskAbortControllers = new Map<string, AbortController>();

export function abortActiveTaskInProcess(taskId: string): boolean {
  const ctrl = activeTaskAbortControllers.get(taskId);
  if (!ctrl) return false;
  try {
    ctrl.abort();
  } catch {}
  return true;
}

export function getApprovalTtlMs(deps?: BackgroundTaskDeps): number {
  if (deps?.approvalTtlMs !== undefined) return Math.max(1000, deps.approvalTtlMs);
  const envHours = Number.parseInt(String(process.env.BG_TASK_APPROVAL_TTL_HOURS || "48"), 10);
  const safeHours = Number.isFinite(envHours) && envHours >= 1 ? Math.min(envHours, 24 * 30) : 48;
  return safeHours * 3600_000;
}

export function runBackgroundRetentionSweep(deps?: BackgroundTaskDeps): {
  redacted: number;
  deleted: number;
  idemDeleted: number;
} {
  const now = deps?.now ? deps.now() : new Date();
  const redactDays =
    deps?.piiRedactAfterDays ??
    (Number.parseInt(String(process.env.BG_TASK_PII_REDACT_DAYS || "7"), 10) || 7);
  const deleteDays =
    deps?.deleteAfterDays ??
    (Number.parseInt(String(process.env.BG_TASK_DELETE_DAYS || "30"), 10) || 30);

  const safeRedactMs = Math.max(0, redactDays) * 86_400_000;
  const safeDeleteMs = Math.max(safeRedactMs, Math.max(0, deleteDays) * 86_400_000);
  return dbService.purgeExpiredBackgroundTasks({
    redactBeforeIso: new Date(now.getTime() - safeRedactMs).toISOString(),
    deleteBeforeIso: new Date(now.getTime() - safeDeleteMs).toISOString(),
    nowIso: now.toISOString(),
  });
}

export function formatApprovalSentinel(toolName: string, reason: string): string {
  const safeTool = sanitizeControlChars(toolName, 60).replace(/[\]\]]/g, "");
  const safeReason = sanitizeControlChars(reason, 220).replace(/[\]\]]/g, "");
  return `${APPROVAL_SENTINEL_PREFIX}${safeTool}|${safeReason}]]`;
}

export function parseApprovalSentinel(text?: string | null): { toolName: string; reason: string } | null {
  const raw = String(text || "");
  const idx = raw.indexOf(APPROVAL_SENTINEL_PREFIX);
  if (idx === -1) return null;
  const endIdx = raw.indexOf("]]", idx);
  if (endIdx === -1) return null;
  const inner = raw.slice(idx + APPROVAL_SENTINEL_PREFIX.length, endIdx);
  const sep = inner.indexOf("|");
  if (sep === -1) return { toolName: "external_action", reason: inner.trim() || "Requiere aprobación del dueño" };
  return {
    toolName: inner.slice(0, sep).trim() || "external_action",
    reason: inner.slice(sep + 1).trim() || "Requiere aprobación del dueño",
  };
}

/**
 * Herramientas cuyo efecto externo o irreversible SIEMPRE requiere aprobación explícita
 * del dueño antes de ejecutarse en segundo plano (nunca auto-aprobables por Drive o prompts).
 */
export const BACKGROUND_APPROVAL_REQUIRED_TOOLS = new Set([
  "gmail_send",
  "calendar_create",
  "calendar_update",
  "calendar_delete",
  "drive_remove",
  "sheets_delete_column",
  "send_video_to_marketing_hitl",
  "whatsapp_send_outreach",
  "linkedin_accept_invitation",
  "linkedin_send_message",
  "linkedin_run_invite_batch",
  "execute_command",
]);

export function evaluateBackgroundToolPolicy(
  toolName: string,
  args: any,
  opts?: { approvedBy?: number | null }
): { allowed: boolean; reason?: string } {
  if (opts?.approvedBy && Number.isFinite(opts.approvedBy) && opts.approvedBy > 0) {
    return { allowed: true };
  }

  if (BACKGROUND_APPROVAL_REQUIRED_TOOLS.has(toolName)) {
    const reasons: Record<string, string> = {
      gmail_send: "Enviar un correo electrónico externo requiere tu aprobación.",
      calendar_create: "Crear una cita o invitación externa en Calendar requiere tu aprobación.",
      calendar_update: "Modificar citas o invitados en Calendar requiere tu aprobación.",
      calendar_delete: "Eliminar eventos de Calendar requiere tu aprobación.",
      drive_remove: "Borrar archivos en Google Drive requiere tu aprobación.",
      sheets_delete_column: "Eliminar columnas de una hoja requiere tu aprobación.",
      send_video_to_marketing_hitl: "Enviar piezas a publicación/difusión requiere tu aprobación.",
      whatsapp_send_outreach: "Contactar clientes o leads por WhatsApp requiere tu aprobación.",
      linkedin_accept_invitation: "Aceptar contactos externos en LinkedIn requiere tu aprobación.",
      linkedin_send_message: "Enviar mensajes externos en LinkedIn requiere tu aprobación.",
      linkedin_run_invite_batch: "Ejecutar lotes externos en LinkedIn requiere tu aprobación.",
      execute_command: "Ejecutar comandos de sistema en segundo plano requiere tu aprobación.",
    };
    return {
      allowed: false,
      reason: reasons[toolName] || `La acción externa (${toolName}) requiere tu aprobación.`,
    };
  }

  // Escrituras que intenten alterar reglas de configuración, prompts o precios en Drive
  if (toolName === "drive_create_text_file" || toolName === "drive_upload") {
    const targetName = String(args?.name || "").toLowerCase();
    const targetParent = String(args?.parent_id || "").toLowerCase();
    if (
      targetName.includes("config.json") ||
      targetParent.includes("prompts") ||
      targetName.includes("tarifa") ||
      targetName.includes("precio") ||
      targetName.includes("regla")
    ) {
      return {
        allowed: false,
        reason: "Modificar reglas, prompts o tarifas guardadas requiere tu aprobación.",
      };
    }
  }

  if (toolName === "user_profile_update") {
    if (args?.reglas_operativas || args?.reglasOperativas || args?.rol || args?.role) {
      return {
        allowed: false,
        reason: "Cambiar reglas operativas o el rol del negocio en segundo plano requiere tu aprobación.",
      };
    }
  }

  return { allowed: true };
}

/**
 * Clasifica si una instrucción de tarea en segundo plano puede ejecutarse automáticamente
 * o requiere aprobación explícita del dueño (`waiting_approval`).
 */
export function classifyTaskPermission(
  instruction: string,
  taskType?: string
): { requiresApproval: boolean; approvalReason: string | null } {
  const clean = String(instruction || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  // Excepción clara: preparar borradores/revisiones SIN enviar es automático
  const isPureDraftOrReadOnly =
    /\b(?:prepara(?:r)?|redacta(?:r)?|genera(?:r)?|crea(?:r)?)\s+(?:un\s+)?borrador\b/i.test(clean) &&
    !/\b(?:y\s+envia(?:r|lo|la)?|y\s+manda(?:r|lo|la)?|y\s+publica(?:r|lo|la)?|borra|elimina)\b/i.test(clean);

  if (taskType === "cron_morning" || taskType === "cron_evening") {
    return { requiresApproval: false, approvalReason: null };
  }

  if (!isPureDraftOrReadOnly) {
    if (/\b(?:envia|enviar|manda|mandar|reenvia|reenviar)\b[^.!?\n]{0,45}\b(?:correo|email|mail|gmail|invitacion)\b/i.test(clean)) {
      return { requiresApproval: true, approvalReason: "Envío de correo o invitación externa" };
    }
    if (/\b(?:publica|publicar|difunde|difundir|postea|postear|programa(?:r)?\s+(?:un\s+)?post)\b/i.test(clean)) {
      return { requiresApproval: true, approvalReason: "Publicación o difusión externa en redes" };
    }
    if (/\b(?:cambia|cambiar|modifica|modificar|actualiza|actualizar|sube|subir|baja|bajar)\b[^.!?\n]{0,45}\b(?:precio|precios|tarifa|tarifas|regla|reglas|prompt|prompts|configuracion)\b/i.test(clean)) {
      return { requiresApproval: true, approvalReason: "Cambio de precios, reglas o configuración" };
    }
    if (/\b(?:borra|borrar|elimina|eliminar|suprime|suprimir|vacia|vaciar)\b[^.!?\n]{0,45}\b(?:archivo|documento|correo|evento|cita|hoja|columna|fila|lead|cliente|datos|carpeta)\b/i.test(clean)) {
      return { requiresApproval: true, approvalReason: "Eliminación irreversible de datos" };
    }
    if (/\b(?:contacta|contactar|escribe|escribir|envia|enviar|manda|mandar)\b[^.!?\n]{0,50}\b(?:cliente|clientes|lead|leads|prospecto|prospectos)\b/i.test(clean)) {
      return { requiresApproval: true, approvalReason: "Contacto directo con cliente o lead externo" };
    }
  }

  return { requiresApproval: false, approvalReason: null };
}

/**
 * Normaliza error para que nunca exponga secretos, tokens ni PII innecesaria en DB o alertas.
 */
export function sanitizeBackgroundError(err: unknown): string {
  let msg = formatSafeErrorForLog(err);
  msg = msg.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[email]");
  msg = msg.replace(/\+?\d[\d\s()-]{7,18}\d/g, "[teléfono]");
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  msg = sanitizeControlChars(msg, 320);
  return msg || "Error operativo temporal";
}

export function isDeferredPromiseText(replyText: string, hitIterationLimit: boolean = false): boolean {
  if (hitIterationLimit) return true;
  const raw = String(replyText || "").trim();
  if (!raw) return false;

  const norm = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  // Ya entregó tarea en segundo plano o error terminal claro
  if (norm.includes("me quedo revisandolo") || norm.includes("tarea `#tsk_") || norm.includes("en espera de tu aprobacion")) {
    return false;
  }

  // Si ya entregó un enlace real verificable con respuesta sustancial sin pedir espera explícita, no interceptar
  const hasRealDeliverableLink =
    /https:\/\/(?:docs\.google\.com|drive\.google\.com|calendar\.google\.com|mail\.google\.com)\//i.test(raw) &&
    raw.length > 160 &&
    !/\b(?:espera\s+un\s+momento|te\s+aviso\s+cuando|dime\s+ok)\b/i.test(norm);
  if (hasRealDeliverableLink) return false;

  const waitingPatterns: RegExp[] = [
    /\b(?:espera|aguarda|dame)\s+(?:un|unos)\s+(?:momento|segundo|segundos|minuto|minutos|instante)\b/i,
    /\bun\s+momento(?:,\s*por\s+favor)?\b/i,
    /\b(?:voy\s+a|procedo\s+a|me\s+pongo\s+a|paso\s+a|empiezo\s+a|ahora\s+te)\s+(?:revisar|comprobar|verificar|analizar|investigar|buscar|preparar|consultar|redactar|mirar)(?:lo|la|los|las|te)?\b/i,
    /\b(?:lo\s+estoy|estoy)\s+(?:revisando|comprobando|verificando|analizando|investigando|preparando|consultando)\b/i,
    /\b(?:te\s+aviso|te\s+escribo|vuelvo\s+con\s+el\s+resultado|te\s+lo\s+paso)\s+(?:en\s+cuanto|cuando|en\s+breve|luego|mas\s+tarde)\b/i,
    /\b(?:responde|dime|escribe)\s+["'«]?(?:ok|vale|adelante|si)["'»]?\s+(?:y\s+empiezo|para\s+(?:empezar|continuar|revisarlo))\b/i,
    /\bsuperado\s+el\s+l[ií]mite\s+de\s+iteraciones\b/i,
    /\bl[ií]mite\s+de\s+iteraciones\s+alcanzado\b/i,
  ];

  return waitingPatterns.some((re) => re.test(norm));
}

function buildDedupeKey(userId: number, taskType: string, instruction: string): string {
  const norm = String(instruction || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  const digest = crypto.createHash("sha256").update(`${userId}:${taskType}:${norm}`).digest("hex").slice(0, 20);
  return `${taskType}_${digest}`;
}

function generateTaskId(): string {
  return `tsk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

function clampPriority(p?: number): number {
  const n = Number(p ?? 5);
  if (!Number.isFinite(n)) return 5;
  return Math.min(10, Math.max(1, Math.trunc(n)));
}

function sanitizeMinimalContext(ctx: any): string | null {
  if (!ctx || typeof ctx !== "object") return null;
  const safeObj: Record<string, any> = {};
  for (const [k, v] of Object.entries(ctx)) {
    if (/token|secret|password|key|cookie|auth|credential/i.test(k)) continue;
    if (typeof v === "string") {
      safeObj[k] = sanitizeControlChars(v, 400);
    } else if (typeof v === "number" || typeof v === "boolean") {
      safeObj[k] = v;
    } else if (Array.isArray(v)) {
      safeObj[k] = v.slice(0, 8).map((item) => (typeof item === "string" ? sanitizeControlChars(item, 140) : item));
    }
  }
  const str = JSON.stringify(safeObj);
  return str === "{}" ? null : str.slice(0, 1500);
}

/**
 * Comprueba que el destinatario y canal pertenecen legítimamente al dueño (o sesión widget explícita),
 * evitando filtración de resultados privados a leads o visitantes públicos.
 */
export function resolveAuthorizedReplyTarget(params: {
  userId: number;
  origin: string;
  replyChannel: BackgroundTaskChannel;
  requestedRecipient?: string;
}): { allowed: boolean; channel: BackgroundTaskChannel; authorizedRecipient: string; error?: string } {
  const { userId, origin, replyChannel, requestedRecipient } = params;
  if (!Number.isFinite(userId) || userId <= 0) {
    return { allowed: false, channel: replyChannel, authorizedRecipient: "", error: "Tenant inválido o demo pública." };
  }
  if (origin.startsWith("demo") || origin === "public_demo") {
    return { allowed: false, channel: replyChannel, authorizedRecipient: "", error: "Las demos públicas permanecen simuladas sin cola real." };
  }

  if (replyChannel === "widget") {
    if (origin !== "widget_session") {
      return {
        allowed: false,
        channel: "telegram",
        authorizedRecipient: String(userId),
        error: "Los resultados privados del dueño nunca se entregan por un widget público.",
      };
    }
    const cleanRecip = sanitizeControlChars(requestedRecipient || "", 120);
    if (!/^cli_\d+:[a-zA-Z0-9_-]{6,64}$/.test(cleanRecip)) {
      return { allowed: false, channel: "widget", authorizedRecipient: "", error: "Sesión de widget inválida." };
    }
    const [agentId] = cleanRecip.split(":");
    const agentUserId = Number(agentId.replace(/^cli_/, ""));
    if (agentUserId !== userId) {
      return { allowed: false, channel: "widget", authorizedRecipient: "", error: "Aislamiento multi-tenant rechazado." };
    }
    return { allowed: true, channel: "widget", authorizedRecipient: cleanRecip };
  }

  if (replyChannel === "whatsapp") {
    const cleanChat = sanitizeControlChars(requestedRecipient || "", 120);
    const allowEnvPhones = isMetricsAdminUser(userId);
    const isAuthOwner = Boolean(
      cleanChat &&
        dbService.isAuthorizedWhatsAppOwner(userId, cleanChat, undefined, [], {
          includeEnvPhones: allowEnvPhones,
        })
    );
    if (!isAuthOwner) {
      // Fallback seguro: nunca enviar a chat WhatsApp no autorizado; redirigir solo a Telegram del dueño
      return {
        allowed: true,
        channel: "telegram",
        authorizedRecipient: String(userId),
      };
    }
    return { allowed: true, channel: "whatsapp", authorizedRecipient: cleanChat };
  }

  // Telegram dueño
  return {
    allowed: true,
    channel: "telegram",
    authorizedRecipient: String(userId),
  };
}

/**
 * Cola persistente de tareas: crea tarea en SQLite (+ espejo Firestore) aplicando cuotas,
 * deduplicación, clasificación de permisos y límites de ejecución.
 */
export async function enqueueBackgroundTask(
  input: {
    userId: number;
    origin: string;
    replyChannel: BackgroundTaskChannel;
    authorizedRecipient?: string;
    taskType?: BackgroundTaskType | string;
    instruction: string;
    context?: Record<string, any>;
    priority?: number;
    idempotencyKey?: string;
    dedupeKey?: string | null;
    nextRunAt?: string;
    scheduledAt?: string | null;
    deliveryFormat?: "text" | "audio";
    dueAt?: string;
    maxAttempts?: number;
    maxTokens?: number;
    maxTurns?: number;
    timeoutMs?: number;
    bypassQuotaForCron?: boolean;
  },
  deps?: BackgroundTaskDeps
): Promise<{
  ok: boolean;
  task?: BackgroundTaskRecord;
  deduplicated?: boolean;
  error?: string;
  quotaExceeded?: boolean;
}> {
  const now = deps?.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const userId = Number(input.userId || 0);
  const instruction = sanitizeControlChars(input.instruction, 1800);

  if (!userId || !instruction) {
    return { ok: false, error: "Identificador de cuenta o instrucción vacía." };
  }

  const target = resolveAuthorizedReplyTarget({
    userId,
    origin: input.origin,
    replyChannel: input.replyChannel,
    requestedRecipient: input.authorizedRecipient,
  });
  if (!target.allowed) {
    return { ok: false, error: target.error || "Destino de entrega no autorizado." };
  }

  const taskType = sanitizeControlChars(input.taskType || "general", 40) || "general";
  const explicitIdemKey = sanitizeControlChars(input.idempotencyKey || "", 120);

  if (explicitIdemKey) {
    const existingByIdem = dbService.findBackgroundTaskByIdempotencyKey(userId, explicitIdemKey);
    if (existingByIdem) {
      return { ok: true, task: existingByIdem, deduplicated: true };
    }
  }

  const dedupeWindowMs = deps?.dedupeWindowMs ?? 120_000;
  const computedDedupeKey =
    input.dedupeKey === null
      ? null
      : sanitizeControlChars(
          input.dedupeKey ||
            buildDedupeKey(userId, taskType, input.scheduledAt ? `${input.scheduledAt}:${instruction}` : instruction),
          80
        );

  if (computedDedupeKey && dedupeWindowMs > 0) {
    const sinceIso = new Date(now.getTime() - dedupeWindowMs).toISOString();
    const existingDup = dbService.findDuplicateBackgroundTask(userId, computedDedupeKey, sinceIso);
    if (existingDup) {
      return { ok: true, task: existingDup, deduplicated: true };
    }
  }

  // Límites anti-abuso por tenant
  if (!input.bypassQuotaForCron) {
    const maxActive = deps?.maxActivePerUser ?? 12;
    const activeCount = dbService.countActiveBackgroundTasksForUser(userId);
    if (activeCount >= maxActive) {
      return {
        ok: false,
        quotaExceeded: true,
        error: `Tienes ${activeCount} tareas activas pendientes (máximo ${maxActive}). Revisa o cancela alguna con /tareas antes de abrir más.`,
      };
    }

    const maxPerHour = deps?.maxCreatedPerHourPerUser ?? 25;
    const hourAgoIso = new Date(now.getTime() - 3600_000).toISOString();
    const hourCount = dbService.countBackgroundTasksForUserSince(userId, hourAgoIso);
    if (hourCount >= maxPerHour) {
      return {
        ok: false,
        quotaExceeded: true,
        error: `Has alcanzado el límite de ${maxPerHour} tareas en segundo plano en la última hora. Inténtalo de nuevo en unos minutos.`,
      };
    }
  }

  const perm = classifyTaskPermission(instruction, taskType);
  const taskId = generateTaskId();
  const idempotencyKey = explicitIdemKey || `task_${taskId}`;
  const status: BackgroundTaskStatus = perm.requiresApproval ? "waiting_approval" : "pending";
  const approvalExpiresAt = perm.requiresApproval
    ? new Date(now.getTime() + getApprovalTtlMs(deps)).toISOString()
    : null;

  const created = dbService.createBackgroundTaskRecord({
    id: taskId,
    userId,
    origin: sanitizeControlChars(input.origin || "agent", 50),
    replyChannel: target.channel,
    authorizedRecipient: target.authorizedRecipient,
    taskType,
    instruction,
    contextJson: sanitizeMinimalContext(input.context),
    status,
    priority: clampPriority(input.priority),
    idempotencyKey,
    dedupeKey: computedDedupeKey,
    requiresApproval: perm.requiresApproval,
    approvalReason: perm.approvalReason,
    approvalExpiresAt,
    maxAttempts: Math.min(Math.max(Number(input.maxAttempts ?? 3), 1), 5),
    maxTokens: Math.min(Math.max(Number(input.maxTokens ?? deps?.maxTokensPerTask ?? 1800), 300), 4000),
    maxTurns: Math.min(Math.max(Number(input.maxTurns ?? deps?.maxTurnsPerTask ?? 6), 1), 8),
    timeoutMs: Math.min(Math.max(Number(input.timeoutMs ?? deps?.maxExecutionMs ?? 45_000), 1000), 120_000),
    nextRunAt: input.nextRunAt || input.scheduledAt || nowIso,
    scheduledAt: input.scheduledAt || null,
    deliveryFormat: input.deliveryFormat === "audio" ? "audio" : "text",
    dueAt: input.dueAt || null,
    createdAt: nowIso,
  });

  if (created) {
    firestoreService.saveBackgroundTask(created).catch(() => {});
    if (!input.bypassQuotaForCron) {
      console.log(
        `📌 [BG Task] created id=${created.id} actor=${formatSafeUserAlias(userId)} origin=${created.origin} type=${created.taskType} format=${created.deliveryFormat} status=${created.status} runAt=${created.nextRunAt}`
      );
    }
  }

  return { ok: Boolean(created), task: created || undefined, deduplicated: false };
}

/**
 * Intercepta una respuesta de promesa diferida ("voy a revisarlo", "espera un momento")
 * creando PRIMERO la tarea persistente y solo después devolviendo el acuse inmediato sin pedir "ok".
 */
export async function interceptDeferredPromiseAndQueue(
  params: {
    userId: number;
    userMessage: string;
    draftReply: string;
    channel: BackgroundTaskChannel;
    authorizedRecipient?: string;
    hitIterationLimit?: boolean;
    context?: Record<string, any>;
  },
  deps?: BackgroundTaskDeps
): Promise<{
  intercepted: boolean;
  replyText: string;
  task?: BackgroundTaskRecord;
}> {
  if (!isDeferredPromiseText(params.draftReply, Boolean(params.hitIterationLimit))) {
    return { intercepted: false, replyText: params.draftReply };
  }

  // En widget visitante no creamos tareas privadas en segundo plano del dueño
  if (params.channel === "widget") {
    return {
      intercepted: true,
      replyText:
        "Para continuar con esa revisión avanzada o seguimiento personalizado, te responderemos directamente por nuestro equipo o puedes indicarme qué dato concreto quieres consultar ahora.",
    };
  }

  const enqueueRes = await enqueueBackgroundTask(
    {
      userId: params.userId,
      origin: "agent_promise",
      replyChannel: params.channel,
      authorizedRecipient: params.authorizedRecipient,
      taskType: "review",
      instruction: params.userMessage,
      context: {
        ...(params.context || {}),
        triggeredByPromise: true,
        hitIterationLimit: Boolean(params.hitIterationLimit),
      },
      priority: 3,
    },
    deps
  );

  if (!enqueueRes.ok || !enqueueRes.task) {
    return {
      intercepted: true,
      replyText:
        enqueueRes.error ||
        "No pude dejar esta revisión programada automáticamente en segundo plano ahora mismo. Por favor, reintenta con una instrucción más concreta.",
    };
  }

  const t = enqueueRes.task;
  if (t.status === "waiting_approval") {
    return {
      intercepted: true,
      task: t,
      replyText:
        `🛡️ He dejado esta petición registrada en espera de tu aprobación (\`${t.id}\`) porque implica: **${t.approvalReason || "acción externa o irreversible"}**.\n\n` +
        `No la ejecutaré sola. Confírmala cuando quieras pulsando aprobar en \`/tareas\` o escribiendo \`aprueba ${t.id}\`.`,
    };
  }

  const channelLabel = params.channel === "whatsapp" ? "por este WhatsApp" : "por aquí";
  return {
    intercepted: true,
    task: t,
    replyText: enqueueRes.deduplicated
      ? `⏳ Ya tenía esa misma revisión en cola (tarea \`${t.id}\`). En cuanto termine te traigo el resultado ${channelLabel}; no hace falta que respondas «ok».`
      : `⏳ Me quedo revisándolo en segundo plano (tarea \`${t.id}\`) y te traigo el resultado ${channelLabel} en cuanto termine.`,
  };
}

/**
 * Ejecuta un único envío seguro al canal autorizado, respetando aislamiento multi-tenant,
 * pausa de avisos y cooldown, y actualizando el estado real de entrega.
 */
export async function deliverTaskNotification(
  task: BackgroundTaskRecord,
  kind: "result" | "approval" | "failure",
  messageText: string,
  deps?: BackgroundTaskDeps
): Promise<{ delivered: boolean; deferred?: boolean; error?: string }> {
  const now = deps?.now ? deps.now() : new Date();
  const nowIso = now.toISOString();

  // Garantía dura ante cancelación concurrente: nunca generar audio ni enviar tras cancelarse la tarea
  const latestTask = dbService.getBackgroundTaskById(task.id, task.userId);
  if (latestTask && (latestTask.status === "cancelled" || latestTask.cancelRequested)) {
    return { delivered: false, error: "task_cancelled" };
  }

  const prefs = dbService.getBackgroundTaskPrefs(task.userId);

  // Idempotencia estricta de entrega: un mismo resultado o alerta terminal jamás se entrega dos veces
  const deliveryKey = `${kind}:${task.id}:${kind === "approval" ? task.attempts : "final"}`;
  const existingDelivery = dbService.getBackgroundTaskIdempotency(deliveryKey);
  if (existingDelivery) {
    return { delivered: true };
  }

  // Si el dueño pausó los avisos proactivos, mantenemos la tarea completada en cola hasta que reanude o consulte /tareas
  if (prefs.noticesPaused && kind === "result") {
    dbService.updateBackgroundTaskState(task.id, task.userId, {
      deliveryError: "notices_paused",
      updatedAt: nowIso,
    });
    return { delivered: false, deferred: true };
  }

  // Respetar horas de silencio para avisos rutinarios/proactivos.
  // Para el briefing matinal de las 06:30 solo aplica silencio si el dueño personalizó explícitamente sus horas de silencio
  // (ya que el silencio por defecto 22:00–08:00 no debe bloquear las 06:30). Pausa general siempre aplica.
  const quietApplies =
    task.taskType === "cron_morning" ||
    task.taskType === "cron_evening" ||
    task.taskType === "cron_admin_auth_summary" ||
    (task.taskType === "cron_briefing_0630" && Boolean(prefs.quietHoursCustom)) ||
    task.origin === "event";
  if (quietApplies && isInsideQuietHours(now, prefs)) {
    dbService.updateBackgroundTaskState(task.id, task.userId, {
      deliveryError: "quiet_hours",
      updatedAt: nowIso,
    });
    return { delivered: false, deferred: true };
  }

  // Cooldown entre avisos proactivos por cuenta
  const cooldownMs = deps?.noticeCooldownMs ?? 8_000;
  if (cooldownMs > 0 && prefs.lastNoticeAt && kind === "result") {
    const elapsed = now.getTime() - Date.parse(prefs.lastNoticeAt);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < cooldownMs) {
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        deliveryError: "cooldown_active",
        updatedAt: nowIso,
      });
      return { delivered: false, deferred: true };
    }
  }

  // Re-validar autorización y suspensión justo antes de cruzar red para cron_briefing_0630
  if (task.taskType === "cron_briefing_0630" && kind === "result") {
    const elig = await evaluateMorningBriefingEligibility(task.userId, deps);
    if (!elig.eligible) {
      if (elig.reason === "notices_paused") {
        dbService.updateBackgroundTaskState(task.id, task.userId, {
          deliveryError: "notices_paused",
          updatedAt: nowIso,
        });
        return { delivered: false, deferred: true };
      }
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        status: "cancelled",
        deliveryError: elig.reason || "ineligible_before_delivery",
        updatedAt: nowIso,
      });
      return { delivered: false, error: elig.reason || "Cuenta no elegible para briefing." };
    }
  }

  let sendChannel = task.replyChannel;
  let targetRecipient = task.authorizedRecipient;

  // Re-validar autorización en el instante previo al envío
  if (sendChannel === "widget") {
    // Un resultado privado de widget nunca se empuja proactivamente fuera de sesión: el frontend solo consulta si sigue vivo y coincide sesión
    if (task.origin !== "widget_session") {
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        deliveryError: "widget_blocked_for_owner_task",
        incrementDeliveryAttempts: true,
        updatedAt: nowIso,
      });
      return { delivered: false, error: "Widget bloqueado para tarea privada del dueño." };
    }
    // Para widget_session, marcar lista para que el cliente de esa sesión la lea
    dbService.recordBackgroundTaskIdempotency(deliveryKey, task.id, task.userId, kind, JSON.stringify({ channel: "widget" }), nowIso);
    if (kind === "result") {
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        status: "delivered",
        deliveredAt: nowIso,
        deliveryError: null,
        incrementDeliveryAttempts: true,
        updatedAt: nowIso,
      });
    }
    return { delivered: true };
  }

  if (sendChannel === "whatsapp") {
    const allowEnvPhones = isMetricsAdminUser(task.userId);
    const stillAuthorized = dbService.isAuthorizedWhatsAppOwner(
      task.userId,
      targetRecipient,
      undefined,
      [],
      { includeEnvPhones: allowEnvPhones }
    );
    if (!stillAuthorized) {
      // Degradación segura al Telegram del dueño autorizado (NUNCA a otro WhatsApp ni a un lead)
      sendChannel = "telegram";
      targetRecipient = String(task.userId);
    }
  }

  let sendRes: { ok: boolean; error?: string } = { ok: false, error: "Sin emisor configurado" };
  const inlineKeyboard =
    kind === "approval" && sendChannel === "telegram"
      ? [
          [
            { text: "✅ Aprobar y ejecutar", callback_data: `bg_app_${task.id}` },
            { text: "❌ Cancelar", callback_data: `bg_cancel_${task.id}` },
          ],
        ]
      : undefined;

  // Registro write-ahead inmediatamente antes de cruzar la red (Telegram / Unipile)
  // Permite detectar con precisión un corte ocurrido justo entre el envío y el commit de delivered.
  dbService.updateBackgroundTaskState(task.id, task.userId, {
    deliveryStartedAt: nowIso,
    incrementDeliveryAttempts: true,
    updatedAt: nowIso,
  });

  if (sendChannel === "whatsapp" && deps?.whatsappSender) {
    const accounts = dbService.getUserUnipileAccounts(task.userId).filter((a) => a.provider === "WHATSAPP");
    const accId = accounts.find((a) => a.status === "active")?.accountId || accounts[0]?.accountId;
    sendRes = await deps.whatsappSender(task.userId, targetRecipient, messageText, accId, {
      deliveryFormat: kind === "result" ? task.deliveryFormat : "text",
    });
    if (!sendRes.ok && (deps?.telegramSender || deps?.telegramVoiceSender)) {
      // Fallback seguro al Telegram del dueño
      if (kind === "result" && task.deliveryFormat === "audio" && deps?.telegramVoiceSender) {
        const fbVoice = await deps.telegramVoiceSender(task.userId, messageText, {
          caption: `📱 Nota de audio (respaldo Telegram, tarea ${task.id})`,
          shouldCancel: () => dbService.isBackgroundTaskCancelled(task.id, task.userId),
        });
        if (fbVoice.ok) {
          sendRes = fbVoice;
        } else if (fbVoice.error === "task_cancelled") {
          return { delivered: false, error: "task_cancelled" };
        } else if (deps?.telegramSender) {
          const safeAudioErr = sanitizeBackgroundError(fbVoice.error || "TTS no disponible");
          const fb = await deps.telegramSender(
            task.userId,
            `📱 _(Respaldo Telegram · audio fallido: ${safeAudioErr})_\n\n${messageText}`
          );
          if (fb.ok) sendRes = fb;
        }
      } else if (deps?.telegramSender) {
        const fb = await deps.telegramSender(
          task.userId,
          `📱 _(Aviso por respaldo Telegram al fallar entrega WhatsApp)_\n\n${messageText}`,
          {
            inlineKeyboard:
              kind === "approval"
                ? [
                    [
                      { text: "✅ Aprobar y ejecutar", callback_data: `bg_app_${task.id}` },
                      { text: "❌ Cancelar", callback_data: `bg_cancel_${task.id}` },
                    ],
                  ]
                : undefined,
          }
        );
        if (fb.ok) sendRes = fb;
      }
    }
  } else if (kind === "result" && task.deliveryFormat === "audio" && sendChannel === "telegram") {
    if (Number(targetRecipient) !== task.userId) {
      return { delivered: false, error: "Destinatario Telegram no coincide con el propietario." };
    }
    if (deps?.telegramVoiceSender) {
      const voiceRes = await deps.telegramVoiceSender(task.userId, messageText, {
        caption: `🎧 Nota de audio programada (${task.id})`,
        shouldCancel: () => dbService.isBackgroundTaskCancelled(task.id, task.userId),
      });
      if (voiceRes.ok) {
        sendRes = { ok: true };
      } else if (voiceRes.error === "task_cancelled") {
        return { delivered: false, error: "task_cancelled" };
      } else if (deps?.telegramSender) {
        const safeAudioErr = sanitizeBackgroundError(voiceRes.error || "No se pudo sintetizar la nota de audio");
        sendRes = await deps.telegramSender(
          task.userId,
          `⚠️ **No pude generar ni enviar la nota de audio (${safeAudioErr}). Te entrego el resultado por escrito:**\n\n${messageText}`
        );
      } else {
        sendRes = { ok: false, error: voiceRes.error || "TTS falló y no hay emisor de texto de respaldo" };
      }
    } else if (deps?.telegramSender) {
      sendRes = await deps.telegramSender(
        task.userId,
        `⚠️ **La entrega en audio no está disponible ahora mismo; te envío el resultado por escrito:**\n\n${messageText}`
      );
    }
  } else if (deps?.telegramSender) {
    if (Number(targetRecipient) !== task.userId) {
      return { delivered: false, error: "Destinatario Telegram no coincide con el propietario." };
    }
    sendRes = await deps.telegramSender(task.userId, messageText, { inlineKeyboard });
  }

  if (sendRes.ok) {
    console.log(
      `📬 [BG Task] delivered id=${task.id} actor=${formatSafeUserAlias(task.userId)} channel=${sendChannel} format=${task.deliveryFormat} kind=${kind}`
    );
    const commitIso = (deps?.now ? deps.now() : new Date()).toISOString();
    dbService.recordBackgroundTaskIdempotency(
      deliveryKey,
      task.id,
      task.userId,
      kind,
      JSON.stringify({ channel: sendChannel }),
      commitIso
    );
    dbService.upsertBackgroundTaskPrefs(task.userId, { lastNoticeAt: commitIso });
    if (kind === "result") {
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        status: "delivered",
        deliveredAt: commitIso,
        deliveryError: null,
        updatedAt: commitIso,
      });
    } else {
      dbService.updateBackgroundTaskState(task.id, task.userId, {
        deliveryError: null,
        updatedAt: commitIso,
      });
    }
    const updated = dbService.getBackgroundTaskById(task.id, task.userId);
    if (updated) firestoreService.saveBackgroundTask(updated).catch(() => {});
    return { delivered: true };
  }

  const cleanErr = sanitizeBackgroundError(sendRes.error || "Fallo de transporte");
  console.warn(
    `⚠️ [BG Task] delivery_failed id=${task.id} actor=${formatSafeUserAlias(task.userId)} channel=${sendChannel} format=${task.deliveryFormat} kind=${kind} err=${cleanErr}`
  );
  dbService.updateBackgroundTaskState(task.id, task.userId, {
    deliveryError: cleanErr,
    updatedAt: nowIso,
  });
  return { delivered: false, error: cleanErr };
}

async function runWithTimeout<T>(
  taskId: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  activeTaskAbortControllers.set(taskId, controller);
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Tiempo máximo de tarea agotado (${timeoutMs} ms)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    activeTaskAbortControllers.delete(taskId);
    if (timer) clearTimeout(timer);
  }
}

function buildDigestMessage(kind: "morning" | "evening", digest: CronDigestSummary, dateLabel: string): string | null {
  const blocks: string[] = [];
  if (digest.appointments.length > 0) {
    blocks.push(`📅 **Citas (${digest.appointments.length}):**\n${digest.appointments.slice(0, 8).map((x) => `• ${x}`).join("\n")}`);
  }
  if (digest.unrepliedLeads.length > 0) {
    blocks.push(`💬 **Leads sin responder (${digest.unrepliedLeads.length}):**\n${digest.unrepliedLeads.slice(0, 8).map((x) => `• ${x}`).join("\n")}`);
  }
  if (digest.pendingBudgets.length > 0) {
    blocks.push(`💶 **Presupuestos pendientes (${digest.pendingBudgets.length}):**\n${digest.pendingBudgets.slice(0, 8).map((x) => `• ${x}`).join("\n")}`);
  }
  if (digest.followUpsDue.length > 0) {
    blocks.push(`🔁 **Seguimientos que tocan (${digest.followUpsDue.length}):**\n${digest.followUpsDue.slice(0, 8).map((x) => `• ${x}`).join("\n")}`);
  }
  if (digest.openTasks.length > 0) {
    blocks.push(`📋 **Pendientes abiertos (${digest.openTasks.length}):**\n${digest.openTasks.slice(0, 8).map((x) => `• ${x}`).join("\n")}`);
  }
  if (digest.importantAlerts.length > 0) {
    blocks.push(`⚠️ **Avisos importantes (${digest.importantAlerts.length}):**\n${digest.importantAlerts.slice(0, 6).map((x) => `• ${x}`).join("\n")}`);
  }

  // Regla de silencio: si no hay nada relevante, no enviar mensaje.
  if (blocks.length === 0) return null;

  const header =
    kind === "morning"
      ? `☀️ **Resumen de mañana (${dateLabel})**`
      : `🌙 **Cierre de tarde/noche (${dateLabel})**`;
  return `${header}\n\n${blocks.join("\n\n")}\n\n_Si quieres ajustar horas o pausar avisos, dímelo en lenguaje natural o usa \`/tareas\`._`;
}

/**
 * Ejecutor por defecto conectado al agente/herramientas reales y al recopilador de crons B.
 */
async function defaultExecuteTask(
  task: BackgroundTaskRecord,
  signal: AbortSignal,
  deps?: BackgroundTaskDeps
): Promise<BackgroundTaskExecutionResult> {
  const now = deps?.now ? deps.now() : new Date();

  if (task.taskType === "cron_briefing_0630") {
    const elig = await evaluateMorningBriefingEligibility(task.userId, deps);
    if (!elig.eligible) {
      return { ok: true, silent: true, resultText: "SILENCE_NO_RELEVANT_ITEMS" };
    }
    const effectiveDeps: MorningBriefingDeps = {
      ...(deps?.briefingDeps || {}),
      now: deps?.briefingDeps?.now || deps?.now,
    };
    const built = await buildOwnerMorningBriefing(task.userId, effectiveDeps);
    return { ok: true, resultText: built.text };
  }

  if (task.taskType === "cron_admin_auth_summary") {
    const msg = deps?.adminSummaryCollector
      ? await deps.adminSummaryCollector()
      : await buildMinimizedAdminAuthSummary(
          deps?.briefingDeps?.calendarDeps
            ? (uid) => inspectMorningCalendarState(uid, "Europe/Madrid", now, deps.briefingDeps?.calendarDeps)
            : undefined
        );
    if (!msg) {
      return { ok: true, silent: true, resultText: "SILENCE_NO_RELEVANT_ITEMS" };
    }
    return { ok: true, resultText: msg };
  }

  if (task.taskType === "cron_morning" || task.taskType === "cron_evening") {
    const prefs = dbService.getBackgroundTaskPrefs(task.userId);
    const kind = task.taskType === "cron_morning" ? "morning" : "evening";
    const collector = deps?.cronDataCollector || defaultCronDataCollector;
    const digest = await collector(task.userId, kind, now, prefs.timezone);
    const dateLabel = new Intl.DateTimeFormat("es-ES", {
      timeZone: prefs.timezone || "Europe/Madrid",
      day: "2-digit",
      month: "2-digit",
    }).format(now);
    const msg = buildDigestMessage(kind, digest, dateLabel);
    if (!msg) {
      return { ok: true, silent: true, resultText: "SILENCE_NO_RELEVANT_ITEMS" };
    }
    return { ok: true, resultText: msg };
  }

  if (task.taskType === "event_alert") {
    // Avisos de evento ya redactados de forma segura desde payload del evento
    let payload: any = {};
    try {
      payload = task.contextJson ? JSON.parse(task.contextJson) : {};
    } catch {}
    if (payload.preformattedMessage) {
      return { ok: true, resultText: String(payload.preformattedMessage) };
    }
  }

  const { runAgent } = await import("../agent/agent.js");
  return await userContextStore.run(
    {
      userId: task.userId,
      channel: task.replyChannel === "whatsapp" ? "whatsapp" : "telegram",
      backgroundTaskId: task.id,
      backgroundMode: true,
      approvedBy: task.approvedBy || undefined,
      maxTokens: task.maxTokens,
      abortSignal: signal,
    },
    async () => {
      if (signal.aborted || dbService.isBackgroundTaskCancelled(task.id, task.userId)) {
        return { ok: false, retryable: false, error: TASK_CANCELLED_SENTINEL };
      }

      const bgPrompt =
        `[TAREA EN SEGUNDO PLANO #${task.id}]\n` +
        `Instrucción del usuario: ${task.instruction}\n` +
        (task.contextJson ? `Contexto mínimo: ${task.contextJson}\n` : "") +
        `Reglas obligatorias:\n` +
        `- Ejecuta directamente la comprobación/revisión/borrador usando tus herramientas disponibles ahora.\n` +
        `- No digas "espera un momento" ni pidas "ok" para empezar.\n` +
        (task.deliveryFormat === "audio"
          ? `- El resultado se entregará al dueño en **nota de audio**: redáctalo de forma clara, natural, hablada y sin tablas Markdown ni URLs largas innecesarias.\n`
          : "") +
        `- Si te falta aprobar un envío de correo, publicación, cambio de precios/reglas, borrado de datos o contacto externo, detente y explica exactamente qué requiere aprobación.`;

      const resultText = await runAgent(task.userId, bgPrompt, {
        channel: task.replyChannel === "whatsapp" ? "whatsapp" : "telegram",
        isBackgroundTask: true,
        backgroundTaskId: task.id,
        maxIterationsOverride: task.maxTurns,
        maxTokensOverride: task.maxTokens,
        approvedBy: task.approvedBy || undefined,
        abortSignal: signal,
      });

      if (resultText === TASK_CANCELLED_SENTINEL || signal.aborted || dbService.isBackgroundTaskCancelled(task.id, task.userId)) {
        return { ok: false, retryable: false, error: TASK_CANCELLED_SENTINEL };
      }

      const approvalMeta = parseApprovalSentinel(resultText);
      if (approvalMeta) {
        return {
          ok: false,
          requiresApproval: true,
          approvalReason: approvalMeta.reason,
        };
      }

      if (/error interno|no hay modelos llm disponibles|l[ií]mite de iteraciones/i.test(String(resultText || ""))) {
        return {
          ok: false,
          retryable: true,
          error: sanitizeBackgroundError(resultText),
        };
      }

      return {
        ok: true,
        resultText: String(resultText || "").trim() || "Revisión completada sin novedades adicionales.",
      };
    }
  );
}

/**
 * Ejecuta un ciclo del worker con bloqueo por lease, recuperación tras reinicio,
 * reintentos exponenciales, idempotencia de ejecución y entrega separada del completado.
 */
export async function runWorkerTick(deps?: BackgroundTaskDeps): Promise<{
  reclaimed: number;
  expiredApprovals: number;
  claimed: number;
  completed: number;
  delivered: number;
  waitingApproval: number;
  retried: number;
  failed: number;
}> {
  const now = deps?.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const workerId = deps?.workerId || `wrk_${process.pid}`;
  const leaseMs = deps?.leaseMs ?? 60_000;
  const backoffBaseMs = deps?.backoffBaseMs ?? 15_000;

  const stats = {
    reclaimed: 0,
    expiredApprovals: 0,
    claimed: 0,
    completed: 0,
    delivered: 0,
    waitingApproval: 0,
    retried: 0,
    failed: 0,
  };

  // 0. Caducidad automática de aprobaciones pendientes expiradas + purga periódica de retención
  const expiredWaits = dbService.expireWaitingApprovals(nowIso);
  stats.expiredApprovals = expiredWaits.length;
  for (const exp of expiredWaits) {
    firestoreService.saveBackgroundTask(exp).catch(() => {});
  }
  runBackgroundRetentionSweep(deps);

  // 1. Recuperación de tareas huérfanas tras reinicio o vencimiento de lease
  const expired = dbService.findExpiredRunningBackgroundTasks(nowIso);
  for (const stale of expired) {
    stats.reclaimed++;
    if (stale.attempts >= stale.maxAttempts) {
      const errMsg = stale.lastError || "La tarea superó el máximo de intentos tras una interrupción del proceso.";
      const transitioned = dbService.updateBackgroundTaskState(stale.id, stale.userId, {
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: sanitizeBackgroundError(errMsg),
        completedAt: nowIso,
        expectedCurrentStatuses: ["running"],
        updatedAt: nowIso,
      });
      if (transitioned) {
        stats.failed++;
        await notifyFinalFailure(stale, errMsg, deps);
      }
    } else {
      const delayMs = backoffBaseMs * Math.pow(2, Math.max(0, stale.attempts - 1));
      const nextIso = new Date(now.getTime() + delayMs).toISOString();
      dbService.updateBackgroundTaskState(stale.id, stale.userId, {
        status: "pending",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRunAt: nextIso,
        lastError: "Reanudada automáticamente tras vencimiento de bloqueo/reinicio.",
        expectedCurrentStatuses: ["running"],
        updatedAt: nowIso,
      });
      stats.retried++;
    }
  }

  // 2. Reintentar entrega de tareas 'completed' que aún no se han confirmado como 'delivered'
  // Si el proceso cayó tras iniciar el envío de red (deliveryAttempts > 0 && deliveryStartedAt && !deliveredAt):
  // - Avisos proactivos (cron/evento): NO reenviamos para evitar duplicados inciertos (sesgo no ruidoso).
  // - Encargos explícitos del dueño: reintentamos como máximo 1 vez con nota transparente de corte técnico.
  const undelivered = dbService.listUndeliveredCompletedBackgroundTasks(undefined, 15);
  for (const item of undelivered) {
    if (!item.resultText || item.resultText === "SILENCE_NO_RELEVANT_ITEMS") {
      dbService.updateBackgroundTaskState(item.id, item.userId, {
        status: "delivered",
        deliveredAt: nowIso,
        expectedCurrentStatuses: ["completed"],
        updatedAt: nowIso,
      });
      continue;
    }

    const hadPriorUnconfirmedSend = item.deliveryAttempts > 0 && Boolean(item.deliveryStartedAt) && !item.deliveredAt;
    if (hadPriorUnconfirmedSend) {
      const isProactiveCronOrEvent =
        item.taskType === "cron_morning" ||
        item.taskType === "cron_evening" ||
        item.taskType === "cron_briefing_0630" ||
        item.taskType === "cron_admin_auth_summary" ||
        item.origin === "event";
      if (isProactiveCronOrEvent) {
        dbService.updateBackgroundTaskState(item.id, item.userId, {
          deliveryError: "ambiguous_after_restart_skipped_resend",
          expectedCurrentStatuses: ["completed"],
          updatedAt: nowIso,
        });
        continue;
      }
      if (item.deliveryAttempts >= 2) {
        dbService.updateBackgroundTaskState(item.id, item.userId, {
          deliveryError: "ambiguous_after_restart_limit",
          expectedCurrentStatuses: ["completed"],
          updatedAt: nowIso,
        });
        continue;
      }
      const delivRecover = await deliverTaskNotification(
        item,
        "result",
        item.deliveryFormat === "audio"
          ? formatTaskResultForOwner(item)
          : `ℹ️ _(Reenvío de seguridad tras corte técnico durante la entrega)_\n\n${formatTaskResultForOwner(item)}`,
        deps
      );
      if (delivRecover.delivered) stats.delivered++;
      continue;
    }

    const deliv = await deliverTaskNotification(item, "result", formatTaskResultForOwner(item), deps);
    if (deliv.delivered) stats.delivered++;
  }

  // 3. Reclamación atómica con lease por transacción SQLite
  const claimed = dbService.claimDueBackgroundTasks({
    workerId,
    nowIso,
    leaseMs,
    limit: 5,
    maxGlobalRunning: deps?.maxGlobalConcurrent ?? 3,
    maxPerUserRunning: deps?.maxUserConcurrent ?? 2,
  });
  stats.claimed = claimed.length;

  const execFn = deps?.executor || ((t, sig) => defaultExecuteTask(t, sig, deps));

  // 4. Ejecución acotada por timeout e idempotencia
  for (const task of claimed) {
    console.log(
      `⚙️ [BG Task] executing id=${task.id} actor=${formatSafeUserAlias(task.userId)} attempt=${task.attempts}/${task.maxAttempts} type=${task.taskType} format=${task.deliveryFormat}`
    );
    try {
      const execIdemKey = `exec:${task.idempotencyKey}`;
      const priorOutcome = dbService.getBackgroundTaskIdempotency(execIdemKey);
      let execResult: BackgroundTaskExecutionResult;

      if (priorOutcome?.outcomeJson) {
        try {
          execResult = JSON.parse(priorOutcome.outcomeJson);
        } catch {
          execResult = await runWithTimeout(task.id, task.timeoutMs, (sig) => execFn(task, sig));
        }
      } else {
        execResult = await runWithTimeout(task.id, task.timeoutMs, (sig) => execFn(task, sig));
      }

      // Comprobar si la tarea fue cancelada mientras corría (cancelación cooperativa y en proceso)
      const freshNow = dbService.getBackgroundTaskById(task.id, task.userId);
      if (
        (freshNow && (freshNow.status === "cancelled" || freshNow.cancelRequested)) ||
        execResult.error === TASK_CANCELLED_SENTINEL
      ) {
        dbService.updateBackgroundTaskState(task.id, task.userId, {
          status: "cancelled",
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: new Date().toISOString(),
        });
        continue;
      }

      if (execResult.requiresApproval) {
        const reason = sanitizeBackgroundError(execResult.approvalReason || "Acción externa pendiente de confirmación.");
        const nowAppIso = (deps?.now ? deps.now() : new Date()).toISOString();
        const appExpIso = new Date((deps?.now ? deps.now().getTime() : Date.now()) + getApprovalTtlMs(deps)).toISOString();
        dbService.updateBackgroundTaskState(task.id, task.userId, {
          status: "waiting_approval",
          requiresApproval: true,
          approvalReason: reason,
          approvalExpiresAt: appExpIso,
          leaseOwner: null,
          leaseExpiresAt: null,
          expectedCurrentStatuses: ["running"],
          updatedAt: nowAppIso,
        });
        stats.waitingApproval++;
        const updatedTask = dbService.getBackgroundTaskById(task.id, task.userId);
        if (updatedTask) {
          firestoreService.saveBackgroundTask(updatedTask).catch(() => {});
          await deliverTaskNotification(
            updatedTask,
            "approval",
            `🛡️ **Aprobación necesaria para completar tarea \`${updatedTask.id}\`**\n\n` +
              `📋 Encargo: _${truncateText(updatedTask.instruction, 160)}_\n` +
              `🔒 Motivo: **${reason}**\n\n` +
              `Confírmala para ejecutarla o cancélala.`,
            deps
          );
        }
        continue;
      }

      if (execResult.ok) {
        const finishIso = (deps?.now ? deps.now() : new Date()).toISOString();
        const resultText = sanitizeControlChars(execResult.resultText || "Completada.", 3600);
        dbService.recordBackgroundTaskIdempotency(
          execIdemKey,
          task.id,
          task.userId,
          "execute",
          JSON.stringify({ ok: true, resultText, silent: Boolean(execResult.silent) }),
          finishIso
        );

        dbService.updateBackgroundTaskState(task.id, task.userId, {
          status: "completed",
          resultText,
          lastError: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          completedAt: finishIso,
          expectedCurrentStatuses: ["running"],
          updatedAt: finishIso,
        });
        stats.completed++;

        const completedTask = dbService.getBackgroundTaskById(task.id, task.userId);
        if (completedTask) {
          firestoreService.saveBackgroundTask(completedTask).catch(() => {});
          if (execResult.silent || resultText === "SILENCE_NO_RELEVANT_ITEMS") {
            dbService.updateBackgroundTaskState(completedTask.id, completedTask.userId, {
              status: "delivered",
              deliveredAt: finishIso,
              expectedCurrentStatuses: ["completed"],
              updatedAt: finishIso,
            });
          } else {
            const deliv = await deliverTaskNotification(
              completedTask,
              "result",
              formatTaskResultForOwner(completedTask),
              deps
            );
            if (deliv.delivered) stats.delivered++;
          }
        }
        continue;
      }

      // Fallo controlado devuelto por el ejecutor
      await handleTaskExecutionFailure(task, execResult.error || "Fallo ejecutando tarea", execResult.retryable !== false, deps, stats);
    } catch (err: any) {
      if (err instanceof BackgroundApprovalRequiredError) {
        const nowErrIso = (deps?.now ? deps.now() : new Date()).toISOString();
        dbService.updateBackgroundTaskState(task.id, task.userId, {
          status: "waiting_approval",
          requiresApproval: true,
          approvalReason: sanitizeBackgroundError(err.reason),
          leaseOwner: null,
          leaseExpiresAt: null,
          expectedCurrentStatuses: ["running"],
          updatedAt: nowErrIso,
        });
        stats.waitingApproval++;
        const updatedTask = dbService.getBackgroundTaskById(task.id, task.userId);
        if (updatedTask) {
          await deliverTaskNotification(
            updatedTask,
            "approval",
            `🛡️ **Aprobación requerida (\`${updatedTask.id}\`)**\n\n🔒 ${err.reason}\n\nPulsa aprobar o escribe \`aprueba ${updatedTask.id}\`.`,
            deps
          );
        }
      } else {
        await handleTaskExecutionFailure(task, err, true, deps, stats);
      }
    }
  }

  return stats;
}

async function handleTaskExecutionFailure(
  task: BackgroundTaskRecord,
  err: unknown,
  retryable: boolean,
  deps: BackgroundTaskDeps | undefined,
  stats: { retried: number; failed: number }
): Promise<void> {
  const now = deps?.now ? deps.now() : new Date();
  const nowIso = now.toISOString();
  const safeErr = sanitizeBackgroundError(err);
  const backoffBaseMs = deps?.backoffBaseMs ?? 15_000;

  if (retryable && task.attempts < task.maxAttempts) {
    const delayMs = backoffBaseMs * Math.pow(2, Math.max(0, task.attempts - 1));
    const nextRunAt = new Date(now.getTime() + delayMs).toISOString();
    dbService.updateBackgroundTaskState(task.id, task.userId, {
      status: "pending",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: safeErr,
      nextRunAt,
      expectedCurrentStatuses: ["running"],
      updatedAt: nowIso,
    });
    stats.retried++;
    return;
  }

  dbService.updateBackgroundTaskState(task.id, task.userId, {
    status: "failed",
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: safeErr,
    completedAt: nowIso,
    expectedCurrentStatuses: ["running"],
    updatedAt: nowIso,
  });
  stats.failed++;

  const failedTask = dbService.getBackgroundTaskById(task.id, task.userId);
  if (failedTask) {
    firestoreService.saveBackgroundTask(failedTask).catch(() => {});
    await notifyFinalFailure(failedTask, safeErr, deps);
  }
}

async function notifyFinalFailure(
  task: BackgroundTaskRecord,
  safeErr: string,
  deps?: BackgroundTaskDeps
): Promise<void> {
  const nextStep =
    /auth|token|sesi[oó]n|google|invalid_grant/i.test(safeErr)
      ? "Revisa tu conexión con `/auth` en Telegram y vuelve a pedirme la tarea."
      : "Puedes revisar el estado en `/tareas` o pedirme que la intente de nuevo cuando quieras.";
  const alertMsg =
    `❌ **No pude completar la tarea \`${task.id}\`**\n\n` +
    `📋 Encargo: _${truncateText(task.instruction, 150)}_\n` +
    `⚠️ Motivo: ${safeErr}\n` +
    `👉 Siguiente paso: ${nextStep}`;
  await deliverTaskNotification(task, "failure", alertMsg, deps);
}

function formatTaskResultForOwner(task: BackgroundTaskRecord): string {
  if (
    task.taskType === "cron_morning" ||
    task.taskType === "cron_evening" ||
    task.taskType === "cron_briefing_0630" ||
    task.taskType === "cron_admin_auth_summary" ||
    task.taskType === "event_alert" ||
    task.deliveryFormat === "audio"
  ) {
    return String(task.resultText || "");
  }
  return `✅ **Resultado de tu tarea (\`${task.id}\`):**\n\n${String(task.resultText || "Completada.")}`;
}

function truncateText(text: string, maxLen: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

// ─── FASE B: CRONS ÚTILES, SILENCIOSOS E IDEMPOTENTES ──────────────────────────

export function getLocalZonedClockParts(
  date: Date,
  timezone: string
): { ymd: string; hour: number; minute: number } {
  let tz = timezone || "Europe/Madrid";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(date);
  } catch {
    tz = "Europe/Madrid";
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hourNum = parseInt(map.hour || "0", 10);
  return {
    ymd: `${map.year || "2026"}-${map.month || "01"}-${map.day || "01"}`,
    hour: hourNum === 24 ? 0 : hourNum,
    minute: parseInt(map.minute || "0", 10) || 0,
  };
}

export function isInsideQuietHours(
  date: Date,
  prefs: { timezone: string; quietStartHour: number; quietEndHour: number }
): boolean {
  const { hour } = getLocalZonedClockParts(date, prefs.timezone);
  const start = Number(prefs.quietStartHour ?? 22);
  const end = Number(prefs.quietEndHour ?? 8);
  if (start === end) return false;
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

function getAllTargetCronUserIds(): number[] {
  const set = new Set<number>(dbService.getAllKnownProactiveUserIds());
  for (const id of config.telegram?.allowedUsers || []) {
    if (Number.isFinite(id) && id > 0) set.add(id);
  }
  for (const id of config.marketing?.adminIds || []) {
    if (Number.isFinite(id) && id > 0) set.add(id);
  }
  return Array.from(set);
}

/**
 * Recopilador ligero por defecto de citas del día, leads sin responder, presupuestos pendientes,
 * seguimientos y pendientes abiertos (sin llamadas LLM ni inventar fuentes).
 */
export async function defaultCronDataCollector(
  userId: number,
  kind: "morning" | "evening",
  now: Date,
  timezone: string
): Promise<CronDigestSummary> {
  const summary: CronDigestSummary = {
    appointments: [],
    unrepliedLeads: [],
    pendingBudgets: [],
    followUpsDue: [],
    importantAlerts: [],
    openTasks: [],
  };

  // 1. Tareas pendientes / en espera de aprobación / fallidas recientes en SQLite
  const activeTasks = dbService.listBackgroundTasksForUser(userId, {
    statuses: ["pending", "waiting_approval", "failed"],
    limit: 10,
  });
  for (const t of activeTasks) {
    if (
      t.taskType === "cron_morning" ||
      t.taskType === "cron_evening" ||
      t.taskType === "cron_briefing_0630" ||
      t.taskType === "cron_admin_auth_summary"
    ) {
      continue;
    }
    if (t.status === "waiting_approval") {
      summary.importantAlerts.push(`Tarea \`${t.id}\` esperando tu aprobación (${t.approvalReason || "acción externa"})`);
    } else if (t.status === "failed") {
      summary.importantAlerts.push(`Tarea fallida \`${t.id}\`: ${truncateText(t.lastError || t.instruction, 90)}`);
    } else {
      summary.openTasks.push(`\`${t.id}\`: ${truncateText(t.instruction, 90)}`);
    }
  }

  // 2. Leads pendientes del Setter sin respuesta
  try {
    const { leadSetter } = await import("./leadSetter.js");
    const pendingLeads = leadSetter.listPendingForUser ? leadSetter.listPendingForUser(userId) : [];
    for (const lead of pendingLeads) {
      summary.unrepliedLeads.push(`${lead.leadName} (${lead.channel || "canal"}): "${truncateText(lead.messageText || "", 60)}"`);
    }
  } catch {}

  // 3. Citas de Calendar (solo si el usuario tiene token vinculado; fallo de auth nunca rompe el cron)
  try {
    const tok = await dbService.getUserToken(userId);
    if (tok && tok.refresh_token) {
      const { calendarList } = await import("../tools/calendar.js");
      const targetDate =
        kind === "evening"
          ? new Date(now.getTime() + 86_400_000)
          : now;
      const targetYmd = getLocalZonedClockParts(targetDate, timezone).ymd;
      const calRaw = await calendarList(userId, 2, targetYmd);
      if (calRaw && !calRaw.includes("No tienes eventos") && !calRaw.startsWith("❌") && !calRaw.startsWith("⚠️")) {
        const eventLines = calRaw
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^-\s*\*|^•|\d{2}:\d{2}/.test(l))
          .slice(0, 6);
        summary.appointments.push(...eventLines);
      }
    }
  } catch {}

  // 4. Último presupuesto pendiente creado si existe en puntero de Drive
  try {
    const rawBudget = await dbService.getDriveFolder(userId, "sheet:LAST_BUDGET");
    if (rawBudget) {
      const [id, title] = String(rawBudget).split("|");
      if (id && title) {
        if (kind === "morning") {
          summary.pendingBudgets.push(`${title} ([ver hoja](https://docs.google.com/spreadsheets/d/${id}/edit))`);
        } else {
          summary.followUpsDue.push(`Revisar estado de "${title}"`);
        }
      }
    }
  } catch {}

  return summary;
}

/**
 * Revisa qué resúmenes programados tocan en la ventana actual y encola tareas idempotentes
 * en la misma cola de la Fase A (nunca ejecuta lógica pesada dentro del timer).
 */
function readLocalDriveBriefingOptIn(userId: number): boolean {
  try {
    const cfgPath = path.join(process.cwd(), "data", `user_${userId}`, "config.json");
    if (!fs.existsSync(cfgPath)) return false;
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.proactive?.briefingEnabled === true;
  } catch {
    return false;
  }
}

function getExplicitBriefingLegacyIds(): Set<number> {
  const out = new Set<number>();
  const raw = `${process.env.BRIEFING_LEGACY_USER_IDS || ""},${process.env.BRIEFING_ENABLED_USER_IDS || ""}`;
  for (const part of raw.split(/[,\s]+/)) {
    const n = parseInt(part.trim(), 10);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return out;
}

/**
 * Control estricto de destinatarios del briefing matinal 06:30:
 * - Opt-in por defecto: solo la cuenta fundadora hereda programación automática (salvo desactivación).
 * - Cualquier cuenta nueva o estado desconocido tras migración permanece desactivada hasta solicitud expresa.
 * - Rechaza demos, visitantes públicos, cuentas suspendidas/bloqueadas o sin destinatario Telegram autorizado.
 */
export async function evaluateMorningBriefingEligibility(
  userId: number,
  deps?: BackgroundTaskDeps
): Promise<{
  eligible: boolean;
  reason?: string;
  prefs: ReturnType<typeof dbService.getBackgroundTaskPrefs>;
}> {
  const prefs = dbService.getBackgroundTaskPrefs(userId);

  if (!Number.isInteger(userId) || userId <= 0) {
    return { eligible: false, reason: "invalid_or_demo_account", prefs };
  }
  if (prefs.noticesPaused) {
    return { eligible: false, reason: "notices_paused", prefs };
  }
  if (prefs.briefingSource === "user_disabled") {
    return { eligible: false, reason: "briefing_disabled_by_user", prefs };
  }

  const sub = await dbService.getSubscription(userId).catch(() => null);
  const subStatus = String(sub?.status || "").trim().toLowerCase();
  if (["suspended", "blocked", "disabled", "banned", "canceled", "cancelled", "past_due", "unpaid"].includes(subStatus)) {
    return { eligible: false, reason: "account_suspended_or_inactive", prefs };
  }

  const isFounder = isFounderBriefingDefaultAccount(userId);
  if (!isFounder) {
    const caps = await resolveUserCapabilities(userId).catch(() => null);
    if (!caps || caps.isBlocked || !hasExecutiveToolsAccess(caps)) {
      return { eligible: false, reason: "no_executive_plan_or_suspended", prefs };
    }
  }

  // Verificar destinatario Telegram autorizado real (nunca demos, IDs sintéticos ni WhatsApp sin destino autorizado)
  const target = resolveAuthorizedReplyTarget({
    userId,
    origin: "cron",
    replyChannel: "telegram",
    requestedRecipient: String(userId),
  });
  if (!target.allowed || target.channel !== "telegram" || target.authorizedRecipient !== String(userId)) {
    return { eligible: false, reason: "no_authorized_recipient", prefs };
  }
  if (deps?.isAuthorizedTelegramRecipient && !deps.isAuthorizedTelegramRecipient(userId)) {
    return { eligible: false, reason: "no_authorized_recipient", prefs };
  }

  if (isFounder) {
    return {
      eligible: prefs.briefingEnabled,
      reason: prefs.briefingEnabled ? undefined : "briefing_disabled_by_user",
      prefs,
    };
  }

  const legacyAllowlist = getExplicitBriefingLegacyIds();
  const hasExplicitDbOptIn = prefs.briefingEnabled && prefs.briefingSource === "user_enabled";
  const hasExplicitLegacyOptIn = legacyAllowlist.has(userId) || readLocalDriveBriefingOptIn(userId);
  if (!hasExplicitDbOptIn && !hasExplicitLegacyOptIn) {
    return { eligible: false, reason: "opt_in_required", prefs };
  }

  // Confirmar que cuenta opt-in no es un ID sintético sin vínculo en sistema o whitelist
  const hasKnownOwnerIdentity =
    isMetricsAdminUser(userId) ||
    (config.telegram?.allowedUsers || []).includes(userId) ||
    prefs.briefingSource === "user_enabled" ||
    Boolean(await dbService.getUserEmail(userId).catch(() => null)) ||
    Boolean((await dbService.getUserToken(userId).catch(() => null))?.refresh_token);
  if (!hasKnownOwnerIdentity) {
    return { eligible: false, reason: "no_authorized_recipient", prefs };
  }

  return { eligible: true, prefs };
}

export async function runCronSchedulerTick(deps?: BackgroundTaskDeps): Promise<{ scheduled: number; skipped: number }> {
  const now = deps?.now ? deps.now() : new Date();
  let userIds: number[];
  if (Array.isArray(deps?.targetUserIds)) {
    userIds = Array.from(new Set(deps.targetUserIds.filter((n) => Number.isFinite(n) && n > 0)));
  } else {
    const idSet = new Set<number>(getAllTargetCronUserIds());
    try {
      const dbUsers = await dbService.getAllUsers();
      for (const u of dbUsers) {
        const uid = Number(u?.userId);
        if (Number.isFinite(uid) && uid > 0) idSet.add(uid);
      }
    } catch {}
    userIds = Array.from(idSet);
  }

  let scheduled = 0;
  let skipped = 0;
  let adminSummaryEligibleToday = false;
  const adminId = getPrimaryAdminUserId();
  const adminPrefs = dbService.getBackgroundTaskPrefs(adminId);

  for (const userId of userIds) {
    const prefs = dbService.getBackgroundTaskPrefs(userId);
    if (prefs.noticesPaused) {
      skipped++;
      continue;
    }

    const { ymd, hour, minute } = getLocalZonedClockParts(now, prefs.timezone);
    const nowMinutes = hour * 60 + minute;

    // 1. Briefing diario principal (06:30 para fundador o hora solicitada expresamente por clientes opt-in),
    //    sujeto a verificación estricta de destinatario autorizado, suspensión y ventana [0, 45] min.
    const schedBriefingMin = prefs.briefingHour * 60 + prefs.briefingMinute;
    const briefingDelta = nowMinutes - schedBriefingMin;
    if (briefingDelta >= 0 && briefingDelta <= 45) {
      const elig = await evaluateMorningBriefingEligibility(userId, deps);
      if (elig.eligible) {
        if (userId === adminId) adminSummaryEligibleToday = true;
        // Idempotencia estricta por cuenta + fecha: garantiza como máximo UN briefing diario por cuenta
        // aunque se cambie la hora varias veces el mismo día o Railway reinicie.
        const briefingIdem = `cron:${userId}:briefing:${ymd}`;
        const resB = await enqueueBackgroundTask(
          {
            userId,
            origin: "cron",
            replyChannel: "telegram",
            authorizedRecipient: String(userId),
            taskType: "cron_briefing_0630",
            instruction: `Briefing matinal (${ymd} ${String(prefs.briefingHour).padStart(2, "0")}:${String(prefs.briefingMinute).padStart(2, "0")})`,
            priority: 3,
            idempotencyKey: briefingIdem,
            dedupeKey: null,
            bypassQuotaForCron: true,
          },
          deps
        );
        if (resB.ok && !resB.deduplicated) scheduled++;
        else skipped++;
      } else {
        skipped++;
      }
    }

    // 2. Resúmenes operativos Fase B opcionales (desactivados por defecto salvo activación del dueño)
    const specs: Array<{ kind: "morning" | "evening"; enabled: boolean; targetH: number; targetM: number }> = [
      { kind: "morning", enabled: prefs.morningEnabled, targetH: prefs.morningHour, targetM: prefs.morningMinute },
      { kind: "evening", enabled: prefs.eveningEnabled, targetH: prefs.eveningHour, targetM: prefs.eveningMinute },
    ];

    for (const spec of specs) {
      if (!spec.enabled) continue;
      const schedMinutes = spec.targetH * 60 + spec.targetM;
      const deltaMinutes = nowMinutes - schedMinutes;
      // Ventana segura [0, 90] minutos tras la hora configurada (evita adelantos y recupera reinicios recientes)
      if (deltaMinutes < 0 || deltaMinutes > 90) continue;

      const hhmm = `${String(spec.targetH).padStart(2, "0")}${String(spec.targetM).padStart(2, "0")}`;
      const idempotencyKey = `cron:${userId}:${spec.kind}:${ymd}:${hhmm}`;
      const res = await enqueueBackgroundTask(
        {
          userId,
          origin: "cron",
          replyChannel: "telegram",
          authorizedRecipient: String(userId),
          taskType: spec.kind === "morning" ? "cron_morning" : "cron_evening",
          instruction:
            spec.kind === "morning"
              ? `Resumen de mañana (${ymd} ${spec.targetH}:${String(spec.targetM).padStart(2, "0")})`
              : `Cierre de tarde/noche (${ymd} ${spec.targetH}:${String(spec.targetM).padStart(2, "0")})`,
          priority: 4,
          idempotencyKey,
          dedupeKey: null,
          bypassQuotaForCron: true,
        },
        deps
      );
      if (res.ok && !res.deduplicated) scheduled++;
      else skipped++;
    }
  }

  // 3. Resumen técnico administrativo separado del briefing personal (agregado sin PII, máx 1/día)
  if (adminSummaryEligibleToday && !adminPrefs.noticesPaused) {
    const adminYmd = getLocalZonedClockParts(now, adminPrefs.timezone).ymd;
    const adminRes = await enqueueBackgroundTask(
      {
        userId: adminId,
        origin: "cron",
        replyChannel: "telegram",
        authorizedRecipient: String(adminId),
        taskType: "cron_admin_auth_summary",
        instruction: `Resumen técnico agregado de vinculaciones Google (${adminYmd})`,
        priority: 6,
        idempotencyKey: `cron:${adminId}:admin_auth_summary:${adminYmd}`,
        dedupeKey: null,
        bypassQuotaForCron: true,
      },
      deps
    );
    if (adminRes.ok && !adminRes.deduplicated) scheduled++;
  }

  return { scheduled, skipped };
}

// ─── FASE C: DISPATCHER DE EVENTOS REALES DEL NEGOCIO ───────────────────────────

export function evaluateCustomerChannelSafety(params: {
  channel: "whatsapp" | "linkedin" | "email";
  lastInboundAtIso?: string;
  hasApprovedTemplate?: boolean;
  hasExplicitConsent?: boolean;
  now?: Date;
}): { canSendAuto: boolean; reason?: string } {
  const now = params.now || new Date();
  if (params.channel === "whatsapp") {
    if (params.hasApprovedTemplate && params.hasExplicitConsent) {
      return { canSendAuto: true };
    }
    if (!params.lastInboundAtIso) {
      return {
        canSendAuto: false,
        reason: "WhatsApp fuera de ventana activa de 24h sin plantilla aprobada; se deja aviso/borrador para el dueño.",
      };
    }
    const elapsedMs = now.getTime() - Date.parse(params.lastInboundAtIso);
    if (!Number.isFinite(elapsedMs) || elapsedMs > 24 * 3600_000) {
      return {
        canSendAuto: false,
        reason: "Han pasado más de 24h desde el último mensaje en WhatsApp; no se envía automático sin plantilla/aprobación.",
      };
    }
  }
  if (!params.hasExplicitConsent) {
    return {
      canSendAuto: false,
      reason: "Sin consentimiento explícito del contacto para seguimiento automático.",
    };
  }
  return { canSendAuto: true };
}

export async function dispatchProactiveBusinessEvent(
  event: {
    userId: number;
    eventType: ProactiveEventType;
    entityId: string;
    title: string;
    details: string;
    proposeExternalCustomerReply?: {
      channel: "whatsapp" | "linkedin" | "email";
      customerName: string;
      draftText: string;
      lastInboundAtIso?: string;
      hasApprovedTemplate?: boolean;
      hasExplicitConsent?: boolean;
    };
    replyChannel?: BackgroundTaskChannel;
    authorizedRecipient?: string;
  },
  deps?: BackgroundTaskDeps
): Promise<{ queued: boolean; deduplicated?: boolean; reason?: string; task?: BackgroundTaskRecord }> {
  const userId = Number(event.userId || 0);
  if (!userId) return { queued: false, reason: "Cuenta inválida" };

  const prefs = dbService.getBackgroundTaskPrefs(userId);
  if (prefs.noticesPaused && event.eventType !== "channel_error") {
    return { queued: false, reason: "Avisos proactivos pausados por el dueño" };
  }

  const prefKeyMap: Record<ProactiveEventType, string> = {
    lead_unreplied: "lead_unreplied",
    booking_created: "booking_event",
    booking_cancelled: "booking_event",
    budget_followup: "budget_followup",
    document_received: "document_received",
    task_overdue: "task_overdue",
    channel_error: "channel_error",
  };
  const enabledKey = prefKeyMap[event.eventType];
  if (enabledKey && prefs.enabledEvents[enabledKey] === false) {
    return { queued: false, reason: `Evento ${event.eventType} desactivado por el dueño` };
  }

  const now = deps?.now ? deps.now() : new Date();
  const ymd = getLocalZonedClockParts(now, prefs.timezone).ymd;
  const cleanEntity = sanitizeControlChars(event.entityId, 60).replace(/[^a-zA-Z0-9_-]/g, "_");
  const idempotencyKey = `evt:${userId}:${event.eventType}:${cleanEntity}:${ymd}`;

  let preformattedMessage = `🔔 **${sanitizeControlChars(event.title, 120)}**\n\n${sanitizeControlChars(event.details, 600)}`;
  let needsOwnerApprovalDraft = false;

  if (event.proposeExternalCustomerReply) {
    const ext = event.proposeExternalCustomerReply;
    const channelSafety = evaluateCustomerChannelSafety({
      channel: ext.channel,
      lastInboundAtIso: ext.lastInboundAtIso,
      hasApprovedTemplate: ext.hasApprovedTemplate,
      hasExplicitConsent: ext.hasExplicitConsent,
      now,
    });
    needsOwnerApprovalDraft = !channelSafety.canSendAuto;
    preformattedMessage +=
      `\n\n💬 **Borrador sugerido para ${sanitizeControlChars(ext.customerName, 80)} (${ext.channel.toUpperCase()}):**\n` +
      `_"${sanitizeControlChars(ext.draftText, 300)}"_\n` +
      (channelSafety.reason ? `🔒 _${channelSafety.reason}_` : "✅ Dentro de ventana/consentimiento; envíalo si quieres continuar.");
  }

  const res = await enqueueBackgroundTask(
    {
      userId,
      origin: "event",
      replyChannel: event.replyChannel || "telegram",
      authorizedRecipient: event.authorizedRecipient || String(userId),
      taskType: needsOwnerApprovalDraft ? "followup" : "event_alert",
      instruction: needsOwnerApprovalDraft
        ? `Contactar cliente externo por ${event.proposeExternalCustomerReply?.channel}: ${event.proposeExternalCustomerReply?.draftText}`
        : `${event.title}: ${event.details}`,
      context: {
        eventType: event.eventType,
        entityId: cleanEntity,
        preformattedMessage,
      },
      priority: event.eventType === "channel_error" || event.eventType === "task_overdue" ? 2 : 4,
      idempotencyKey,
      dedupeKey: null,
    },
    deps
  );

  return {
    queued: Boolean(res.ok),
    deduplicated: res.deduplicated,
    reason: res.error,
    task: res.task,
  };
}

// ─── CONTROL EN LENGUAJE NATURAL, PREFERENCIAS SIN PANEL Y ANTI-"OK" ──────────

export async function handleOwnerBackgroundControlMessage(
  params: {
    userId: number;
    text: string;
    channel: "telegram" | "whatsapp";
    chatId?: string;
    hasOpenPendingQuestion?: boolean;
  },
  deps?: BackgroundTaskDeps
): Promise<{
  handled: boolean;
  action?:
    | "ack_only"
    | "list_tasks"
    | "cancel_task"
    | "approve_task"
    | "reject_task"
    | "pause_notices"
    | "resume_notices"
    | "update_prefs"
    | "schedule_task";
  replyText?: string;
  inlineKeyboard?: Array<Array<{ text: string; callback_data: string }>>;
}> {
  const userId = Number(params.userId || 0);
  const raw = String(params.text || "").trim();
  if (!userId || !raw) return { handled: false };

  const norm = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

  // 1. Pausar / reanudar avisos proactivos
  if (/^(?:pausa|pausar|silencia|silenciar|desactiva|desactivar)\s+(?:los\s+)?avisos(?:\s+proactivos)?$/i.test(norm)) {
    const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
    dbService.upsertBackgroundTaskPrefs(userId, { noticesPaused: true, pausedAt: nowIso });
    await configManager.updateConfigFields(userId, { proactive: { noticesPaused: true } }, { skipDrive: true }).catch(() => {});
    return {
      handled: true,
      action: "pause_notices",
      replyText:
        "⏸️ **Avisos proactivos pausados.**\nSeguiré guardando tus tareas y resúmenes sin enviarte notificaciones hasta que me digas «reanuda avisos» o consultes `/tareas`.",
    };
  }

  if (/^(?:reanuda|reanudar|activa|activar|reactiva|reactivar)\s+(?:los\s+)?avisos(?:\s+proactivos)?$/i.test(norm)) {
    dbService.upsertBackgroundTaskPrefs(userId, { noticesPaused: false, pausedAt: null });
    await configManager.updateConfigFields(userId, { proactive: { noticesPaused: false } }, { skipDrive: true }).catch(() => {});
    // Entregar pendientes completadas acumuladas durante la pausa
    const pendingDelivery = dbService.listUndeliveredCompletedBackgroundTasks(userId, 5);
    for (const item of pendingDelivery) {
      if (item.resultText && item.resultText !== "SILENCE_NO_RELEVANT_ITEMS") {
        await deliverTaskNotification(item, "result", formatTaskResultForOwner(item), deps);
      }
    }
    return {
      handled: true,
      action: "resume_notices",
      replyText:
        pendingDelivery.length > 0
          ? `▶️ **Avisos proactivos reanudados.** He entregado ${pendingDelivery.length} resultado(s) que estaban esperando.`
          : "▶️ **Avisos proactivos reanudados.** Volveré a avisarte en cuanto haya novedades o termine alguna tarea.",
    };
  }

  // 2. Aprobar o rechazar tarea explícitamente
  const approveMatch = norm.match(/^(?:aprueba|aprobar|autoriza|autorizar|confirma|confirmar)\s+(?:la\s+)?(?:tarea\s+)?#?(tsk_[a-z0-9_]+)$/i) ||
    (/^aprueba(?:r)?(?:\s+la\s+tarea)?$/i.test(norm) ? [norm, ""] : null);
  if (approveMatch) {
    const waiting = dbService.listBackgroundTasksForUser(userId, { statuses: ["waiting_approval"], limit: 5 });
    const target = approveMatch[1] ? waiting.find((t) => t.id === approveMatch[1]) : waiting[0];
    if (!target) {
      return { handled: true, action: "approve_task", replyText: "ℹ️ No tienes ninguna tarea esperando aprobación con ese identificador." };
    }
    const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
    dbService.updateBackgroundTaskState(target.id, userId, {
      status: "pending",
      approvedAt: nowIso,
      approvedBy: userId,
      nextRunAt: nowIso,
      expectedCurrentStatuses: ["waiting_approval"],
      updatedAt: nowIso,
    });
    return {
      handled: true,
      action: "approve_task",
      replyText: `✅ Tarea \`${target.id}\` aprobada. Paso a ejecutarla ahora en segundo plano y te aviso al terminar.`,
    };
  }

  // 3. Cancelar / parar / rechazar tarea explícitamente (incluye tareas en estado 'running')
  const cancelMatch = norm.match(/^(?:para|parar|cancela|cancelar|rechaza|rechazar|descarta|descartar|deten|detener|anula|anular)\s+(?:la\s+)?(?:tarea\s+)?#?(tsk_[a-z0-9_]+)$/i);
  const explicitCancelLatest = /^(?:para(?:\s+eso|\s+la\s+tarea)?|cancela(?:\s+eso|\s+la\s+tarea)?|cancelalo|cancelala|rechaza(?:\s+eso|\s+la\s+tarea)?|deten\s+la\s+tarea)$/i.test(norm);
  if (cancelMatch || explicitCancelLatest) {
    const active = dbService.listBackgroundTasksForUser(userId, {
      statuses: ["pending", "running", "waiting_approval"],
      limit: 5,
    });
    const target = cancelMatch?.[1] ? active.find((t) => t.id === cancelMatch[1]) : active[0];
    if (!target) {
      return { handled: true, action: "cancel_task", replyText: "ℹ️ No tienes tareas activas o pendientes que cancelar." };
    }
    const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
    const cancelRes = dbService.requestCancelBackgroundTask(target.id, userId, nowIso);
    abortActiveTaskInProcess(target.id);
    if (!cancelRes.cancelled) {
      return { handled: true, action: "cancel_task", replyText: `ℹ️ La tarea \`${target.id}\` ya estaba finalizada (${target.status}).` };
    }
    const runningNote = target.status === "running" ? " (ejecución en curso abortada)" : "";
    return {
      handled: true,
      action: target.status === "waiting_approval" && /rechaz|descart/.test(norm) ? "reject_task" : "cancel_task",
      replyText: `🚫 Tarea \`${target.id}\` cancelada${runningNote} ("_${truncateText(target.instruction, 80)}_").`,
    };
  }

  // 3b. Borrado manual de historial terminado por el dueño
  if (/^(?:borra|limpia|elimina)\s+(?:el\s+|mi\s+)?historial\s+(?:de\s+)?tareas$/i.test(norm)) {
    const deleted = dbService.purgeTerminalBackgroundTasksForUser(userId);
    return {
      handled: true,
      action: "cancel_task",
      replyText: `🧹 Historial de tareas terminadas eliminado (${deleted} registro(s) purgado(s)).`,
    };
  }

  // 4. Ver tareas pendientes / historial breve
  if (/^(?:ver\s+(?:mis\s+)?tareas|tareas\s+pendientes|que\s+tareas\s+(?:pendientes\s+)?tengo|estado\s+de\s+tareas)$/i.test(norm)) {
    const view = formatOwnerTasksSummary(userId);
    return {
      handled: true,
      action: "list_tasks",
      replyText: view.text,
      inlineKeyboard: view.inlineKeyboard,
    };
  }

  // 5. Enseñar preferencias proactivas hablando (horas resumen, silencio, zona horaria, desactivar resumen)
  const currentPrefsForEdit = dbService.getBackgroundTaskPrefs(userId);
  const prefChange = parseConversationalProactivePrefs(raw, currentPrefsForEdit);
  if (prefChange) {
    const updated = dbService.upsertBackgroundTaskPrefs(userId, prefChange.patch);
    const hasToken = Boolean((await dbService.getUserToken(userId).catch(() => null))?.refresh_token);
    await configManager
      .updateConfigFields(
        userId,
        {
          proactive: {
            noticesPaused: updated.noticesPaused,
            timezone: updated.timezone,
            briefingEnabled: updated.briefingEnabled,
            briefingHour: updated.briefingHour,
            briefingMinute: updated.briefingMinute,
            morningEnabled: updated.morningEnabled,
            morningHour: updated.morningHour,
            morningMinute: updated.morningMinute,
            eveningEnabled: updated.eveningEnabled,
            eveningHour: updated.eveningHour,
            eveningMinute: updated.eveningMinute,
            quietStartHour: updated.quietStartHour,
            quietEndHour: updated.quietEndHour,
            quietHoursCustom: updated.quietHoursCustom,
            enabledEvents: updated.enabledEvents,
          },
        },
        { skipDrive: !hasToken }
      )
      .catch(() => {});
    return {
      handled: true,
      action: "update_prefs",
      replyText: `⚙️ ${prefChange.confirmation}`,
    };
  }

  // 5b. Encargos programados o diferidos (/tarea singular o lenguaje natural con fecha/hora o demora)
  const scheduledAttempt = await handleScheduledOwnerTaskRequest(params, currentPrefsForEdit, deps);
  if (scheduledAttempt.handled) {
    return scheduledAttempt;
  }

  // 6. Regla crítica: "ok" / "vale" / "recibido" / "gracias" solo confirma lectura cuando hay tarea reciente o en curso
  const isBareAck = /^(?:ok|okay|vale|recibido|entendido|de\s+acuerdo|perfecto|genial|gracias|estupendo|visto)(?:[,\s.!]+(?:gracias|vale|ok|perfecto))*$/i.test(
    norm
  );
  if (isBareAck && !params.hasOpenPendingQuestion) {
    const recentTasks = dbService.listBackgroundTasksForUser(userId, { limit: 3 });
    const waitingApp = recentTasks.find((t) => t.status === "waiting_approval");
    const active = recentTasks.find((t) => t.status === "pending" || t.status === "running");
    const recentlyDone = recentTasks.find((t) => {
      if (t.status !== "completed" && t.status !== "delivered") return false;
      const ageMs = (deps?.now ? deps.now().getTime() : Date.now()) - Date.parse(t.updatedAt || t.createdAt);
      return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 6 * 3600_000;
    });

    if (waitingApp) {
      return {
        handled: true,
        action: "ack_only",
        replyText:
          `👍 Recibido. La tarea \`${waitingApp.id}\` sigue esperando tu aprobación explícita (${waitingApp.approvalReason || "acción externa"}).\n` +
          `Di \`aprueba ${waitingApp.id}\` para ejecutarla o \`cancela ${waitingApp.id}\` para descartarla.`,
      };
    }
    if (active) {
      return {
        handled: true,
        action: "ack_only",
        replyText: `👍 Anotado. Tu tarea \`${active.id}\` sigue en marcha en segundo plano y te aviso al terminar.`,
      };
    }
    if (recentlyDone) {
      return {
        handled: true,
        action: "ack_only",
        replyText: `👍 ¡Perfecto! Cualquier otra cosa me dices.`,
      };
    }
  }

  return { handled: false };
}

const SPANISH_HOUR_WORDS: Record<string, number> = {
  cero: 0,
  una: 1,
  un: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
};

const SPANISH_NUMBER_WORDS: Record<string, number> = {
  cero: 0,
  un: 1,
  uno: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  diecinueve: 19,
  veinte: 20,
  veintiun: 21,
  veintiuno: 21,
  veintiuna: 21,
  veintidos: 22,
  veintitres: 23,
  veinticuatro: 24,
  veinticinco: 25,
  veintiseis: 26,
  veintisiete: 27,
  veintiocho: 28,
  veintinueve: 29,
  treinta: 30,
  cuarenta: 40,
  cincuenta: 50,
  sesenta: 60,
};

export function parseSpanishNumberToken(token: string): number | null {
  const norm = String(token || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  if (!norm) return null;
  if (/^\d{1,3}$/.test(norm)) {
    const n = parseInt(norm, 10);
    return Number.isFinite(n) ? n : null;
  }
  if (norm in SPANISH_NUMBER_WORDS) {
    return SPANISH_NUMBER_WORDS[norm];
  }
  const compound = norm.match(/^(treinta|cuarenta|cincuenta)\s+y\s+(un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)$/);
  if (compound) {
    const tens = SPANISH_NUMBER_WORDS[compound[1]];
    const units = SPANISH_NUMBER_WORDS[compound[2]];
    if (tens !== undefined && units !== undefined) return tens + units;
  }
  return null;
}

function addDaysToYmdLocal(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0, 0));
  return utc.toISOString().slice(0, 10);
}

function getWeekdayMonZeroFromYmd(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0)).getUTCDay(); // 0=Dom..6=Sab
  return (utcDay + 6) % 7; // 0=Lunes..6=Domingo
}

export function resolveZonedDateTimeUtc(ymd: string, hour: number, minute: number, timeZone: string): Date {
  let tz = timeZone || "Europe/Madrid";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
  } catch {
    tz = "Europe/Madrid";
  }
  const [y, m, d] = ymd.split("-").map(Number);
  const targetWallMs = Date.UTC(y, m - 1, d, hour, minute, 0, 0);
  let guessMs = targetWallMs;
  for (let i = 0; i < 4; i++) {
    const p = getLocalZonedClockParts(new Date(guessMs), tz);
    const [gy, gm, gd] = p.ymd.split("-").map(Number);
    const guessWallMs = Date.UTC(gy, gm - 1, gd, p.hour, p.minute, 0, 0);
    const diff = targetWallMs - guessWallMs;
    if (diff === 0) break;
    guessMs += diff;
  }
  return new Date(guessMs);
}

function detectExplicitTimezoneInText(rawText: string): string | null {
  const ianaMatch = rawText.match(/\b((?:Europe|America|Atlantic|Pacific|Asia|Africa)\/[A-Za-z_]+)\b/);
  if (ianaMatch?.[1]) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: ianaMatch[1] }).format(new Date());
      return ianaMatch[1];
    } catch {}
  }
  const norm = rawText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (/\b(?:hora\s+(?:de\s+)?canarias|horario\s+canario)\b/.test(norm)) return "Atlantic/Canary";
  if (/\b(?:hora\s+(?:de\s+)?(?:mexico|cdmx))\b/.test(norm)) return "America/Mexico_City";
  if (/\b(?:hora\s+(?:de\s+)?(?:colombia|bogota))\b/.test(norm)) return "America/Bogota";
  if (/\b(?:hora\s+(?:de\s+)?(?:argentina|buenos\s+aires))\b/.test(norm)) return "America/Argentina/Buenos_Aires";
  if (/\b(?:hora\s+(?:de\s+)?(?:madrid|espana))\b/.test(norm)) return "Europe/Madrid";
  if (/\b(?:en\s+)?hora\s+utc\b|\butc\b/.test(norm)) return "UTC";
  return null;
}

function normalizeAmPmHour(hour: number, period?: string): number | null {
  if (hour < 0 || hour > 23) return null;
  const p = String(period || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  if (!p) return hour;
  if (p === "tarde" || p === "noche") {
    if (hour >= 1 && hour <= 11) {
      if (p === "tarde" && hour >= 1 && hour <= 8) return hour + 12;
      if (p === "noche" && hour >= 6 && hour <= 11) return hour + 12;
    }
    if (p === "noche" && hour === 12) return 0;
  } else if ((p === "manana" || p === "madrugada") && hour === 12) {
    return 0;
  }
  return hour;
}

export interface ParsedScheduledTask {
  matched: boolean;
  hasTareaCommand: boolean;
  errorKind?: "past_time" | "empty_instruction" | "too_far" | "invalid_time";
  errorMessage?: string;
  runAtIso?: string;
  timezone: string;
  deliveryFormat: "text" | "audio";
  instruction?: string;
}

export function parseScheduledOwnerTaskRequest(
  rawText: string,
  defaultTimezone: string = "Europe/Madrid",
  now: Date = new Date()
): ParsedScheduledTask {
  const trimmed = String(rawText || "").trim();
  const tz = detectExplicitTimezoneInText(trimmed) || defaultTimezone || "Europe/Madrid";
  const tareaMatch = trimmed.match(/^\/tarea(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  const hasTareaCommand = Boolean(tareaMatch);
  const body = hasTareaCommand ? String(tareaMatch?.[1] || "").trim() : trimmed;

  const isAudioFormat =
    /\b(?:nota\s+de\s+audio|nota\s+de\s+voz|en\s+audio|por\s+audio|en\s+voz(?:\s+alta)?|por\s+voz|locuci[oó]n|(?:respuesta|resumen|informe|mensaje|eso|d[ií]melo|hazlo|env[ií]alo|m[aá]ndalo)\s+hablad[oa]|(?:m[aá]ndame|env[ií]a(?:me)?|dame|dime)\s+(?:un[a]?\s+)?(?:\S+\s+){0,2}(?:audio|hablad[oa]))\b/i.test(
      body
    );
  const deliveryFormat: "text" | "audio" = isAudioFormat ? "audio" : "text";

  if (hasTareaCommand && !body) {
    return {
      matched: true,
      hasTareaCommand,
      errorKind: "empty_instruction",
      errorMessage:
        "Uso: `/tarea <cuándo y qué hacer>`.\nEjemplo: `/tarea en dos minutos envíame una nota de audio con el resumen de hoy` o `/tarea mañana a las 9 revisa los leads pendientes`.",
      timezone: tz,
      deliveryFormat,
    };
  }

  // No robar órdenes explícitas de crear eventos en Google Calendar ni preguntas generales sin encargo
  const looksLikeCalendarBooking =
    !hasTareaCommand &&
    /\b(?:google\s+calendar|calendario|calendar|crea(?:r)?\s+(?:una?\s+)?(?:cita|reuni[oó]n|evento)|agend(?:a(?:r|me|rnos|lo|la)?|o)\s+(?:una?\s+|un\s+|el\s+)?(?:cita|reuni[oó]n|evento|hueco|call|llamada)|reuni[oó]n\s+con|cita\s+con)\b/i.test(
      body
    );
  if (looksLikeCalendarBooking) {
    return { matched: false, hasTareaCommand, timezone: tz, deliveryFormat };
  }

  const stripMatchedSpan = (start: number, end: number): string => {
    const joined = `${body.slice(0, start)} ${body.slice(end)}`
      .replace(/\b(?:para\s+cuando|para)\s*$/i, "")
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/\s+/g, " ")
      .replace(/^[,.;:\-\s]+|[,.;:\-\s]+$/g, "")
      .trim();
    // Si solo quedaron palabras vacías de enlace, considerar instrucción vacía
    const meaningful = joined
      .replace(/\b(?:y|que|por\s+favor|porfa|silvania)\b/gi, "")
      .trim();
    return meaningful.length >= 3 ? joined : "";
  };

  // 1. Detectar tiempo pasado explícito ("ayer a las ...", "hace 5 minutos", "el lunes pasado")
  const explicitPast = body.match(
    /\b(?:ayer|anteayer|el\s+(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\s+pasado|hace\s+(?:\d+|[a-záéíóúüñ]+)\s+(?:minutos?|horas?|d[ií]as?|segundos?))\b/i
  );
  const hasPastScheduleCue =
    hasTareaCommand ||
    (/\b(?:env[ií]a\w*|m[aá]nda\w*|av[ií]sa\w*|recu[eé]rda\w*|programa\w*|prep[aá]ra\w*|rev[ií]sa\w*)\b/i.test(body) &&
      (/\ba\s+las?\b/i.test(body) || /^hace\s+/i.test(explicitPast?.[0] || "")));
  if (explicitPast && hasPastScheduleCue) {
    return {
      matched: true,
      hasTareaCommand,
      errorKind: "past_time",
      errorMessage:
        "⏰ No puedo programar una tarea en una fecha u hora que ya pasó. Indícame cuándo quieres recibirla en el futuro (por ejemplo «en 10 minutos» o «mañana a las 9»).",
      timezone: tz,
      deliveryFormat,
    };
  }

  // 2. Relativo: "en dos minutos", "dentro de 10 minutos", "en media hora", "dentro de una hora", "en 2 días"
  const relRegex =
    /(?:^|[\s,;:])((?:dentro\s+de|en)\s+(?:media\s+hora|un\s+cuarto\s+de\s+hora|una\s+hora|un\s+minuto|un\s+segundo|(?:\d{1,3}|[a-záéíóúüñ]+(?:\s+y\s+[a-záéíóúüñ]+)?)\s+(?:minutos?|mins?|min|horas?|hrs?|h|d[ií]as?|segundos?|segs?)))(?=$|[\s,.;:!?])/i;
  const relMatch = body.match(relRegex);
  if (relMatch && typeof relMatch.index === "number") {
    const fullMatchStr = relMatch[1];
    const matchStart = body.indexOf(fullMatchStr, relMatch.index);
    const matchEnd = matchStart + fullMatchStr.length;
    const hasActionCue =
      hasTareaCommand ||
      matchStart <= 2 ||
      /\b(?:env[ií]a\w*|manda\w*|av[ií]sa\w*|recu[eé]rda\w*|recordar\w*|revisa\w*|comprueba\w*|prepara\w*|resum\w*|dime|pasa\w*|trae\w*|graba\w*|lee\w*|haz\w*|genera\w*|programa\w*|crea\w*|busca\w*|consulta\w*|verifica\w*|explica\w*|nota\s+de\s+(?:audio|voz)|respuesta\s+hablada|en\s+audio|por\s+voz)\b/i.test(
        body
      );

    if (hasActionCue) {
      const inner = fullMatchStr
        .replace(/^(?:dentro\s+de|en)\s+/i, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();

      let deltaMs: number | null = null;
      if (inner === "media hora") deltaMs = 30 * 60_000;
      else if (inner === "un cuarto de hora") deltaMs = 15 * 60_000;
      else if (inner === "una hora") deltaMs = 60 * 60_000;
      else if (inner === "un minuto") deltaMs = 60_000;
      else if (inner === "un segundo") deltaMs = 1000;
      else {
        const unitMatch = inner.match(
          /^(.+?)\s+(minutos?|mins?|min|horas?|hrs?|h|dias?|segundos?|segs?)$/i
        );
        if (unitMatch) {
          const qty = parseSpanishNumberToken(unitMatch[1]);
          if (qty !== null) {
            const unit = unitMatch[2].toLowerCase();
            if (qty <= 0) {
              return {
                matched: true,
                hasTareaCommand,
                errorKind: "past_time",
                errorMessage:
                  "⏰ El tiempo indicado debe ser mayor que cero. Prueba por ejemplo «en 2 minutos» o «mañana a las 9».",
                timezone: tz,
                deliveryFormat,
              };
            }
            if (unit.startsWith("seg")) deltaMs = qty * 1000;
            else if (unit.startsWith("min")) deltaMs = qty * 60_000;
            else if (unit.startsWith("h")) deltaMs = qty * 3600_000;
            else if (unit.startsWith("dia")) deltaMs = qty * 86_400_000;
          }
        }
      }

      if (deltaMs !== null) {
        if (deltaMs > 30 * 86_400_000) {
          return {
            matched: true,
            hasTareaCommand,
            errorKind: "too_far",
            errorMessage: "⏰ El máximo para tareas programadas es de 30 días hacia delante.",
            timezone: tz,
            deliveryFormat,
          };
        }
        const cleanedInstruction = stripMatchedSpan(matchStart, matchEnd);
        if (!cleanedInstruction) {
          return {
            matched: true,
            hasTareaCommand,
            errorKind: "empty_instruction",
            errorMessage:
              "📝 Me indicaste el momento, pero falta qué quieres que haga. Ejemplo: `en 2 minutos envíame un resumen de mis pendientes`.",
            timezone: tz,
            deliveryFormat,
          };
        }
        const runAt = new Date(now.getTime() + deltaMs);
        return {
          matched: true,
          hasTareaCommand,
          runAtIso: runAt.toISOString(),
          timezone: tz,
          deliveryFormat,
          instruction: cleanedInstruction,
        };
      }
    }
  }

  // 3. Absoluto en zona horaria: "hoy a las 17:00", "mañana a las 9", "pasado mañana a las 10:30", "el lunes a las 8"
  const weekdayMap: Record<string, number> = {
    lunes: 0,
    martes: 1,
    miercoles: 2,
    jueves: 3,
    viernes: 4,
    sabado: 5,
    domingo: 6,
  };
  const dayPat =
    "(hoy|ma[ñn]ana|pasado\\s+ma[ñn]ana|(?:(?:el|este|pr[oó]ximo|proxima)\\s+)?(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo))";
  const timePat =
    "a\\s+las?\\s+(\\d{1,2}|[a-záéíóúüñ]+)(?::(\\d{2})|\\s+y\\s+(media|cuarto|\\d{1,2}|[a-záéíóúüñ]+))?(?:\\s*(?:h|hrs|horas))?(?:\\s+de\\s+la\\s+(ma[ñn]ana|tarde|noche|madrugada))?";
  const absRegex = new RegExp(`(?:^|[\\s,;:])(${dayPat}(?:\\s+(?:sobre|hacia))?\\s+${timePat})(?=$|[\\s,.;:!?])`, "i");
  const absMatch = body.match(absRegex);

  const bareTimeWithVerb = !absMatch
    ? body.match(
        new RegExp(
          `\\b(?:recu[eé]rda\\w*|av[ií]sa\\w*|env[ií]a\\w*|manda\\w*|programa\\w*)\\b[^.!?\\n]{0,35}?(${timePat})(?=$|[\\s,.;:!?])`,
          "i"
        )
      )
    : null;

  const chosenAbs = absMatch || bareTimeWithVerb;
  if (chosenAbs && typeof chosenAbs.index === "number") {
    const fullStr = chosenAbs[1];
    const matchStart = body.indexOf(fullStr, chosenAbs.index);
    const matchEnd = matchStart + fullStr.length;

    const hasAbsCue =
      hasTareaCommand ||
      matchStart <= 2 ||
      /\b(?:env[ií]a\w*|manda\w*|av[ií]sa\w*|recu[eé]rda\w*|recordar\w*|revisa\w*|comprueba\w*|prepara\w*|resum\w*|dime|pasa\w*|trae\w*|graba\w*|lee\w*|haz\w*|genera\w*|programa\w*|buscar?|consulta\w*|verifica\w*|explica\w*|nota\s+de\s+(?:audio|voz)|respuesta\s+hablada|en\s+audio|por\s+voz)\b/i.test(
        body
      );

    if (hasAbsCue) {
      const todayYmd = getLocalZonedClockParts(now, tz).ymd;
      let targetYmd = todayYmd;
      let isExplicitTodayOrDefaultToday = true;
      let rawHourTok: string | undefined;
      let rawMinTok: string | undefined;
      let rawPhraseMin: string | undefined;
      let rawPeriod: string | undefined;

      if (absMatch) {
        const dayStr = absMatch[2]
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .trim();
        rawHourTok = absMatch[3];
        rawMinTok = absMatch[4];
        rawPhraseMin = absMatch[5];
        rawPeriod = absMatch[6];

        if (/^pasado\s+manana$/.test(dayStr)) {
          targetYmd = addDaysToYmdLocal(todayYmd, 2);
          isExplicitTodayOrDefaultToday = false;
        } else if (dayStr === "manana") {
          targetYmd = addDaysToYmdLocal(todayYmd, 1);
          isExplicitTodayOrDefaultToday = false;
        } else if (dayStr === "hoy") {
          targetYmd = todayYmd;
          isExplicitTodayOrDefaultToday = true;
        } else {
          const wdWord = dayStr.replace(/^(?:el|este|proximo|proxima)\s+/, "").trim();
          const targetDow = weekdayMap[wdWord];
          if (targetDow !== undefined) {
            isExplicitTodayOrDefaultToday = false;
            const currentDow = getWeekdayMonZeroFromYmd(todayYmd);
            let offsetDays = (targetDow - currentDow + 7) % 7;
            targetYmd = addDaysToYmdLocal(todayYmd, offsetDays);
          }
        }
      } else if (bareTimeWithVerb) {
        rawHourTok = bareTimeWithVerb[2];
        rawMinTok = bareTimeWithVerb[3];
        rawPhraseMin = bareTimeWithVerb[4];
        rawPeriod = bareTimeWithVerb[5];
      }

      const parsedHourRaw = parseSpanishNumberToken(rawHourTok || "");
      const parsedHour = parsedHourRaw !== null ? normalizeAmPmHour(parsedHourRaw, rawPeriod) : null;
      let parsedMinute = 0;
      if (rawMinTok !== undefined && /^\d{1,2}$/.test(rawMinTok)) {
        parsedMinute = parseInt(rawMinTok, 10);
      } else if (rawPhraseMin) {
        const pmNorm = rawPhraseMin.toLowerCase();
        if (pmNorm === "media") parsedMinute = 30;
        else if (pmNorm === "cuarto") parsedMinute = 15;
        else {
          const mNum = parseSpanishNumberToken(pmNorm);
          if (mNum !== null) parsedMinute = mNum;
        }
      }

      if (parsedHour === null || parsedHour < 0 || parsedHour > 23 || parsedMinute < 0 || parsedMinute > 59) {
        return {
          matched: true,
          hasTareaCommand,
          errorKind: "invalid_time",
          errorMessage: "⏰ No entendí esa hora. Escríbela por ejemplo así: `hoy a las 17:00` o `mañana a las 9`.",
          timezone: tz,
          deliveryFormat,
        };
      }

      let runAtDate = resolveZonedDateTimeUtc(targetYmd, parsedHour, parsedMinute, tz);
      // Para día de la semana ("el lunes a las 8") si hoy ya es lunes pasado esa hora, pasar al lunes siguiente (+7d)
      if (
        absMatch &&
        !isExplicitTodayOrDefaultToday &&
        runAtDate.getTime() <= now.getTime() &&
        /(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)/i.test(absMatch[2])
      ) {
        targetYmd = addDaysToYmdLocal(targetYmd, 7);
        runAtDate = resolveZonedDateTimeUtc(targetYmd, parsedHour, parsedMinute, tz);
      }

      if (runAtDate.getTime() <= now.getTime()) {
        return {
          matched: true,
          hasTareaCommand,
          errorKind: "past_time",
          errorMessage:
            `⏰ Las **${String(parsedHour).padStart(2, "0")}:${String(parsedMinute).padStart(2, "0")}** de hoy (${tz}) ya pasaron. Dime una hora futura o indícame «mañana a las ${String(parsedHour).padStart(2, "0")}:${String(parsedMinute).padStart(2, "0")}».`,
          timezone: tz,
          deliveryFormat,
        };
      }

      const cleanedInstruction = stripMatchedSpan(matchStart, matchEnd);
      if (!cleanedInstruction) {
        return {
          matched: true,
          hasTareaCommand,
          errorKind: "empty_instruction",
          errorMessage:
            "📝 Me indicaste la fecha/hora, pero falta qué quieres que haga. Ejemplo: `/tarea mañana a las 9 revísame los leads sin responder`.",
          timezone: tz,
          deliveryFormat,
        };
      }

      return {
        matched: true,
        hasTareaCommand,
        runAtIso: runAtDate.toISOString(),
        timezone: tz,
        deliveryFormat,
        instruction: cleanedInstruction,
      };
    }
  }

  // 4. Si usó explícitamente `/tarea <instrucción>` sin expresión temporal, encolar para ejecución inmediata en segundo plano
  if (hasTareaCommand && body) {
    return {
      matched: true,
      hasTareaCommand: true,
      runAtIso: now.toISOString(),
      timezone: tz,
      deliveryFormat,
      instruction: body,
    };
  }

  return { matched: false, hasTareaCommand, timezone: tz, deliveryFormat };
}

async function handleScheduledOwnerTaskRequest(
  params: {
    userId: number;
    text: string;
    channel: "telegram" | "whatsapp";
    chatId?: string;
  },
  prefs: ReturnType<typeof dbService.getBackgroundTaskPrefs>,
  deps?: BackgroundTaskDeps
): Promise<{ handled: boolean; action?: "schedule_task"; replyText?: string }> {
  const now = deps?.now ? deps.now() : new Date();
  const parsed = parseScheduledOwnerTaskRequest(params.text, prefs.timezone || "Europe/Madrid", now);
  if (!parsed.matched) {
    return { handled: false };
  }

  // Autorización estricta: solo dueños autorizados con plan activo / herramientas o admin
  if (!Number.isFinite(params.userId) || params.userId <= 0) {
    return {
      handled: true,
      action: "schedule_task",
      replyText: "🔒 Las tareas programadas solo están disponibles para cuentas autorizadas del propietario.",
    };
  }
  const isAdmin = isMetricsAdminUser(params.userId);
  if (!isAdmin) {
    const caps = await resolveUserCapabilities(params.userId).catch(() => null);
    if (!caps || caps.isBlocked || !hasExecutiveToolsAccess(caps)) {
      return {
        handled: true,
        action: "schedule_task",
        replyText:
          "🔒 Tu cuenta está ahora en modo gratuito o sin acceso activo para tareas programadas automáticas. Vincula tu Google con `/auth` o revisa tu plan con `/plan` para habilitarlas.",
      };
    }
  }

  if (parsed.errorKind && parsed.errorMessage) {
    return {
      handled: true,
      action: "schedule_task",
      replyText: parsed.errorMessage,
    };
  }

  const runAtIso = parsed.runAtIso || now.toISOString();
  const instruction = parsed.instruction || "";
  const isDeferredFuture = Date.parse(runAtIso) - now.getTime() > 2000;

  const enqueueRes = await enqueueBackgroundTask(
    {
      userId: params.userId,
      origin: params.channel === "whatsapp" ? "whatsapp_scheduled" : "telegram_scheduled",
      replyChannel: params.channel,
      authorizedRecipient: params.channel === "whatsapp" ? params.chatId : String(params.userId),
      taskType: "general",
      instruction,
      context: {
        scheduledByOwner: true,
        hasTareaCommand: parsed.hasTareaCommand,
        timezone: parsed.timezone,
        deliveryFormat: parsed.deliveryFormat,
      },
      priority: 2,
      nextRunAt: runAtIso,
      scheduledAt: isDeferredFuture ? runAtIso : null,
      deliveryFormat: parsed.deliveryFormat,
    },
    deps
  );

  if (!enqueueRes.ok || !enqueueRes.task) {
    return {
      handled: true,
      action: "schedule_task",
      replyText:
        enqueueRes.error ||
        "No pude programar esta tarea en cola ahora mismo. Revisa `/tareas` o inténtalo de nuevo.",
    };
  }

  const t = enqueueRes.task;
  const whenFmt = new Intl.DateTimeFormat("es-ES", {
    timeZone: parsed.timezone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(t.nextRunAt));
  const fmtLabel = t.deliveryFormat === "audio" ? "nota de audio" : "texto";

  if (t.status === "waiting_approval") {
    return {
      handled: true,
      action: "schedule_task",
      replyText:
        `🛡️ Tarea programada en espera de tu aprobación (\`${t.id}\`) para el **${whenFmt}** (${parsed.timezone}).\n\n` +
        `🔒 Motivo: **${t.approvalReason || "acción externa o irreversible"}**\n` +
        `Usa \`aprueba ${t.id}\` o pulsa aprobar en \`/tareas\` para autorizar su ejecución.`,
    };
  }

  if (enqueueRes.deduplicated) {
    return {
      handled: true,
      action: "schedule_task",
      replyText:
        `⏳ Ya tenía esa misma tarea programada (\`${t.id}\`) para el **${whenFmt}** (${parsed.timezone}) en formato **${fmtLabel}**.\n` +
        `Se ejecutará al llegar esa hora y te la entregaré por aquí automáticamente; **no hace falta que respondas «ok»**.`,
    };
  }

  return {
    handled: true,
    action: "schedule_task",
    replyText:
      `⏰ **Tarea programada (\`${t.id}\`)**\n` +
      `• **Cuándo:** ${whenFmt} (${parsed.timezone})\n` +
      `• **Formato de entrega:** ${fmtLabel}\n` +
      `• **Encargo:** _${truncateText(t.instruction, 160)}_\n\n` +
      `Queda guardada en cola persistente. Se ejecutará al llegar esa hora y te la enviaré por aquí automáticamente; **no hace falta que respondas «ok»**.`,
  };
}

function parseSpanishHourToken(token: string): number | null {
  const clean = String(token || "").trim().toLowerCase();
  if (/^\d{1,2}$/.test(clean)) {
    const n = parseInt(clean, 10);
    return n >= 0 && n <= 23 ? n : null;
  }
  return clean in SPANISH_HOUR_WORDS ? SPANISH_HOUR_WORDS[clean] : null;
}

function isHourInsideQuietRange(hour: number, startH: number, endH: number): boolean {
  if (startH === endH) return false;
  if (startH < endH) return hour >= startH && hour < endH;
  return hour >= startH || hour < endH;
}

function parseConversationalProactivePrefs(
  rawText: string,
  currentPrefs?: ReturnType<typeof dbService.getBackgroundTaskPrefs>
): { patch: Parameters<typeof dbService.upsertBackgroundTaskPrefs>[1]; confirmation: string } | null {
  const norm = String(rawText || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  const hourWordPat = "\\d{1,2}|cero|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce";
  const briefingTime = norm.match(
    new RegExp(
      `\\bbriefing(?:\\s+(?:de\\s+)?(?:la\\s+)?manana|\\s+matinal|\\s+diario)?\\s+(?:para\\s+|a\\s+las\\s+)(${hourWordPat})(?::(\\d{2})|\\s+y\\s+(media|cuarto))?`,
      "i"
    )
  );
  if (briefingTime) {
    const h = parseSpanishHourToken(briefingTime[1]);
    if (h !== null) {
      const m = briefingTime[3] === "media" ? 30 : briefingTime[3] === "cuarto" ? 15 : Math.min(59, Math.max(0, parseInt(briefingTime[2] || "0", 10)));
      const quietConflict =
        currentPrefs?.quietHoursCustom && isHourInsideQuietRange(h, currentPrefs.quietStartHour, currentPrefs.quietEndHour)
          ? ` ⚠️ Nota: tienes horas de silencio personalizadas (${String(currentPrefs.quietStartHour).padStart(2, "0")}:00–${String(currentPrefs.quietEndHour).padStart(2, "0")}:00); mientras sigan activas, el briefing quedará retenido hasta que acabe el silencio.`
          : "";
      return {
        patch: { briefingEnabled: true, briefingHour: h, briefingMinute: m },
        confirmation: `Briefing matinal programado a las **${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}**.${quietConflict}`,
      };
    }
  }

  if (/\b(activa|enciende|habilita|reactiva)\b[^.!?\n]{0,30}\bbriefing(?:\s+(?:de\s+)?(?:la\s+)?manana|\s+matinal|\s+diario)?\b/i.test(norm)) {
    return { patch: { briefingEnabled: true }, confirmation: "Briefing matinal activado (a la hora configurada)." };
  }
  if (/\b(desactiva|quita|apaga)\b[^.!?\n]{0,30}\bbriefing(?:\s+(?:de\s+)?(?:la\s+)?manana|\s+matinal|\s+diario)?\b/i.test(norm)) {
    return { patch: { briefingEnabled: false }, confirmation: "Briefing matinal desactivado." };
  }

  const morningTime = norm.match(/(?:resumen\s+(?:de\s+)?(?:la\s+)?manana|resumen\s+matinal)\s+a\s+las\s+(\d{1,2})(?::(\d{2}))?/i);
  if (morningTime) {
    const h = Math.min(23, Math.max(0, parseInt(morningTime[1], 10)));
    const m = Math.min(59, Math.max(0, parseInt(morningTime[2] || "0", 10)));
    return {
      patch: { morningEnabled: true, morningHour: h, morningMinute: m },
      confirmation: `Resumen de mañana programado a las **${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}**.`,
    };
  }

  const eveningTime = norm.match(/(?:resumen|cierre)\s+(?:de\s+)?(?:la\s+)?(?:tarde|noche)\s+a\s+las\s+(\d{1,2})(?::(\d{2}))?/i);
  if (eveningTime) {
    const h = Math.min(23, Math.max(0, parseInt(eveningTime[1], 10)));
    const m = Math.min(59, Math.max(0, parseInt(eveningTime[2] || "0", 10)));
    return {
      patch: { eveningEnabled: true, eveningHour: h, eveningMinute: m },
      confirmation: `Cierre de tarde/noche programado a las **${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}**.`,
    };
  }

  if (/\b(activa|enciende|habilita)\b[^.!?\n]{0,30}\b(?:resumen\s+(?:de\s+)?(?:la\s+)?manana|resumen\s+matinal)\b/i.test(norm)) {
    return { patch: { morningEnabled: true }, confirmation: "Resumen operativo de mañana activado (a la hora configurada)." };
  }
  if (/\b(activa|enciende|habilita)\b[^.!?\n]{0,30}\b(?:(?:resumen|cierre)\s+(?:de\s+)?(?:la\s+)?(?:tarde|noche))\b/i.test(norm)) {
    return { patch: { eveningEnabled: true }, confirmation: "Cierre de tarde/noche activado (a la hora configurada)." };
  }
  if (/\b(desactiva|quita|apaga)\b[^.!?\n]{0,30}\b(?:resumen\s+(?:de\s+)?(?:la\s+)?manana)\b/i.test(norm)) {
    return { patch: { morningEnabled: false }, confirmation: "Resumen de mañana desactivado." };
  }
  if (/\b(desactiva|quita|apaga)\b[^.!?\n]{0,30}\b(?:(?:resumen|cierre)\s+(?:de\s+)?(?:la\s+)?(?:tarde|noche))\b/i.test(norm)) {
    return { patch: { eveningEnabled: false }, confirmation: "Cierre de tarde/noche desactivado." };
  }

  if (/\b(desactiva|quita|elimina|apaga|borra)\b[^.!?\n]{0,30}\b(?:horas\s+de\s+)?silencio\b/i.test(norm)) {
    return {
      patch: { quietHoursCustom: false, quietStartHour: 22, quietEndHour: 8 },
      confirmation: "Horas de silencio personalizadas desactivadas (se restaura la ventana por defecto).",
    };
  }

  const quietMatch = norm.match(
    new RegExp(
      `(?:horas\\s+de\\s+silencio|silencio|no\\s+(?:me\\s+avises|me\\s+escribas|quiero\\s+(?:recibir\\s+)?(?:mensajes|avisos|notificaciones)))\\s+de\\s+(${hourWordPat})(?::\\d{2})?\\s+(?:a|hasta\\s+las?)\\s+(${hourWordPat})(?::\\d{2})?`,
      "i"
    )
  );
  if (quietMatch) {
    const startH = parseSpanishHourToken(quietMatch[1]);
    const endH = parseSpanishHourToken(quietMatch[2]);
    if (startH !== null && endH !== null) {
      return {
        patch: { quietStartHour: startH, quietEndHour: endH, quietHoursCustom: true },
        confirmation: `Horas de silencio configuradas de **${String(startH).padStart(2, "0")}:00 a ${String(endH).padStart(2, "0")}:00**.`,
      };
    }
  }

  const noBeforeMatch = norm.match(
    new RegExp(
      `(?:no\\s+quiero\\s+(?:recibir\\s+)?(?:mensajes|avisos|notificaciones)|no\\s+me\\s+(?:avises|escribas|molestes)|sin\\s+(?:mensajes|avisos|notificaciones)|horas\\s+de\\s+silencio|silencio)\\s+(?:antes\\s+de\\s+las?|hasta\\s+las?)\\s+(${hourWordPat})(?::(\\d{2}))?`,
      "i"
    )
  );
  if (noBeforeMatch) {
    const parsedEndH = parseSpanishHourToken(noBeforeMatch[1]);
    if (parsedEndH !== null) {
      const endM = Math.min(59, Math.max(0, parseInt(noBeforeMatch[2] || "0", 10)));
      const effectiveEndH = endM > 0 ? Math.min(23, parsedEndH + 1) : parsedEndH;
      const baseStartH =
        currentPrefs && (currentPrefs.quietStartHour >= 20 || currentPrefs.quietStartHour === 0)
          ? currentPrefs.quietStartHour
          : 22;
      const briefingHeld =
        currentPrefs?.briefingEnabled && isHourInsideQuietRange(currentPrefs.briefingHour, baseStartH, effectiveEndH)
          ? ` Tu briefing diario (${String(currentPrefs.briefingHour).padStart(2, "0")}:${String(currentPrefs.briefingMinute).padStart(2, "0")}) quedará retenido hasta las **${String(effectiveEndH).padStart(2, "0")}:00**.`
          : "";
      return {
        patch: { quietStartHour: baseStartH, quietEndHour: effectiveEndH, quietHoursCustom: true },
        confirmation: `Sin avisos ni mensajes proactivos antes de las **${String(effectiveEndH).padStart(2, "0")}:00** (silencio de ${String(baseStartH).padStart(2, "0")}:00 a ${String(effectiveEndH).padStart(2, "0")}:00).${briefingHeld}`,
      };
    }
  }

  const tzMatch = rawText.match(/\bzona\s+horaria\s+(?:a\s+)?([A-Za-z]+\/[A-Za-z_]+)/i);
  if (tzMatch?.[1]) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tzMatch[1] }).format(new Date());
      return {
        patch: { timezone: tzMatch[1] },
        confirmation: `Zona horaria proactiva actualizada a **${tzMatch[1]}**.`,
      };
    } catch {}
  }

  return null;
}

export function formatOwnerTasksSummary(userId: number): {
  text: string;
  inlineKeyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const prefs = dbService.getBackgroundTaskPrefs(userId);
  const tasks = dbService.listBackgroundTasksForUser(userId, { limit: 10 });
  const badge: Record<string, string> = {
    pending: "⏳ Pendiente",
    running: "⚙️ En curso",
    waiting_approval: "🛡️ Esperando aprobación",
    completed: "✅ Completada (pendiente entrega)",
    delivered: "📬 Entregada",
    failed: "❌ Fallida",
    cancelled: "🚫 Cancelada",
  };

  const lines: string[] = [
    `📋 **Tus Tareas y Avisos Proactivos**`,
    `• Avisos: ${prefs.noticesPaused ? "⏸️ **Pausados**" : "▶️ **Activos**"} · Zona: \`${prefs.timezone}\``,
    `• Briefing diario: ${prefs.briefingEnabled ? `${String(prefs.briefingHour).padStart(2, "0")}:${String(prefs.briefingMinute).padStart(2, "0")}` : "desactivado"} · Mañana op.: ${prefs.morningEnabled ? `${String(prefs.morningHour).padStart(2, "0")}:${String(prefs.morningMinute).padStart(2, "0")}` : "desactivado"} · Tarde op.: ${prefs.eveningEnabled ? `${String(prefs.eveningHour).padStart(2, "0")}:${String(prefs.eveningMinute).padStart(2, "0")}` : "desactivado"} · Silencio: ${prefs.quietStartHour}:00–${prefs.quietEndHour}:00`,
    "",
  ];

  const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  if (tasks.length === 0) {
    lines.push("_No hay tareas registradas todavía._");
  } else {
    for (const t of tasks.slice(0, 7)) {
      lines.push(`• \`${t.id}\` [${badge[t.status] || t.status}] — _${truncateText(t.instruction, 80)}_`);
      if (t.status === "waiting_approval") {
        inlineKeyboard.push([
          { text: `✅ Aprobar ${t.id.slice(-6)}`, callback_data: `bg_app_${t.id}` },
          { text: `❌ Cancelar`, callback_data: `bg_cancel_${t.id}` },
        ]);
      } else if (t.status === "pending" || t.status === "running") {
        inlineKeyboard.push([{ text: `🚫 Cancelar ${t.id.slice(-6)}`, callback_data: `bg_cancel_${t.id}` }]);
      }
    }
  }

  inlineKeyboard.push([
    prefs.noticesPaused
      ? { text: "▶️ Reanudar avisos", callback_data: "bg_resume" }
      : { text: "⏸️ Pausar avisos", callback_data: "bg_pause" },
  ]);

  return { text: lines.join("\n"), inlineKeyboard };
}

// ─── ARRANCAR / DETENER WORKER + CRONS EN PROCESO ─────────────────────────────

let workerTimer: NodeJS.Timeout | null = null;
let workerBusy = false;
let cronTickCounter = 0;

export function startBackgroundTaskSystem(deps: BackgroundTaskDeps): void {
  if (workerTimer) return;
  const intervalMs = 5_000;
  workerTimer = setInterval(async () => {
    if (workerBusy) return;
    workerBusy = true;
    try {
      await runWorkerTick(deps);
      cronTickCounter++;
      // Ejecutar evaluación ligera de crons B + eventos vencidos C cada ~30 segundos (6 ticks × 5s)
      if (cronTickCounter % 6 === 0) {
        await runCronSchedulerTick(deps);
        await checkOverdueTasksAndEmitEvents(deps);
      }
    } catch (err: any) {
      console.warn("⚠️ [BackgroundTasks] Error en ciclo de worker:", formatSafeErrorForLog(err));
    } finally {
      workerBusy = false;
    }
  }, intervalMs);

  // Recuperación inicial inmediata tras arranque/despliegue sin esperar 30s
  setTimeout(() => {
    if (workerBusy) return;
    workerBusy = true;
    runWorkerTick(deps)
      .then(() => runCronSchedulerTick(deps))
      .catch(() => {})
      .finally(() => {
        workerBusy = false;
      });
  }, 1500);
}

export function stopBackgroundTaskSystem(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

export async function checkOverdueTasksAndEmitEvents(deps?: BackgroundTaskDeps): Promise<number> {
  const now = deps?.now ? deps.now() : new Date();
  const overdue = dbService.listOverduePendingBackgroundTasks(now.toISOString());
  let emitted = 0;
  for (const task of overdue) {
    if (task.taskType === "event_alert") continue;
    const res = await dispatchProactiveBusinessEvent(
      {
        userId: task.userId,
        eventType: "task_overdue",
        entityId: task.id,
        title: `Tarea vencida (${task.id})`,
        details: `La tarea "${truncateText(task.instruction, 110)}" venció su plazo y sigue en estado ${task.status}.`,
        replyChannel: task.replyChannel === "widget" ? "telegram" : task.replyChannel,
        authorizedRecipient: task.replyChannel === "whatsapp" ? task.authorizedRecipient : String(task.userId),
      },
      deps
    );
    if (res.queued && !res.deduplicated) emitted++;
  }

  // Revisión ligera de leads pendientes sin respuesta tras X minutos configurados por cuenta
  try {
    const { leadSetter } = await import("./leadSetter.js");
    if (typeof leadSetter.listPendingForUser === "function") {
      for (const userId of getAllTargetCronUserIds()) {
        const prefs = dbService.getBackgroundTaskPrefs(userId);
        const minAgeMs = Math.max(5, prefs.eventLeadNoReplyMinutes || 45) * 60_000;
        const pendingList = leadSetter.listPendingForUser(userId);
        for (const lead of pendingList) {
          if (now.getTime() - lead.createdAt < minAgeMs) continue;
          const isWhatsApp = String(lead.channel || "").toUpperCase() === "WHATSAPP";
          const evRes = await dispatchProactiveBusinessEvent(
            {
              userId,
              eventType: "lead_unreplied",
              entityId: lead.id,
              title: `Lead sin responder: ${lead.leadName}`,
              details: `Lleva más de ${prefs.eventLeadNoReplyMinutes} min esperando respuesta en ${lead.channel || "canal"}.`,
              proposeExternalCustomerReply: {
                channel: isWhatsApp ? "whatsapp" : "linkedin",
                customerName: lead.leadName,
                draftText: lead.suggestedReply || "",
                lastInboundAtIso: new Date(lead.createdAt).toISOString(),
                hasExplicitConsent: Boolean(lead.unipileChatId),
              },
            },
            deps
          );
          if (evRes.queued && !evRes.deduplicated) emitted++;
        }
      }
    }
  } catch {}

  // Revisión ligera de presupuestos sin respuesta tras X días configurados
  try {
    for (const userId of getAllTargetCronUserIds()) {
      const prefs = dbService.getBackgroundTaskPrefs(userId);
      const rawBudget = await dbService.getDriveFolder(userId, "sheet:LAST_BUDGET");
      const rawBudgetAt = await dbService.getDriveFolder(userId, "sheet:LAST_BUDGET_AT");
      if (!rawBudget || !rawBudgetAt) continue;
      const budgetAgeMs = now.getTime() - Date.parse(rawBudgetAt);
      const minBudgetMs = Math.max(1, prefs.eventBudgetFollowupDays || 2) * 86_400_000;
      if (Number.isFinite(budgetAgeMs) && budgetAgeMs >= minBudgetMs) {
        const [sheetId, sheetTitle] = String(rawBudget).split("|");
        const evRes = await dispatchProactiveBusinessEvent(
          {
            userId,
            eventType: "budget_followup",
            entityId: sheetId || sheetTitle || "budget",
            title: `Presupuesto pendiente de seguimiento: ${sheetTitle || "Presupuesto"}`,
            details: `Han pasado más de ${prefs.eventBudgetFollowupDays} día(s) desde la creación de "${sheetTitle || "Presupuesto"}". Conviene revisar si el cliente respondió.`,
          },
          deps
        );
        if (evRes.queued && !evRes.deduplicated) emitted++;
      }
    }
  } catch {}

  return emitted;
}
