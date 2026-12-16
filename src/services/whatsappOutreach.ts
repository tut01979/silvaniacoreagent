/**
 * Servicio de Prospección Saliente por WhatsApp desde Telegram (vía Unipile).
 *
 * Capas de seguridad anti-baneo y privacidad en producción:
 * 1. Solo cuentas con Plan Pro / canales externos habilitados (o admins).
 * 2. Validación estricta de móvil (`6XX`/`7XX` en España o E.164 válido); rechaza fijos (`8XX`/`9XX`) y URLs de Maps.
 * 3. Tope diario en SQLite (`WHATSAPP_OUTREACH_MAX_DAILY`, por defecto 5/día) + cooldown de 14 días al mismo número.
 * 4. Flujo HITL en Telegram con tarjeta interactiva (`✅ Enviar WhatsApp ahora`, `💬 Abrir wa.me`, `⏭️ Descartar`)
 *    y ejecución directa confirmada sin alucinaciones (`PROHIBIDO` afirmar enviado sin output real de Unipile).
 * 5. Sincronización automática con Silvania Leads CRM (`leadsCrmService`) guardando estado `en_conversacion` y `chatId`.
 */
import { InlineKeyboard } from "grammy";
import { config } from "../config/config.js";
import { dbService } from "../database/db.js";
import { agentProfilesService } from "./agentProfiles.js";
import { leadsCrmService } from "./leadsCrm.js";
import { hasExternalChannelsAccess, resolveUserCapabilities } from "./planCapabilities.js";
import {
  normalizeWhatsAppPhoneAndJid,
  unipileService,
  type UnipileAccountStatusResult,
} from "./unipileService.js";

export interface WhatsAppOutreachDraft {
  id: string;
  userId: number;
  phoneDigits: string;
  e164: string;
  waMeUrl: string;
  leadName: string;
  company?: string;
  website?: string;
  sector?: string;
  observations?: string;
  message: string;
  status: "pending" | "sending" | "sent" | "skipped";
  createdAt: number;
  chatId?: string;
}

export interface PrepareOutreachParams {
  userId: number;
  phone: string;
  leadName: string;
  company?: string;
  website?: string;
  sector?: string;
  observations?: string;
  message: string;
}

export interface SendOutreachParams extends PrepareOutreachParams {
  draftId?: string;
  accountStatusOverride?: UnipileAccountStatusResult;
}

export interface OutreachResult {
  ok: boolean;
  sent: boolean;
  draftId?: string;
  chatId?: string;
  e164?: string;
  waMeUrl?: string;
  crmLink?: string;
  dailyUsed?: number;
  dailyMax?: number;
  telegramCardSent?: boolean;
  error?: string;
}

type TelegramCardSender = (
  userId: number,
  text: string,
  replyMarkup: InlineKeyboard
) => Promise<boolean>;

let outreachTelegramSender: TelegramCardSender | null = null;
const pendingOutreachDrafts = new Map<string, WhatsAppOutreachDraft>();
const pendingIndexByUserPhone = new Map<string, string>();
const inFlightOutreachLocks = new Set<string>();

export function setWhatsAppOutreachTelegramSender(sender: TelegramCardSender): void {
  outreachTelegramSender = sender;
}

export function getOutreachDateStr(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: config.whatsappOutreach.timezone || "Europe/Madrid",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function escapeMd(text: string): string {
  return String(text || "").replace(/([_*`\[])/g, "\\$1");
}

function pruneOldPendingDrafts(): void {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, d] of pendingOutreachDrafts.entries()) {
    if (d.createdAt < cutoff) {
      pendingOutreachDrafts.delete(id);
      const key = `${d.userId}:${d.phoneDigits}`;
      if (pendingIndexByUserPhone.get(key) === id) {
        pendingIndexByUserPhone.delete(key);
      }
    }
  }
}

async function checkUserCanUseWhatsAppOutreach(userId: number): Promise<{ allowed: boolean; reason?: string }> {
  if (!userId) {
    return { allowed: false, reason: "❌ Usuario no identificado para prospección WhatsApp." };
  }
  if (agentProfilesService.isAdminUser(userId)) {
    return { allowed: true };
  }
  const caps = await resolveUserCapabilities(userId);
  if (!hasExternalChannelsAccess(caps) && !caps.modules.setter) {
    return {
      allowed: false,
      reason: "🔒 La prospección saliente por WhatsApp requiere el Plan Pro Negocio (canales externos). Usa `/plan` para activarlo.",
    };
  }
  return { allowed: true };
}

export interface WhatsAppOutreachDeps {
  unipile?: Pick<typeof unipileService, "resolveWhatsAppAccountStatus" | "sendWhatsAppNewChat">;
  db?: Pick<
    typeof dbService,
    | "getWhatsAppOutreachDailyCount"
    | "incrementWhatsAppOutreachDailyCount"
    | "hasRecentWhatsAppOutreachToPhone"
    | "logWhatsAppOutreach"
  >;
  leadsCrm?: Pick<typeof leadsCrmService, "upsertLeadRow">;
  sendCard?: TelegramCardSender;
  checkAccess?: (userId: number) => Promise<{ allowed: boolean; reason?: string }>;
}

export function createWhatsAppOutreachService(deps: WhatsAppOutreachDeps = {}) {
  const unipile = deps.unipile || unipileService;
  const db = deps.db || dbService;
  const leadsCrm = deps.leadsCrm || leadsCrmService;
  const checkAccess = deps.checkAccess || checkUserCanUseWhatsAppOutreach;

  const validateGuards = (userId: number, rawPhone: string, rawMessage: string) => {
    const norm = normalizeWhatsAppPhoneAndJid(rawPhone);
    if (!norm.ok || !norm.digits || !norm.e164 || !norm.waMeUrl) {
      return { ok: false as const, error: norm.error || "❌ Teléfono no válido para WhatsApp." };
    }
    const cleanMsg = String(rawMessage || "").trim().slice(0, 1200);
    if (cleanMsg.length < 8) {
      return { ok: false as const, error: "❌ El mensaje de WhatsApp es demasiado corto o está vacío." };
    }
    const dateStr = getOutreachDateStr();
    const dailyMax = config.whatsappOutreach.maxPerDay;
    const dailyUsed = db.getWhatsAppOutreachDailyCount(userId, dateStr);
    if (dailyUsed >= dailyMax) {
      return {
        ok: false as const,
        waMeUrl: `${norm.waMeUrl}?text=${encodeURIComponent(cleanMsg)}`,
        error: `🛡️ Tope diario anti-baneo alcanzado (${dailyUsed}/${dailyMax} primeros mensajes por WhatsApp hoy).`,
      };
    }
    if (db.hasRecentWhatsAppOutreachToPhone(userId, norm.digits, config.whatsappOutreach.cooldownDays)) {
      return {
        ok: false as const,
        waMeUrl: `${norm.waMeUrl}?text=${encodeURIComponent(cleanMsg)}`,
        error: `🛡️ Ya se envió un primer mensaje por WhatsApp a ${norm.e164} en los últimos ${config.whatsappOutreach.cooldownDays} días (protección anti-spam).`,
      };
    }
    return {
      ok: true as const,
      digits: norm.digits,
      e164: norm.e164,
      waMeUrl: norm.waMeUrl,
      cleanMsg,
      dateStr,
      dailyUsed,
      dailyMax,
    };
  };

  return {
    /**
     * Prepara una tarjeta HITL interactiva en Telegram con aprobación 1-clic antes de disparar WhatsApp en frío.
     */
    async prepareOutreachDraft(params: PrepareOutreachParams): Promise<OutreachResult> {
      pruneOldPendingDrafts();
      const access = await checkAccess(params.userId);
      if (!access.allowed) {
        return { ok: false, sent: false, error: access.reason };
      }

      const guard = validateGuards(params.userId, params.phone, params.message);
      if (!guard.ok) {
        return { ok: false, sent: false, waMeUrl: guard.waMeUrl, error: guard.error };
      }

      const accStatus = await unipile.resolveWhatsAppAccountStatus(params.userId);
      if (!accStatus.ok) {
        return {
          ok: false,
          sent: false,
          e164: guard.e164,
          waMeUrl: `${guard.waMeUrl}?text=${encodeURIComponent(guard.cleanMsg)}`,
          error: accStatus.error || "❌ Cuenta de WhatsApp no conectada en Unipile. Usa `/whatsapp` para escanear el QR.",
        };
      }

      const key = `${params.userId}:${guard.digits}`;
      const existingId = pendingIndexByUserPhone.get(key);
      if (existingId) {
        const existing = pendingOutreachDrafts.get(existingId);
        if (existing && existing.status === "sent") {
          return {
            ok: false,
            sent: false,
            e164: guard.e164,
            waMeUrl: guard.waMeUrl,
            error: `🛡️ Ya se envió este mensaje a ${guard.e164} recientemente.`,
          };
        }
      }

      const draftId = existingId && pendingOutreachDrafts.has(existingId)
        ? existingId
        : `wo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

      const draft: WhatsAppOutreachDraft = {
        id: draftId,
        userId: params.userId,
        phoneDigits: guard.digits,
        e164: guard.e164,
        waMeUrl: guard.waMeUrl,
        leadName: String(params.leadName || params.company || guard.e164).trim(),
        company: params.company?.trim(),
        website: params.website?.trim(),
        sector: params.sector?.trim(),
        observations: params.observations?.trim(),
        message: guard.cleanMsg,
        status: "pending",
        createdAt: Date.now(),
      };

      pendingOutreachDrafts.set(draftId, draft);
      pendingIndexByUserPhone.set(key, draftId);

      const waPrefillUrl = `${guard.waMeUrl}?text=${encodeURIComponent(guard.cleanMsg)}`;
      const kb = new InlineKeyboard()
        .text("✅ Enviar WhatsApp ahora", `waout_send_${draftId}`)
        .row()
        .url("💬 Abrir en mi WhatsApp", waPrefillUrl)
        .text("⏭️ Descartar", `waout_skip_${draftId}`);

      const cardText =
        `📲 *Prospección WhatsApp (Pendiente de Aprobación HITL)*\n` +
        `───────────────────────────\n` +
        `👤 *Lead:* ${escapeMd(draft.leadName)}\n` +
        (draft.company && draft.company !== draft.leadName ? `🏢 *Empresa:* ${escapeMd(draft.company)}\n` : "") +
        (draft.website ? `🌐 *Web:* ${draft.website}\n` : "") +
        `📞 *Móvil WhatsApp:* \`${draft.e164}\`\n` +
        `🛡️ *Cupo anti-baneo hoy:* ${guard.dailyUsed}/${guard.dailyMax}\n\n` +
        `💬 *Mensaje propuesto:*\n` +
        `_${escapeMd(draft.message)}_\n\n` +
        `👇 Pulsa **✅ Enviar WhatsApp ahora** o responde _"sí, envíalo"_ para dispararlo vía tu WhatsApp conectado.`;

      const sender = deps.sendCard || outreachTelegramSender;
      let telegramCardSent = false;
      if (sender) {
        telegramCardSent = await sender(params.userId, cardText, kb).catch(() => false);
      }

      return {
        ok: true,
        sent: false,
        draftId,
        e164: draft.e164,
        waMeUrl: waPrefillUrl,
        dailyUsed: guard.dailyUsed,
        dailyMax: guard.dailyMax,
        telegramCardSent,
      };
    },

    /**
     * Envía físicamente el primer WhatsApp vía Unipile (`POST /api/v1/chats`), actualiza SQLite y registra en CRM.
     */
    async sendOutreachMessage(params: SendOutreachParams): Promise<OutreachResult> {
      const access = await checkAccess(params.userId);
      if (!access.allowed) {
        return { ok: false, sent: false, error: access.reason };
      }

      const guard = validateGuards(params.userId, params.phone, params.message);
      if (!guard.ok) {
        return { ok: false, sent: false, waMeUrl: guard.waMeUrl, error: guard.error };
      }

      const lockKey = `${params.userId}:${guard.digits}`;
      if (inFlightOutreachLocks.has(lockKey)) {
        return { ok: false, sent: false, e164: guard.e164, error: "⏳ Ya hay un envío en curso para ese número." };
      }

      const matchedDraftId = params.draftId || pendingIndexByUserPhone.get(lockKey);
      const matchedDraft = matchedDraftId ? pendingOutreachDrafts.get(matchedDraftId) : undefined;
      if (matchedDraft && matchedDraft.status === "sent") {
        return {
          ok: false,
          sent: false,
          draftId: matchedDraft.id,
          chatId: matchedDraft.chatId,
          e164: guard.e164,
          waMeUrl: guard.waMeUrl,
          error: `🛡️ Este mensaje a ${guard.e164} ya fue enviado anteriormente (chat=${matchedDraft.chatId || "-"}).`,
        };
      }

      inFlightOutreachLocks.add(lockKey);
      if (matchedDraft) matchedDraft.status = "sending";

      try {
        const sendRes = await unipile.sendWhatsAppNewChat({
          phone: guard.e164,
          text: guard.cleanMsg,
          userId: params.userId,
          accountStatusOverride: params.accountStatusOverride,
        });

        if (!sendRes.ok || sendRes.simulated) {
          if (matchedDraft) matchedDraft.status = "pending";
          db.logWhatsAppOutreach({
            date: guard.dateStr,
            userId: params.userId,
            phoneDigits: guard.digits,
            leadName: params.leadName,
            company: params.company,
            website: params.website,
            messageText: guard.cleanMsg,
            result: sendRes.simulated ? "simulated_blocked" : "error",
            detail: sendRes.error || "No enviado en vivo",
          });
          return {
            ok: false,
            sent: false,
            e164: guard.e164,
            waMeUrl: `${guard.waMeUrl}?text=${encodeURIComponent(guard.cleanMsg)}`,
            error:
              sendRes.error ||
              "❌ No se ejecutó envío real en Unipile (simulador desactivado para prospección en vivo).",
          };
        }

        const newDaily = db.incrementWhatsAppOutreachDailyCount(params.userId, guard.dateStr, 1);
        db.logWhatsAppOutreach({
          date: guard.dateStr,
          userId: params.userId,
          phoneDigits: guard.digits,
          leadName: params.leadName,
          company: params.company,
          website: params.website,
          unipileChatId: sendRes.chatId,
          messageText: guard.cleanMsg,
          result: "sent",
          detail: `account=${sendRes.accountId || "-"}`,
        });

        if (matchedDraft) {
          matchedDraft.status = "sent";
          matchedDraft.chatId = sendRes.chatId;
        }

        const crmRes = await leadsCrm
          .upsertLeadRow(
            params.userId,
            {
              nombre: String(params.leadName || params.company || guard.e164).trim(),
              canal: "WhatsApp",
              tipo: params.sector || "Setter",
              empresaHeadline: params.company || params.website || params.leadName,
              estado: "en_conversacion",
              proximoPaso: "Esperar respuesta en WhatsApp (Setter IA activo)",
              notas: `Primer WhatsApp enviado vía Unipile (${guard.dateStr}${sendRes.chatId ? `, chatId=${sendRes.chatId}` : ""})`,
              observaciones: params.observations || params.website || `Contacto inicial enviado a ${guard.e164}`,
              linkOrContact: sendRes.waMeUrl || guard.waMeUrl,
              vertical: params.sector,
            },
            { vertical: params.sector }
          )
          .catch((e: any) => ({ ok: false, error: e?.message || "CRM error", sheetLink: undefined as string | undefined }));

        return {
          ok: true,
          sent: true,
          draftId: matchedDraft?.id,
          chatId: sendRes.chatId,
          e164: guard.e164,
          waMeUrl: guard.waMeUrl,
          crmLink: crmRes.ok ? crmRes.sheetLink : undefined,
          dailyUsed: newDaily,
          dailyMax: guard.dailyMax,
        };
      } finally {
        inFlightOutreachLocks.delete(lockKey);
      }
    },

    /**
     * Resuelve el borrador pendiente por ID o último pendiente del usuario para confirmaciones en texto ("sí, envíalo").
     */
    getLatestPendingDraft(userId: number, rawPhoneOrId?: string): WhatsAppOutreachDraft | null {
      pruneOldPendingDrafts();
      if (rawPhoneOrId && pendingOutreachDrafts.has(rawPhoneOrId)) {
        const d = pendingOutreachDrafts.get(rawPhoneOrId)!;
        return d.userId === userId && d.status === "pending" ? d : null;
      }
      if (rawPhoneOrId) {
        const norm = normalizeWhatsAppPhoneAndJid(rawPhoneOrId);
        if (norm.ok && norm.digits) {
          const id = pendingIndexByUserPhone.get(`${userId}:${norm.digits}`);
          const d = id ? pendingOutreachDrafts.get(id) : undefined;
          if (d && d.status === "pending") return d;
        }
      }
      let latest: WhatsAppOutreachDraft | null = null;
      for (const d of pendingOutreachDrafts.values()) {
        if (d.userId === userId && d.status === "pending") {
          if (!latest || d.createdAt > latest.createdAt) latest = d;
        }
      }
      return latest;
    },

    /**
     * Maneja los botones inline de Telegram (`waout_send_<id>`, `waout_skip_<id>`).
     */
    async handleCallback(ctx: any): Promise<boolean> {
      const data = String(ctx.callbackQuery?.data || "");
      if (!data.startsWith("waout_")) return false;

      const cbUserId = ctx.from?.id || 0;
      const isSend = data.startsWith("waout_send_");
      const isSkip = data.startsWith("waout_skip_");
      const draftId = data.replace(/^waout_(?:send|skip)_/, "");
      const draft = pendingOutreachDrafts.get(draftId);

      if (!draft) {
        await ctx.answerCallbackQuery({ text: "Este borrador ya expiró.", show_alert: true }).catch(() => {});
        return true;
      }
      if (cbUserId !== draft.userId && !agentProfilesService.isAdminUser(cbUserId)) {
        await ctx.answerCallbackQuery({ text: "⛔ No autorizado para este borrador.", show_alert: true }).catch(() => {});
        return true;
      }

      if (isSkip) {
        draft.status = "skipped";
        await ctx.answerCallbackQuery({ text: "⏭️ Lead descartado" }).catch(() => {});
        try {
          await ctx.editMessageText(
            `⏭️ *Prospección descartada*\nLead: ${escapeMd(draft.leadName)} (${draft.e164})`,
            { parse_mode: "Markdown" }
          );
        } catch {}
        return true;
      }

      if (isSend) {
        if (draft.status === "sent") {
          await ctx.answerCallbackQuery({ text: "✅ Ya enviado anteriormente", show_alert: true }).catch(() => {});
          return true;
        }
        await ctx.answerCallbackQuery({ text: "📤 Enviando por WhatsApp..." }).catch(() => {});
        const res = await this.sendOutreachMessage({
          userId: draft.userId,
          draftId: draft.id,
          phone: draft.e164,
          leadName: draft.leadName,
          company: draft.company,
          website: draft.website,
          sector: draft.sector,
          observations: draft.observations,
          message: draft.message,
        });

        if (res.ok && res.sent) {
          const crmNote = res.crmLink ? `\n📊 [CRM Actualizado](${res.crmLink})` : "";
          const doneMsg =
            `🚀 *WhatsApp enviado en vivo vía Unipile*\n` +
            `• Lead: *${escapeMd(draft.leadName)}* (\`${res.e164}\`)\n` +
            `• Chat ID: \`${res.chatId || "-"}\` · Cupo hoy: ${res.dailyUsed}/${res.dailyMax}\n` +
            `• Mensaje: _"${escapeMd(draft.message)}"_${crmNote}\n\n` +
            `🤖 _El Setter IA responderá automáticamente cuando conteste (y actualizará el CRM)._`;
          try {
            await ctx.editMessageText(doneMsg, { parse_mode: "Markdown" });
          } catch {
            await ctx.reply(doneMsg.replace(/[*_`]/g, "")).catch(() => {});
          }
        } else {
          const errMsg = `❌ *No se pudo enviar por WhatsApp:*\n${res.error || "Error desconocido"}`;
          await ctx.reply(errMsg, { parse_mode: "Markdown" }).catch(async () => {
            await ctx.reply(errMsg.replace(/[*_`]/g, "")).catch(() => {});
          });
        }
        return true;
      }

      return false;
    },
  };
}

export const whatsappOutreachService = createWhatsAppOutreachService();
