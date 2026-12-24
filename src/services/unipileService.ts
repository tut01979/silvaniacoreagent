/**
 * Conector Unipile (API unificada para LinkedIn, Instagram, WhatsApp y Email)
 * Permite recibir webhooks de mensajes entrantes, vincular cuentas multi-cliente vía Hosted Auth (QR)
 * y enviar respuestas aprobadas vía HITL.
 * Si UNIPILE_DSN o UNIPILE_API_KEY aún no están configurados, opera en modo simulador seguro.
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { dbService } from "../database/db.js";
import { getOAuthStateSecret, safeTimingEqual } from "./authHelper.js";
import { formatSafeErrorForLog, formatSafeOpaqueRef, sanitizeMessageMetaForLog } from "./security.js";

export type UnipileProvider = "WHATSAPP" | "LINKEDIN" | "INSTAGRAM" | "MAIL";

export interface UnipileHostedAuthResult {
  ok: boolean;
  url?: string;
  qrCodeString?: string;
  accountId?: string;
  error?: string;
  errorType?: string;
  httpStatus?: number;
}

export interface UnipileHostedCallbackEvent {
  accountId: string;
  userId: number;
  provider: string;
  status: string;
  label?: string;
}

export interface UnipileRemoteAccount {
  id: string;
  type: string;
  name?: string;
  status?: string;
}

export interface UnipileWebhookPolicyResult {
  secretConfigured: boolean;
  secretValid: boolean;
  rejectWith401: boolean;
  allowPrivilegedOwner: boolean;
}

export function isValidUnipileWebhookSecret(
  headers: Record<string, any> | undefined,
  envSecret?: string,
  opts: { failClosedWhenMissingSecret?: boolean } = {}
): boolean {
  const configured = String(envSecret || "").trim();
  if (!configured) {
    return opts.failClosedWhenMissingSecret ? false : true;
  }
  const h = headers || {};
  const authHeader = String(h.authorization || "").trim();
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const candidates = [
    String(h["unipile-auth"] || "").trim(),
    bearer,
    String(h["x-webhook-secret"] || "").trim(),
    String(h["x-unipile-signature"] || "").trim(),
  ].filter(Boolean);
  return candidates.some((c) => safeTimingEqual(c, configured));
}

export function evaluateUnipileWebhookPolicy(params: {
  headers?: Record<string, any>;
  envSecret?: string;
  strictMode?: boolean;
}): UnipileWebhookPolicyResult {
  const secretConfigured = Boolean(String(params.envSecret || "").trim());
  const secretValid =
    secretConfigured &&
    isValidUnipileWebhookSecret(params.headers, params.envSecret, {
      failClosedWhenMissingSecret: true,
    });
  // Fail-closed obligatorio en mensajería, desconexiones y registros: si falta el secreto o la cabecera no valida, 401.
  const rejectWith401 = !secretConfigured || !secretValid;
  const allowPrivilegedOwner = secretConfigured && secretValid;
  return {
    secretConfigured,
    secretValid,
    rejectWith401,
    allowPrivilegedOwner,
  };
}

function getUnipileStateSecret(): string {
  return process.env.UNIPILE_STATE_SECRET?.trim() || getOAuthStateSecret();
}

function isUnipileAdminOrGlobal(userId?: number): boolean {
  if (!userId || userId <= 0) return false;
  if (userId === 1572946817) return true;
  const admins = (process.env.MARKETING_ADMIN_IDS || "1572946817")
    .split(",")
    .map(s => Number(s.trim()))
    .filter(n => !isNaN(n));
  return admins.includes(userId);
}

export function generateUnipileBindName(userId: number, provider: UnipileProvider = "WHATSAPP"): string {
  const cleanProv = String(provider || "WHATSAPP").toUpperCase();
  const sig = crypto
    .createHmac("sha256", getUnipileStateSecret())
    .update(`unipile:${userId}:${cleanProv}`)
    .digest("hex")
    .slice(0, 12);
  return `${userId}:${cleanProv}:${sig}`;
}

export function verifyUnipileBindName(rawName: unknown): { userId: number; provider: string } | null {
  const raw = String(rawName || "").trim();
  if (!raw) return null;

  const parts = raw.split(":");
  if (parts.length === 3) {
    const [uStr, provRaw, sig] = parts;
    const userId = parseInt(uStr, 10);
    const provider = String(provRaw || "WHATSAPP").toUpperCase();
    if (isNaN(userId) || userId <= 0) return null;
    const expected = crypto
      .createHmac("sha256", getUnipileStateSecret())
      .update(`unipile:${userId}:${provider}`)
      .digest("hex")
      .slice(0, 12);
    if (!safeTimingEqual(sig, expected)) return null;
    return { userId, provider };
  }

  return null;
}

export interface UnipileAudioAttachment {
  id?: string;
  type?: string;
  mimeType?: string;
  fileSize?: number;
  durationSeconds?: number;
  url?: string;
}

export interface UnipileIncomingMessage {
  chatId: string;
  messageId?: string;
  accountId?: string;
  provider: string;
  senderId?: string;
  senderProviderId?: string;
  senderName: string;
  senderRole?: string;
  senderProfileUrl?: string;
  messageText: string;
  isSelf: boolean;
  isVoiceMessage?: boolean;
  audioAttachment?: UnipileAudioAttachment;
}

export interface UnipileSendResult {
  ok: boolean;
  simulated: boolean;
  providerResponse?: any;
  error?: string;
}

export interface UnipileLinkedInProspect {
  id: string;
  name: string;
  headline: string;
  location: string;
  profileUrl: string;
  networkDistance: string;
}

export interface UnipileLinkedInInvitation {
  invitationId: string;
  providerId: string;
  publicId?: string;
  name: string;
  headline: string;
  profileUrl: string;
  invitationText?: string;
  mutualCount?: number;
  sharedSecret?: string;
  receivedAt?: string;
}

export interface UnipileAccountStatusResult {
  ok: boolean;
  accountId?: string;
  status?: string;
  stopped?: boolean;
  error?: string;
}

export type UnipileLinkedInAccountStatusResult = UnipileAccountStatusResult;

export interface WhatsAppPhoneNormalized {
  ok: boolean;
  digits?: string;
  e164?: string;
  jid?: string;
  waMeUrl?: string;
  isLandline?: boolean;
  error?: string;
}

/**
 * Normaliza un teléfono o enlace wa.me al formato WhatsApp Unipile (`<digits>@s.whatsapp.net`)
 * y bloquea fijos españoles (8XX/9XX) o URLs ajenas (ej. Google Maps).
 */
export function normalizeWhatsAppPhoneAndJid(rawInput: string): WhatsAppPhoneNormalized {
  const raw = String(rawInput || "").trim();
  if (!raw) {
    return { ok: false, error: "Falta el número de teléfono o enlace WhatsApp." };
  }

  let candidate = raw;
  const waMeMatch = raw.match(/(?:wa\.me\/|api\.whatsapp\.com\/send\?[^#]*phone=)(\d{8,15})/i);
  if (waMeMatch?.[1]) {
    candidate = waMeMatch[1];
  } else if (/^https?:\/\//i.test(raw)) {
    return { ok: false, error: `La URL "${raw.slice(0, 60)}" no contiene un número de WhatsApp válido.` };
  } else if (/@s\.whatsapp\.net$/i.test(raw)) {
    candidate = raw.replace(/@s\.whatsapp\.net$/i, "");
  } else if (/@lid$/i.test(raw)) {
    const lidDigits = raw.replace(/@lid$/i, "").replace(/\D/g, "");
    if (lidDigits.length >= 8) {
      return { ok: true, digits: lidDigits, e164: `+${lidDigits}`, jid: raw, waMeUrl: `https://wa.me/${lidDigits}` };
    }
  }

  let digits = candidate.replace(/\D/g, "");
  if (digits.startsWith("00") && digits.length > 10) {
    digits = digits.slice(2);
  }

  if (digits.length === 9) {
    if (/^[89]\d{8}$/.test(digits)) {
      return {
        ok: false,
        isLandline: true,
        error: `El número ${digits} es un teléfono fijo en España (8XX/9XX). Usa solo móviles (6XX/7XX) para WhatsApp.`,
      };
    }
    if (/^[67]\d{8}$/.test(digits)) {
      digits = `34${digits}`;
    }
  } else if (/^34[89]\d{8}$/.test(digits)) {
    return {
      ok: false,
      isLandline: true,
      error: `El número +${digits} es un teléfono fijo en España (8XX/9XX). Usa solo móviles (6XX/7XX) para WhatsApp.`,
    };
  }

  if (digits.length < 10 || digits.length > 15) {
    return { ok: false, error: `Número "${raw}" inválido para WhatsApp internacional (longitud ${digits.length}).` };
  }

  return {
    ok: true,
    digits,
    e164: `+${digits}`,
    jid: `${digits}@s.whatsapp.net`,
    waMeUrl: `https://wa.me/${digits}`,
  };
}

function parseUnipileError(status: number, data: any): { errMsg: string; errorType?: string } {
  const detail = String(data?.title || data?.message || data?.detail || "").trim();
  const errorType = data?.type ? String(data.type).trim() : undefined;
  const errMsg = `HTTP ${status}${detail ? ` — ${detail}` : ""}${errorType ? ` (${errorType})` : ""}`;
  return { errMsg, errorType };
}

export function formatUnipileLinkErrorForUser(
  res: { error?: string; errorType?: string; httpStatus?: number },
  provider: string = "WHATSAPP",
  dsnUrl: string = ""
): string {
  const host = (dsnUrl || process.env.UNIPILE_DSN || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (
    res.httpStatus === 401 ||
    res.errorType === "errors/missing_credentials" ||
    res.errorType === "errors/invalid_credentials"
  ) {
    return (
      `❌ **Credenciales de Unipile rechazadas (${provider})**\n` +
      `• Error de Unipile: \`${res.error || "HTTP 401 — Missing/Invalid credentials"}\`\n` +
      (host ? `• DSN configurado: \`${host}\`\n\n` : "\n") +
      `🔎 **Causa probable:** El **Access Token (\`UNIPILE_API_KEY\`)** fue revocado, caducó al cambiar de trial al plan de 49 €/mes, o no coincide con ese **DSN**.\n\n` +
      `👉 **Cómo resolverlo (30 segundos):**\n` +
      `1. Entra en [Dashboard de Unipile](https://dashboard.unipile.com) → **Access Tokens**.\n` +
      `2. Copia el **DSN** actual y genera o copia un **Access Token** activo.\n` +
      `3. Actualiza \`UNIPILE_DSN\` y \`UNIPILE_API_KEY\` en Railway, redespliega y vuelve a pulsar \`/whatsapp\`.`
    );
  }
  if (res.errorType === "errors/no_client_session" || res.httpStatus === 503) {
    return (
      `❌ **No se pudo generar el enlace/QR de ${provider}**\n` +
      `• Error de Unipile: \`${res.error || "HTTP 503 — No client session"}\`\n` +
      (host ? `• DSN configurado: \`${host}\`\n\n` : "\n") +
      `🔎 **Causa probable:** El nodo/sesión de Unipile en ese DSN no está activo o ha cambiado tras finalizar el trial / activar la suscripción.\n\n` +
      `👉 **Cómo resolverlo (1 minuto):**\n` +
      `1. Entra en [Dashboard de Unipile](https://dashboard.unipile.com) y verifica tu suscripción/instancia activa.\n` +
      `2. Si te asignaron un nuevo **DSN** o **Access Token**, actualiza \`UNIPILE_DSN\` y \`UNIPILE_API_KEY\` en Railway.\n` +
      `3. En cuanto el DSN responda activo, vuelve a ejecutar \`/whatsapp\`.`
    );
  }
  return `❌ No se pudo generar el enlace de vinculación (${provider}): ${res.error || "Error"}`;
}

export const unipileService = {
  isConfigured(): boolean {
    return Boolean(process.env.UNIPILE_DSN && process.env.UNIPILE_API_KEY);
  },

  getDsnUrl(): string {
    const raw = (process.env.UNIPILE_DSN || "").trim().replace(/\/+$/, "");
    if (!raw) return "";
    return raw.startsWith("http") ? raw : `https://${raw}`;
  },

  /**
   * Normaliza el payload de webhook `message_received` de Unipile (y formatos equivalentes de prueba).
   */
  parseWebhookPayload(body: any): UnipileIncomingMessage | null {
    if (!body || typeof body !== "object") return null;

    // Formato estándar Unipile message_received (ignorar acks de lectura, reacciones y account_status)
    const eventType = String(body.event || body.type || "message_received").toLowerCase();
    if (
      eventType &&
      (eventType.includes("read") ||
        eventType.includes("reaction") ||
        eventType.includes("account_status") ||
        (!eventType.includes("message") && !body.message && !body.messageText))
    ) {
      return null;
    }

    const fallbackAttendee = Array.isArray(body.attendees) ? body.attendees[0] || {} : {};
    const sender = body.sender || body.attendee || fallbackAttendee || {};
    const senderProviderId =
      String(
        sender.attendee_provider_id ||
        sender.provider_id ||
        body.from ||
        body.chat_info?.attendee_provider_id ||
        fallbackAttendee.attendee_provider_id ||
        ""
      ).trim() || undefined;
    const senderId = String(sender.attendee_id || sender.id || "").trim() || undefined;
    const isSelf = Boolean(
      body.is_sender === true ||
      body.is_sender === 1 ||
      String(body.is_sender || "").toLowerCase() === "true" ||
      body.from_me === true ||
      body.from_me === 1 ||
      sender.is_self === true
    );

    const chatId = String(body.chat_id || body.chatId || body.conversation_id || "").trim();
    const messageId = String(body.message_id || body.message?.id || body.id || "").trim() || undefined;
    let messageText = String(
      body.message?.text ||
      body.message?.body ||
      (typeof body.message === "string" ? body.message : "") ||
      body.text ||
      body.body ||
      body.messageText ||
      ""
    ).trim();

    if (/^--\s*unipile cannot display this type of message yet/i.test(messageText)) {
      messageText = "";
    }
    if (/^(?:incoming|missed|outgoing)?\s*(?:voice|video)\s+call(?:\s+ended)?$|^llamada\s+(?:de\s+voz|de\s+v[ií]deo|perdida|entrante|finalizada)$/i.test(messageText)) {
      messageText = "";
    }
    if (
      body.is_reaction === true ||
      /^[^\n]{1,70}\s+reacted\s+(?:with\s+)?[^\n]{1,20}\s+to\s+your\s+message/i.test(messageText) ||
      /^reacted\s+(?:with\s+)?[^\n]{1,20}\s+to\s+/i.test(messageText)
    ) {
      return null;
    }

    const rawAttachments: any[] = [];
    if (Array.isArray(body.attachments)) rawAttachments.push(...body.attachments);
    if (Array.isArray(body.message?.attachments)) rawAttachments.push(...body.message.attachments);
    if (body.attachment && typeof body.attachment === "object") rawAttachments.push(body.attachment);
    if (body.message?.attachment && typeof body.message.attachment === "object") rawAttachments.push(body.message.attachment);

    let audioAttachment: UnipileAudioAttachment | undefined;
    for (const att of rawAttachments) {
      if (!att || typeof att !== "object") continue;
      const attType = String(att.type || "").trim().toLowerCase();
      const mime = String(att.mimetype || att.mime_type || att.content_type || "").trim().toLowerCase();
      const isVoiceFlag = Boolean(att.voice_note === true || att.ptt === true || body.voice_note === true);
      if (/audio|voice|ptt/.test(attType) || mime.startsWith("audio/") || isVoiceFlag) {
        const rawDur = att.duration ?? att.duration_seconds ?? att.seconds ?? body.duration ?? body.message?.duration;
        const parsedDur = rawDur !== undefined && rawDur !== null ? Number(rawDur) : undefined;
        const rawSize = att.file_size ?? att.size;
        const parsedSize = rawSize !== undefined && rawSize !== null ? Number(rawSize) : undefined;
        audioAttachment = {
          id: String(att.id || att.attachment_id || "").trim() || undefined,
          type: attType || "audio",
          mimeType: mime || "audio/ogg",
          fileSize: Number.isFinite(parsedSize) ? parsedSize : undefined,
          durationSeconds: Number.isFinite(parsedDur) ? parsedDur : undefined,
          url: String(att.url || att.download_url || att.data_url || "").trim() || undefined,
        };
        break;
      }
    }

    if (!messageText && !audioAttachment) return null;

    const senderName = String(
      sender.attendee_name ||
      sender.name ||
      body.sender_name ||
      body.leadName ||
      "Prospecto"
    ).trim();

    const inferredWhatsApp = /@s\.whatsapp\.net|@lid/i.test(chatId) || /whatsapp/i.test(String(body.account?.type || ""));
    const provider = String(
      body.provider ||
      body.account_type ||
      body.account_info?.type ||
      body.account?.type ||
      sender.provider ||
      (inferredWhatsApp ? "WHATSAPP" : "LINKEDIN")
    ).toUpperCase();

    const defaultRole =
      provider === "WHATSAPP"
        ? "Contacto WhatsApp"
        : provider === "INSTAGRAM"
          ? "Contacto Instagram"
          : provider === "MAIL"
            ? "Remitente Email"
            : "Profesional B2B";

    const senderRole = String(
      sender.headline ||
      sender.role ||
      body.leadRole ||
      defaultRole
    ).trim();

    const senderProfileUrl =
      sender.attendee_profile_url ||
      sender.profile_url ||
      body.leadProfileUrl ||
      undefined;

    return {
      chatId: chatId || `sim_chat_${Date.now()}`,
      messageId,
      accountId: body.account_id || body.accountId || undefined,
      provider,
      senderId,
      senderProviderId,
      senderName,
      senderRole,
      senderProfileUrl,
      messageText,
      isSelf,
      isVoiceMessage: Boolean(audioAttachment),
      audioAttachment,
    };
  },

  /**
   * Descarga el contenido binario de un adjunto de audio recibido en Unipile.
   */
  async downloadMessageAttachment(opts: {
    chatId: string;
    messageId?: string;
    attachmentId?: string;
    accountId?: string;
    directUrl?: string;
  }): Promise<{ ok: boolean; buffer?: Buffer; mimeType?: string; error?: string }> {
    const direct = String(opts.directUrl || "").trim();
    if (direct.startsWith("data:")) {
      const m = direct.match(/^data:([^;]+);base64,(.+)$/i);
      if (m) {
        return { ok: true, mimeType: m[1].toLowerCase(), buffer: Buffer.from(m[2], "base64") };
      }
    }

    const dsn = this.getDsnUrl();
    const apiKey = (process.env.UNIPILE_API_KEY || "").trim();
    const candidateUrls: string[] = [];

    if (direct.startsWith("http://") || direct.startsWith("https://")) {
      candidateUrls.push(direct);
    }

    if (this.isConfigured()) {
      const qAccount = opts.accountId ? `?account_id=${encodeURIComponent(opts.accountId)}` : "";
      if (opts.chatId && opts.messageId && opts.attachmentId) {
        candidateUrls.push(
          `${dsn}/api/v1/chats/${encodeURIComponent(opts.chatId)}/messages/${encodeURIComponent(opts.messageId)}/attachments/${encodeURIComponent(opts.attachmentId)}${qAccount}`
        );
      }
      if (opts.messageId && opts.attachmentId) {
        candidateUrls.push(
          `${dsn}/api/v1/messages/${encodeURIComponent(opts.messageId)}/attachments/${encodeURIComponent(opts.attachmentId)}${qAccount}`
        );
      }
      if (opts.attachmentId) {
        candidateUrls.push(
          `${dsn}/api/v1/attachments/${encodeURIComponent(opts.attachmentId)}${qAccount}`
        );
      }
    }

    if (candidateUrls.length === 0) {
      return { ok: false, error: "Sin URL o credenciales Unipile para descargar el adjunto." };
    }

    let lastErr = "No se pudo descargar el adjunto";
    for (const url of candidateUrls) {
      try {
        const headers: Record<string, string> = {};
        if (apiKey && (!direct || url.startsWith(dsn))) {
          headers["X-API-KEY"] = apiKey;
        }
        const res = await fetch(url, { headers });
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`;
          continue;
        }
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        if (buf.length === 0) {
          lastErr = "Adjunto vacío";
          continue;
        }
        const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        return { ok: true, buffer: buf, mimeType: contentType };
      } catch (err: any) {
        lastErr = err?.message || "Error de red descargando adjunto";
      }
    }

    return { ok: false, error: lastErr };
  },

  /**
   * Envía texto plano en WhatsApp / chat Unipile.
   */
  async sendWhatsAppText(chatId: string, text: string, accountId?: string): Promise<UnipileSendResult> {
    if (!this.isConfigured()) {
      console.log(`🧪 [Unipile Simulator] Texto aprobado chat=${formatSafeOpaqueRef(chatId, "wa")} (${sanitizeMessageMetaForLog(text)})`);
      return { ok: true, simulated: true };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    const endpoint = `${dsn}/api/v1/chats/${encodeURIComponent(chatId)}/messages`;

    const postMultipart = async () => {
      const form = new FormData();
      if (accountId) form.append("account_id", accountId);
      form.append("text", text);
      return await fetch(endpoint, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          Accept: "application/json",
        },
        body: form,
      });
    };

    const postJson = async () => {
      return await fetch(endpoint, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(accountId ? { account_id: accountId, text } : { text }),
      });
    };

    try {
      // Unipile POST /api/v1/chats/{chat_id}/messages documenta multipart/form-data
      let res = await postMultipart();

      // Reintento breve si hay 502/503/504 transitorio
      if (!res.ok && [502, 503, 504].includes(res.status)) {
        await new Promise((r) => setTimeout(r, 1000));
        res = await postMultipart();
      }

      // Fallback a application/json si la versión de Unipile rechazara multipart (400/415)
      if (!res.ok && [400, 415].includes(res.status)) {
        res = await postJson();
      }

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg } = parseUnipileError(res.status, data);
        console.error(`❌ [Unipile] Error enviando mensaje chat=${formatSafeOpaqueRef(chatId, "wa")}: ${formatSafeErrorForLog(errMsg)}`);
        return { ok: false, simulated: false, error: errMsg, providerResponse: data };
      }

      console.log(`✅ [Unipile] Mensaje enviado al chat=${formatSafeOpaqueRef(chatId, "wa")}`);
      return { ok: true, simulated: false, providerResponse: data };
    } catch (err: any) {
      console.error(`❌ [Unipile] Excepción enviando mensaje:`, formatSafeErrorForLog(err));
      return { ok: false, simulated: false, error: err.message };
    }
  },

  /**
   * Envía un archivo adjunto (vídeo MP4, PDF, PPTX, DOCX) en WhatsApp vía Unipile.
   */
  async sendWhatsAppAttachment(
    chatId: string,
    fileInput: Buffer | string,
    opts?: { accountId?: string; mimeType?: string; filename?: string; caption?: string }
  ): Promise<UnipileSendResult> {
    let buffer: Buffer;
    let filename = opts?.filename || "archivo.bin";
    if (typeof fileInput === "string") {
      if (!fs.existsSync(fileInput)) {
        return { ok: false, simulated: false, error: "Archivo temporal no encontrado." };
      }
      buffer = fs.readFileSync(fileInput);
      if (!opts?.filename) filename = path.basename(fileInput);
    } else {
      buffer = fileInput;
    }

    if (!buffer || buffer.length === 0) {
      return { ok: false, simulated: false, error: "Buffer vacío." };
    }
    if (buffer.length > 16 * 1024 * 1024) {
      return { ok: false, simulated: false, error: "Archivo demasiado pesado (>16 MB) para WhatsApp." };
    }

    if (!this.isConfigured()) {
      console.log(`🧪 [Unipile Simulator] Adjunto listo para chat ${chatId} (${filename}, ${buffer.length} bytes)`);
      return { ok: true, simulated: true };
    }

    const ext = path.extname(filename).toLowerCase();
    const mimeType =
      opts?.mimeType ||
      (ext === ".mp4"
        ? "video/mp4"
        : ext === ".pdf"
          ? "application/pdf"
          : ext === ".pptx"
            ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            : ext === ".docx"
              ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              : "application/octet-stream");

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    const endpoint = `${dsn}/api/v1/chats/${encodeURIComponent(chatId)}/messages`;

    const postFile = async () => {
      const form = new FormData();
      if (opts?.accountId) form.append("account_id", opts.accountId);
      if (opts?.caption) form.append("text", opts.caption.slice(0, 900));
      form.append("attachments", new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
      return await fetch(endpoint, {
        method: "POST",
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
        body: form,
      });
    };

    try {
      let res = await postFile();
      if (!res.ok && [502, 503, 504].includes(res.status)) {
        await new Promise((r) => setTimeout(r, 900));
        res = await postFile();
      }
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg } = parseUnipileError(res.status, data);
        return { ok: false, simulated: false, error: errMsg, providerResponse: data };
      }
      console.log(`✅ [Unipile] Adjunto enviado chat=${formatSafeOpaqueRef(chatId, "wa")} (${filename}, ${buffer.length} bytes)`);
      return { ok: true, simulated: false, providerResponse: data };
    } catch (err: any) {
      return { ok: false, simulated: false, error: err?.message || String(err) };
    }
  },

  /**
   * Envía una nota de voz nativa en WhatsApp vía Unipile (`voice_message` + `voice_note=true`).
   */
  async sendWhatsAppVoiceNote(
    chatId: string,
    audioInput: Buffer | string,
    opts?: { accountId?: string; mimeType?: string; filename?: string }
  ): Promise<UnipileSendResult> {
    let buffer: Buffer;
    let filename = opts?.filename || "silvania-voz.mp3";
    if (typeof audioInput === "string") {
      if (!fs.existsSync(audioInput)) {
        return { ok: false, simulated: false, error: "Archivo de audio temporal no encontrado." };
      }
      buffer = fs.readFileSync(audioInput);
      if (!opts?.filename) filename = path.basename(audioInput);
    } else {
      buffer = audioInput;
    }

    if (!buffer || buffer.length === 0) {
      return { ok: false, simulated: false, error: "Buffer de audio vacío." };
    }

    if (!this.isConfigured()) {
      console.log(`🧪 [Unipile Simulator] Nota de voz lista chat=${formatSafeOpaqueRef(chatId, "wa")} (${buffer.length} bytes)`);
      return { ok: true, simulated: true };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    const endpoint = `${dsn}/api/v1/chats/${encodeURIComponent(chatId)}/messages`;
    const mimeType = opts?.mimeType || (filename.endsWith(".ogg") ? "audio/ogg" : "audio/mpeg");

    const sendMultipartVoice = async (fieldName: "voice_message" | "attachments") => {
      const form = new FormData();
      if (opts?.accountId) form.append("account_id", opts.accountId);
      form.append("voice_note", "true");
      form.append(fieldName, new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
      return await fetch(endpoint, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          Accept: "application/json",
        },
        body: form,
      });
    };

    try {
      let res = await sendMultipartVoice("voice_message");
      if (!res.ok && [502, 503, 504].includes(res.status)) {
        await new Promise((r) => setTimeout(r, 900));
        res = await sendMultipartVoice("voice_message");
      }
      // Fallback si la versión de Unipile espera `attachments` con `voice_note=true`
      if (!res.ok && [400, 422].includes(res.status)) {
        res = await sendMultipartVoice("attachments");
      }

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg } = parseUnipileError(res.status, data);
        console.error(`❌ [Unipile] Error enviando nota de voz chat=${formatSafeOpaqueRef(chatId, "wa")}: ${formatSafeErrorForLog(errMsg)}`);
        return { ok: false, simulated: false, error: errMsg, providerResponse: data };
      }

      console.log(`✅ [Unipile] Nota de voz enviada chat=${formatSafeOpaqueRef(chatId, "wa")} (${buffer.length} bytes)`);
      return { ok: true, simulated: false, providerResponse: data };
    } catch (err: any) {
      console.error(`❌ [Unipile] Excepción enviando nota de voz:`, formatSafeErrorForLog(err));
      return { ok: false, simulated: false, error: err.message };
    }
  },

  /**
   * Envía un mensaje de texto a un chat de Unipile tras aprobación HITL o modo autónomo.
   * Si no hay credenciales aún, devuelve éxito simulado para pruebas locales/staging.
   */
  async sendMessage(chatId: string, text: string, accountId?: string): Promise<UnipileSendResult> {
    return await this.sendWhatsAppText(chatId, text, accountId);
  },

  /**
   * Detecta payloads de callback de vinculación Hosted Auth de Unipile (`notify_url`).
   */
  parseHostedAuthCallback(body: any): UnipileHostedCallbackEvent | null {
    if (!body || typeof body !== "object") return null;
    const status = String(body.status || body.AccountStatus?.message || "").trim().toUpperCase();
    const accountId = String(body.account_id || body.accountId || body.AccountStatus?.account_id || "").trim();
    const rawName = body.name ?? body.account_name ?? body.AccountStatus?.name;

    if (!accountId || !rawName) return null;
    // Ignorar eventos de mensajes ordinarios si llevan message/text
    if (body.message || body.messageText || body.chat_id || body.chatId) return null;

    const verified = verifyUnipileBindName(rawName);
    if (!verified) return null;

    const okStatuses = new Set(["CREATION_SUCCESS", "RECONNECTED", "OK", "SYNC_SUCCESS", "CONNECTED"]);
    if (status && !okStatuses.has(status) && !status.includes("SUCCESS")) {
      return null;
    }

    const provider = String(
      body.provider ||
      body.type ||
      body.account_type ||
      body.AccountStatus?.account_type ||
      verified.provider ||
      "WHATSAPP"
    ).toUpperCase();

    return {
      accountId,
      userId: verified.userId,
      provider,
      status: status || "CREATION_SUCCESS",
      label: typeof body.account_name === "string" ? body.account_name : undefined,
    };
  },

  /**
   * Detecta webhooks de desconexión o expiración de QR en Unipile (CREDENTIALS, STOPPED, ERROR, DELETED).
   */
  parseAccountStatusDisconnect(body: any): {
    accountId: string;
    userId: number | null;
    provider: string;
    status: string;
  } | null {
    if (!body || typeof body !== "object") return null;
    if (body.message || body.messageText || body.chat_id || body.chatId) return null;

    const status = String(body.status || body.AccountStatus?.message || "").trim().toUpperCase();
    const accountId = String(body.account_id || body.accountId || body.AccountStatus?.account_id || "").trim();
    if (!accountId || !status) return null;

    const badStatuses = new Set(["CREDENTIALS", "STOPPED", "ERROR", "DELETED", "DISCONNECTED", "CREATION_FAIL"]);
    if (!badStatuses.has(status) && !status.includes("FAIL")) {
      return null;
    }

    const rawName = body.name ?? body.account_name ?? body.AccountStatus?.name;
    const verified = rawName ? verifyUnipileBindName(rawName) : null;
    const provider = String(
      body.provider ||
      body.type ||
      body.account_type ||
      body.AccountStatus?.account_type ||
      verified?.provider ||
      "WHATSAPP"
    ).toUpperCase();

    return {
      accountId,
      userId: verified?.userId || null,
      provider,
      status,
    };
  },

  /**
   * Genera un enlace temporal Hosted Auth de Unipile para que el cliente conecte su WhatsApp (QR)
   * o LinkedIn sin exponer credenciales ni entrar en el panel del fundador.
   */
  async createHostedAuthLink(opts: {
    userId: number;
    provider?: UnipileProvider;
    notifyUrl: string;
    successRedirectUrl: string;
    failureRedirectUrl: string;
    expiresMinutes?: number;
    type?: "create" | "reconnect";
    reconnectAccountId?: string;
  }): Promise<UnipileHostedAuthResult> {
    if (!this.isConfigured()) {
      return { ok: false, error: "Unipile no está configurado (faltan UNIPILE_DSN / UNIPILE_API_KEY)." };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    const provider = (opts.provider || "WHATSAPP").toUpperCase() as UnipileProvider;
    const expiresOn = new Date(Date.now() + (opts.expiresMinutes || 120) * 60 * 1000).toISOString();
    const bindName = generateUnipileBindName(opts.userId, provider);

    const payload: Record<string, any> = {
      type: opts.type || "create",
      providers: [provider],
      api_url: dsn,
      expiresOn,
      name: bindName,
      notify_url: opts.notifyUrl,
      success_redirect_url: opts.successRedirectUrl,
      failure_redirect_url: opts.failureRedirectUrl,
    };

    if (opts.type === "reconnect" && opts.reconnectAccountId) {
      payload.reconnect_account = opts.reconnectAccountId;
    }

    if (provider === "WHATSAPP") {
      payload.config = {
        whatsapp: {
          allow_methods: ["qr", "pairing"],
        },
      };
    }

    try {
      const postHostedLink = async (bodyPayload: Record<string, any>) => {
        const res = await fetch(`${dsn}/api/v1/hosted/accounts/link`, {
          method: "POST",
          headers: {
            "X-API-KEY": apiKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(bodyPayload),
        });
        const data: any = await res.json().catch(() => ({}));
        const linkUrl = data?.url || data?.link;
        return { res, data, linkUrl };
      };

      let attempt = await postHostedLink(payload);

      // Reintento breve ante error transitorio 502/503/504 del gateway Unipile
      if (!attempt.res.ok && [502, 503, 504].includes(attempt.res.status)) {
        await new Promise((r) => setTimeout(r, 1200));
        attempt = await postHostedLink(payload);
      }

      // Si Unipile rechaza config.whatsapp (400/422), reintentar sin bloque config
      if (!attempt.res.ok && [400, 422].includes(attempt.res.status) && payload.config) {
        const { config: _dropped, ...cleanPayload } = payload;
        attempt = await postHostedLink(cleanPayload);
      }

      if (attempt.res.ok && attempt.linkUrl) {
        return { ok: true, url: String(attempt.linkUrl) };
      }

      const { errMsg, errorType } = parseUnipileError(attempt.res.status, attempt.data);
      console.error(`❌ [Unipile Hosted Auth] Error creando enlace (${provider}): ${errMsg}`);

      // Fallback a checkpoint QR directo (/api/v1/accounts) si Hosted Auth falló y el DSN sí tiene sesión de cliente
      if (provider === "WHATSAPP" && errorType !== "errors/no_client_session" && attempt.res.status !== 503) {
        try {
          const directRes = await fetch(`${dsn}/api/v1/accounts`, {
            method: "POST",
            headers: {
              "X-API-KEY": apiKey,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({ provider: "WHATSAPP" }),
          });
          const directData: any = await directRes.json().catch(() => ({}));
          const qrString =
            directData?.qrCodeString ||
            directData?.checkpoint?.qrCodeString ||
            directData?.checkpoint?.qrcode;
          if ((directRes.ok || directRes.status === 202) && qrString) {
            return {
              ok: true,
              qrCodeString: String(qrString),
              accountId: directData?.account_id ? String(directData.account_id) : undefined,
            };
          }
        } catch {}
      }

      return { ok: false, error: errMsg, errorType, httpStatus: attempt.res.status };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  },

  /**
   * Lista las cuentas actualmente conectadas en Unipile (/api/v1/accounts).
   */
  async listRemoteAccounts(): Promise<{
    ok: boolean;
    accounts: UnipileRemoteAccount[];
    error?: string;
    errorType?: string;
    httpStatus?: number;
  }> {
    if (!this.isConfigured()) {
      return { ok: false, accounts: [], error: "Unipile no configurado." };
    }
    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    try {
      const res = await fetch(`${dsn}/api/v1/accounts`, {
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        return { ok: false, accounts: [], error: errMsg, errorType, httpStatus: res.status };
      }
      const items = Array.isArray(data?.items) ? data.items : [];
      const accounts: UnipileRemoteAccount[] = items
        .filter((it: any) => it && it.id)
        .map((it: any) => ({
          id: String(it.id),
          type: String(it.type || it.provider || "UNKNOWN").toUpperCase(),
          name: it.name ? String(it.name) : undefined,
          status: it.sources?.[0]?.status ? String(it.sources[0].status) : undefined,
        }));
      return { ok: true, accounts };
    } catch (err: any) {
      return { ok: false, accounts: [], error: err.message };
    }
  },

  /**
   * Lista los webhooks configurados actualmente en Unipile (/api/v1/webhooks).
   */
  async listWebhooks(): Promise<{
    ok: boolean;
    webhooks: Array<{
      id: string;
      request_url: string;
      source: string;
      events?: string[];
      hasUnipileAuthHeader?: boolean;
    }>;
    error?: string;
    errorType?: string;
    httpStatus?: number;
  }> {
    if (!this.isConfigured()) {
      return { ok: false, webhooks: [], error: "Unipile no configurado." };
    }
    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    try {
      const res = await fetch(`${dsn}/api/v1/webhooks`, {
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        return { ok: false, webhooks: [], error: errMsg, errorType, httpStatus: res.status };
      }
      const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
      const webhooks = items
        .filter((w: any) => w && (w.id || w.request_url))
        .map((w: any) => {
          const rawHeaders = Array.isArray(w.headers) ? w.headers : [];
          const hasUnipileAuthHeader = rawHeaders.some(
            (hdr: any) => String(hdr?.key || "").trim().toLowerCase() === "unipile-auth" && Boolean(hdr?.value)
          );
          return {
            id: String(w.id || ""),
            request_url: String(w.request_url || w.url || ""),
            source: String(w.source || "unknown"),
            events: Array.isArray(w.events) ? w.events.map(String) : undefined,
            hasUnipileAuthHeader,
          };
        });
      return { ok: true, webhooks };
    } catch (err: any) {
      return { ok: false, webhooks: [], error: err.message };
    }
  },

  /**
   * Garantiza que Unipile tenga registrados los webhooks de mensajería y estado de cuenta.
   */
  async ensureWebhookRegistered(
    webhookUrl: string,
    opts?: { webhookSecret?: string; forceRecreate?: boolean }
  ): Promise<{
    ok: boolean;
    created: string[];
    updated: string[];
    alreadyPresent: string[];
    hasAuthHeaders: boolean;
    error?: string;
    errorType?: string;
    httpStatus?: number;
  }> {
    const webhookSecret = String(opts?.webhookSecret ?? process.env.UNIPILE_WEBHOOK_SECRET ?? "").trim();
    const hasAuthHeaders = Boolean(webhookSecret);
    const existing = await this.listWebhooks();
    if (!existing.ok) {
      return {
        ok: false,
        created: [],
        updated: [],
        alreadyPresent: [],
        hasAuthHeaders,
        error: existing.error,
        errorType: existing.errorType,
        httpStatus: existing.httpStatus,
      };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    const normalizedTarget = webhookUrl.trim().replace(/\/+$/, "");
    const headersSpec: Array<{ key: string; value: string }> = [
      { key: "Content-Type", value: "application/json" },
      ...(webhookSecret ? [{ key: "Unipile-Auth", value: webhookSecret }] : []),
    ];
    const requiredSpecs: Array<{ source: string; payload: Record<string, any> }> = [
      {
        source: "messaging",
        payload: {
          request_url: normalizedTarget,
          source: "messaging",
          events: ["message_received"],
          headers: headersSpec,
        },
      },
      {
        source: "account_status",
        payload: {
          request_url: normalizedTarget,
          source: "account_status",
          headers: headersSpec,
        },
      },
    ];

    const created: string[] = [];
    const updated: string[] = [];
    const alreadyPresent: string[] = [];

    for (const spec of requiredSpecs) {
      const existingMatch = existing.webhooks.find(
        (w) => w.source === spec.source && w.request_url.replace(/\/+$/, "") === normalizedTarget
      );
      if (existingMatch) {
        const needsHeaderUpgrade =
          Boolean(opts?.forceRecreate) ||
          (Boolean(webhookSecret) && !existingMatch.hasUnipileAuthHeader);
        if (!needsHeaderUpgrade) {
          alreadyPresent.push(spec.source);
          continue;
        }
        if (existingMatch.id) {
          await fetch(`${dsn}/api/v1/webhooks/${encodeURIComponent(existingMatch.id)}`, {
            method: "DELETE",
            headers: { "X-API-KEY": apiKey, Accept: "application/json" },
          }).catch(() => {});
        }
      }
      try {
        const res = await fetch(`${dsn}/api/v1/webhooks`, {
          method: "POST",
          headers: {
            "X-API-KEY": apiKey,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(spec.payload),
        });
        if (res.ok) {
          if (existingMatch) updated.push(spec.source);
          else created.push(spec.source);
        } else {
          const d: any = await res.json().catch(() => ({}));
          const { errMsg, errorType } = parseUnipileError(res.status, d);
          return {
            ok: false,
            created,
            updated,
            alreadyPresent,
            hasAuthHeaders,
            error: errMsg,
            errorType,
            httpStatus: res.status,
          };
        }
      } catch (err: any) {
        return { ok: false, created, updated, alreadyPresent, hasAuthHeaders, error: err.message };
      }
    }

    return { ok: true, created, updated, alreadyPresent, hasAuthHeaders };
  },

  /**
   * Elimina una cuenta de Unipile para liberar el slot facturable de cliente.
   */
  async deleteRemoteAccount(accountId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConfigured() || !accountId) {
      return { ok: true };
    }
    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    try {
      const res = await fetch(`${dsn}/api/v1/accounts/${encodeURIComponent(accountId)}`, {
        method: "DELETE",
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      });
      if (res.ok || res.status === 404) {
        return { ok: true };
      }
      const data: any = await res.json().catch(() => ({}));
      return { ok: false, error: data?.message || data?.detail || `HTTP ${res.status}` };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  },

  /**
   * Obtiene el account_id de LinkedIn activo en Unipile (aislado por userId; solo fallback global si allowGlobalFallback=true).
   */
  async getLinkedInAccountId(userId?: number, allowGlobalFallback: boolean = false): Promise<string | null> {
    if (userId) {
      const localLinkedIn = dbService
        .getUserUnipileAccounts(userId)
        .find(a => a.status === "active" && a.provider.toUpperCase() === "LINKEDIN");
      if (localLinkedIn?.accountId) {
        return localLinkedIn.accountId;
      }
      if (!allowGlobalFallback) {
        return null;
      }
    }
    if (process.env.UNIPILE_LINKEDIN_ACCOUNT_ID?.trim()) {
      return process.env.UNIPILE_LINKEDIN_ACCOUNT_ID.trim();
    }
    if (this.isConfigured()) {
      const remote = await this.listRemoteAccounts();
      if (remote.ok) {
        const linkedin = remote.accounts.find(a => a.type === "LINKEDIN");
        if (linkedin?.id) return linkedin.id;
      }
    }
    if (process.env.UNIPILE_ACCOUNT_ID?.trim() && !process.env.UNIPILE_LINKEDIN_ACCOUNT_ID) {
      return process.env.UNIPILE_ACCOUNT_ID.trim();
    }
    return null;
  },

  /**
   * Verifica si hay cuenta del proveedor (WHATSAPP o LINKEDIN) activa en Unipile
   * manteniendo aislamiento multi-tenant por userId y comprobando estado real en /api/v1/accounts.
   */
  async resolveProviderAccountStatus(
    provider: "WHATSAPP" | "LINKEDIN",
    userId?: number
  ): Promise<UnipileAccountStatusResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        stopped: false,
        error: "❌ Unipile no está configurado en el servidor (faltan UNIPILE_DSN / UNIPILE_API_KEY).",
      };
    }

    const provUpper = provider.toUpperCase() as "WHATSAPP" | "LINKEDIN";
    const allowGlobal = isUnipileAdminOrGlobal(userId);
    const envAccountId =
      provUpper === "LINKEDIN"
        ? process.env.UNIPILE_LINKEDIN_ACCOUNT_ID?.trim()
        : process.env.UNIPILE_WHATSAPP_ACCOUNT_ID?.trim();
    let candidateAccountId: string | undefined;

    if (userId) {
      const localAcc = dbService
        .getUserUnipileAccounts(userId)
        .find((a) => a.status === "active" && a.provider.toUpperCase() === provUpper);
      if (localAcc?.accountId) {
        candidateAccountId = localAcc.accountId;
      }
    }
    if (!candidateAccountId && allowGlobal && envAccountId) {
      candidateAccountId = envAccountId;
    }

    const remote = await this.listRemoteAccounts();
    if (!remote.ok) {
      return {
        ok: false,
        stopped: false,
        error: `❌ No se pudo consultar Unipile (/api/v1/accounts): ${remote.error || "error de red"}`,
      };
    }

    const matchesProv = (acc: UnipileRemoteAccount) =>
      provUpper === "WHATSAPP"
        ? /whatsapp/i.test(String(acc.type || ""))
        : String(acc.type || "").toUpperCase() === "LINKEDIN";

    const matched =
      (candidateAccountId ? remote.accounts.find((a) => a.id === candidateAccountId) : undefined) ||
      (allowGlobal ? remote.accounts.find(matchesProv) : undefined);

    const reconnectCmd = provUpper === "WHATSAPP" ? "/whatsapp" : "/whatsapp linkedin";
    const provLabel = provUpper === "WHATSAPP" ? "WhatsApp" : "LinkedIn";

    if (!matched) {
      return {
        ok: false,
        stopped: false,
        accountId: candidateAccountId,
        error: candidateAccountId
          ? `❌ Tu cuenta de ${provLabel} (${candidateAccountId}) no aparece activa en Unipile.`
          : `❌ No tienes ninguna cuenta de ${provLabel} conectada en Unipile. Conéctala con ${reconnectCmd}.`,
      };
    }

    const st = String(matched.status || "OK").trim().toUpperCase();
    const stoppedStates = new Set(["STOPPED", "CREDENTIALS", "ERROR", "DELETED", "DISCONNECTED", "CREATION_FAIL"]);
    if (stoppedStates.has(st) || st.includes("FAIL")) {
      return {
        ok: false,
        stopped: true,
        accountId: matched.id,
        status: st,
        error: `❌ Tu cuenta de ${provLabel} en Unipile está en estado ${st} (detenida/desconectada). Reconéctala con ${reconnectCmd} antes de continuar.`,
      };
    }

    return { ok: true, accountId: matched.id, status: st };
  },

  async resolveLinkedInAccountStatus(userId?: number): Promise<UnipileLinkedInAccountStatusResult> {
    return await this.resolveProviderAccountStatus("LINKEDIN", userId);
  },

  async resolveWhatsAppAccountStatus(userId?: number): Promise<UnipileAccountStatusResult> {
    return await this.resolveProviderAccountStatus("WHATSAPP", userId);
  },

  /**
   * Resuelve teléfonos o identificadores reales de los participantes de un chat Unipile (útil cuando WhatsApp envía @lid).
   */
  async resolveWhatsAppChatPhones(chatId: string, senderId?: string): Promise<string[]> {
    if (!this.isConfigured() || !chatId || chatId.startsWith("sim_")) return [];
    const cacheKey = `${chatId}:${senderId || ""}`;
    const cached = (globalThis as any).__silvaniaWaChatPhonesCache?.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.values;
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    const out = new Set<string>();
    const pushVal = (v: unknown) => {
      const s = String(v || "").trim();
      if (s) out.add(s);
    };

    const endpoints = [
      `${dsn}/api/v1/chats/${encodeURIComponent(chatId)}/attendees`,
      `${dsn}/api/v1/chats/${encodeURIComponent(chatId)}`,
      ...(senderId ? [`${dsn}/api/v1/chat_attendees/${encodeURIComponent(senderId)}`] : []),
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, { headers: { "X-API-KEY": apiKey, Accept: "application/json" } });
        if (!res.ok) continue;
        const data: any = await res.json().catch(() => ({}));
        const records = Array.isArray(data?.items)
          ? data.items
          : Array.isArray(data?.attendees)
            ? data.attendees
            : [data];
        for (const rec of records) {
          if (!rec || typeof rec !== "object") continue;
          if (rec.is_self === true) continue;
          pushVal(rec.provider_id);
          pushVal(rec.attendee_provider_id);
          pushVal(rec.identifier);
          pushVal(rec.public_identifier);
          pushVal(rec.phone);
          pushVal(rec.phone_number);
          pushVal(rec.specifics?.phone_number);
          pushVal(rec.specifics?.phone);
          if (Array.isArray(rec.attendees)) {
            for (const att of rec.attendees) {
              if (!att || att.is_self === true) continue;
              pushVal(att.provider_id);
              pushVal(att.attendee_provider_id);
              pushVal(att.identifier);
              pushVal(att.specifics?.phone_number);
            }
          }
        }
      } catch {}
    }

    const values = Array.from(out);
    if (!(globalThis as any).__silvaniaWaChatPhonesCache) {
      (globalThis as any).__silvaniaWaChatPhonesCache = new Map<string, { values: string[]; expiresAt: number }>();
    }
    (globalThis as any).__silvaniaWaChatPhonesCache.set(cacheKey, {
      values,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return values;
  },

  /**
   * Obtiene los últimos mensajes de un chat de Unipile para dar contexto real del hilo al Setter IA.
   */
  async getChatMessages(chatId: string, limit: number = 6): Promise<Array<{ sender: "me" | "lead"; text: string }>> {
    if (!this.isConfigured() || !chatId || chatId.startsWith("sim_")) return [];

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    try {
      const res = await fetch(`${dsn}/api/v1/chats/${encodeURIComponent(chatId)}/messages?limit=${Math.min(limit, 20)}`, {
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      });
      if (!res.ok) return [];
      const data: any = await res.json().catch(() => ({}));
      const items = Array.isArray(data?.items) ? data.items : [];
      return items
        .map((m: any) => ({
          sender: (m.is_sender ? "me" : "lead") as "me" | "lead",
          text: String(m.text || m.body || "").trim(),
        }))
        .filter((m: any) => m.text.length > 0)
        .reverse();
    } catch (err: any) {
      console.warn(`⚠️ [Unipile] No se pudo cargar historial de chat=${formatSafeOpaqueRef(chatId, "wa")}:`, formatSafeErrorForLog(err));
      return [];
    }
  },

  /**
   * Busca prospectos reales en LinkedIn vía Unipile filtrando conexiones de 2º/3er grado (no conectados aún).
   * Soporta `cursor` de paginación para evitar repetir los mismos perfiles en búsquedas seguidas.
   */
  async searchLinkedInPeople(
    keywords: string,
    limit: number = 15,
    cursor?: string,
    userId?: number
  ): Promise<{ ok: boolean; prospects: UnipileLinkedInProspect[]; nextCursor?: string; error?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, prospects: [], error: "Unipile no está configurado (faltan UNIPILE_DSN / UNIPILE_API_KEY)." };
    }

    const accountId = await this.getLinkedInAccountId(userId, isUnipileAdminOrGlobal(userId));
    if (!accountId) {
      return { ok: false, prospects: [], error: "No hay ninguna cuenta de LinkedIn vinculada en Unipile." };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    const safeLimit = Math.min(Math.max(limit, 1), 25);

    try {
      const cursorParam = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const res = await fetch(`${dsn}/api/v1/linkedin/search?account_id=${encodeURIComponent(accountId)}&limit=${safeLimit}${cursorParam}`, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          api: "classic",
          category: "people",
          keywords,
        }),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = data?.message || data?.detail || `HTTP ${res.status}`;
        return { ok: false, prospects: [], error: errMsg };
      }

      const rawItems = Array.isArray(data?.items) ? data.items : [];
      const prospects: UnipileLinkedInProspect[] = rawItems
        .filter((it: any) => it.id && it.network_distance !== "DISTANCE_1")
        .map((it: any) => ({
          id: String(it.id),
          name: String(it.name || "Profesional"),
          headline: String(it.headline || "Profesional B2B"),
          location: String(it.location || ""),
          profileUrl: String(it.public_profile_url || it.profile_url || ""),
          networkDistance: String(it.network_distance || "DISTANCE_2"),
        }));

      return { ok: true, prospects, nextCursor: data?.cursor ? String(data.cursor) : undefined };
    } catch (err: any) {
      return { ok: false, prospects: [], error: err.message };
    }
  },

  /**
   * Envía una invitación a conectar en LinkedIn con nota personalizada vía Unipile (tras aprobación HITL).
   */
  async sendLinkedInInvite(providerId: string, message: string, userId?: number): Promise<UnipileSendResult> {
    if (!this.isConfigured()) {
      return { ok: true, simulated: true };
    }

    const accountId = await this.getLinkedInAccountId(userId, isUnipileAdminOrGlobal(userId));
    if (!accountId) {
      return { ok: false, simulated: false, error: "No hay cuenta de LinkedIn vinculada en Unipile." };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!;
    // LinkedIn cuentas gratuitas tienen un límite estricto de 200 caracteres en notas de invitación
    const safeNote = message.trim().slice(0, 198);

    try {
      const res = await fetch(`${dsn}/api/v1/users/invite`, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          account_id: accountId,
          provider_id: providerId,
          message: safeNote,
        }),
      });

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = data?.message || data?.detail || `HTTP ${res.status}`;
        console.error(`❌ [Unipile] Error enviando invitación a ${providerId}: ${errMsg}`);
        return { ok: false, simulated: false, error: errMsg, providerResponse: data };
      }

      console.log(`✅ [Unipile] Invitación de LinkedIn enviada a ${providerId}`);
      return { ok: true, simulated: false, providerResponse: data };
    } catch (err: any) {
      return { ok: false, simulated: false, error: err.message };
    }
  },

  /**
   * Lista las invitaciones pendientes recibidas en LinkedIn vía Unipile.
   * Nunca simula respuestas: si Unipile falla o LinkedIn está STOPPED, devuelve error limpio.
   */
  async listLinkedInReceivedInvitations(opts?: {
    userId?: number;
    limit?: number;
    cursor?: string;
  }): Promise<{
    ok: boolean;
    stopped?: boolean;
    invitations: UnipileLinkedInInvitation[];
    nextCursor?: string;
    error?: string;
  }> {
    const acc = await this.resolveLinkedInAccountStatus(opts?.userId);
    if (!acc.ok || !acc.accountId) {
      return { ok: false, stopped: acc.stopped, invitations: [], error: acc.error };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    const safeLimit = Math.min(Math.max(opts?.limit || 20, 1), 100);
    const cursorParam = opts?.cursor ? `&cursor=${encodeURIComponent(opts.cursor)}` : "";

    try {
      const url = `${dsn}/api/v1/users/invite/received?account_id=${encodeURIComponent(acc.accountId)}&limit=${safeLimit}${cursorParam}`;
      const res = await fetch(url, {
        headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        const stopped = /stopped|credentials|disconnected/i.test(`${errMsg} ${errorType || ""}`);
        return { ok: false, stopped, invitations: [], error: `❌ Error Unipile listando invitaciones: ${errMsg}` };
      }

      const rawItems = Array.isArray(data?.items) ? data.items : [];
      const invitations: UnipileLinkedInInvitation[] = rawItems
        .filter((it: any) => it && it.id)
        .map((it: any) => {
          const inv = it.inviter && typeof it.inviter === "object" ? it.inviter : {};
          const publicId = String(inv.inviter_public_identifier || it.inviter_public_identifier || "").trim();
          const providerId = String(
            inv.inviter_id ||
            it.inviter_id ||
            it.provider_id ||
            it.invited_user_id ||
            publicId ||
            ""
          ).trim();
          const profileUrl = String(
            inv.inviter_profile_url ||
            it.profile_url ||
            it.public_profile_url ||
            (publicId ? `https://www.linkedin.com/in/${publicId}` : "")
          ).trim();
          const mutualRaw =
            it.mutuals ??
            it.mutual_connections ??
            inv.mutual_connections ??
            it.specifics?.mutual_connections;
          const mutualCount = typeof mutualRaw === "number" && !isNaN(mutualRaw) ? mutualRaw : undefined;
          return {
            invitationId: String(it.id),
            providerId,
            publicId: publicId || undefined,
            name: String(inv.inviter_name || it.inviter_name || it.name || "Profesional LinkedIn").trim(),
            headline: String(inv.inviter_description || it.inviter_description || it.headline || "").trim(),
            profileUrl,
            invitationText: it.invitation_text ? String(it.invitation_text).trim() : undefined,
            mutualCount,
            sharedSecret: String(it.specifics?.shared_secret || it.shared_secret || "").trim() || undefined,
            receivedAt: it.parsed_datetime || it.date ? String(it.parsed_datetime || it.date) : undefined,
          };
        });

      return {
        ok: true,
        invitations,
        nextCursor: data?.cursor ? String(data.cursor) : undefined,
      };
    } catch (err: any) {
      return { ok: false, invitations: [], error: `❌ Excepción consultando invitaciones Unipile: ${err?.message || err}` };
    }
  },

  /**
   * Acepta una invitación recibida en LinkedIn vía Unipile (`POST /api/v1/users/invite/received/{id}`).
   */
  async acceptLinkedInInvitation(opts: {
    invitationId: string;
    sharedSecret?: string;
    userId?: number;
  }): Promise<{ ok: boolean; stopped?: boolean; error?: string; providerResponse?: any }> {
    const cleanId = String(opts.invitationId || "").trim();
    if (!cleanId) {
      return { ok: false, error: "Falta invitationId para aceptar la invitación." };
    }
    const acc = await this.resolveLinkedInAccountStatus(opts.userId);
    if (!acc.ok || !acc.accountId) {
      return { ok: false, stopped: acc.stopped, error: acc.error };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    const bodyPayload: Record<string, any> = {
      provider: "LINKEDIN",
      action: "accept",
      account_id: acc.accountId,
    };
    if (opts.sharedSecret) {
      bodyPayload.shared_secret = opts.sharedSecret;
    }

    try {
      const res = await fetch(`${dsn}/api/v1/users/invite/received/${encodeURIComponent(cleanId)}`, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(bodyPayload),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        const stopped = /stopped|credentials|disconnected/i.test(`${errMsg} ${errorType || ""}`);
        return { ok: false, stopped, error: `❌ Error aceptando invitación ${cleanId}: ${errMsg}`, providerResponse: data };
      }

      console.log(`✅ [Unipile] Invitación recibida aceptada: ${cleanId}`);
      return { ok: true, providerResponse: data };
    } catch (err: any) {
      return { ok: false, error: `❌ Excepción aceptando invitación ${cleanId}: ${err?.message || err}` };
    }
  },

  /**
   * Comprueba si un `profileId` es ya contacto de 1er grado (`DISTANCE_1` / `is_relationship`).
   */
  async checkLinkedInRelationship(opts: {
    profileId: string;
    userId?: number;
  }): Promise<{ ok: boolean; isContact: boolean; networkDistance?: string; stopped?: boolean; error?: string }> {
    const cleanProfile = String(opts.profileId || "").trim();
    if (!cleanProfile) {
      return { ok: false, isContact: false, error: "Falta profileId." };
    }
    const acc = await this.resolveLinkedInAccountStatus(opts.userId);
    if (!acc.ok || !acc.accountId) {
      return { ok: false, isContact: false, stopped: acc.stopped, error: acc.error };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    try {
      const res = await fetch(
        `${dsn}/api/v1/users/${encodeURIComponent(cleanProfile)}?account_id=${encodeURIComponent(acc.accountId)}`,
        { headers: { "X-API-KEY": apiKey, Accept: "application/json" } }
      );
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg } = parseUnipileError(res.status, data);
        return { ok: false, isContact: false, error: errMsg };
      }
      const dist = String(data?.network_distance || data?.specifics?.network_distance || "").toUpperCase();
      const isContact = dist === "DISTANCE_1" || dist === "FIRST_DEGREE" || data?.is_relationship === true;
      return { ok: true, isContact, networkDistance: dist || undefined };
    } catch (err: any) {
      return { ok: false, isContact: false, error: err?.message || String(err) };
    }
  },

  /**
   * Inicia o envía el primer mensaje directo de LinkedIn vía Unipile (`POST /api/v1/chats`).
   */
  async sendLinkedInDirectMessage(opts: {
    providerId: string;
    text: string;
    userId?: number;
  }): Promise<{ ok: boolean; stopped?: boolean; chatId?: string; error?: string; providerResponse?: any }> {
    const targetId = String(opts.providerId || "").trim();
    const cleanText = String(opts.text || "").trim().slice(0, 520);
    if (!targetId || !cleanText) {
      return { ok: false, error: "Faltan providerId o texto del mensaje." };
    }
    const acc = await this.resolveLinkedInAccountStatus(opts.userId);
    if (!acc.ok || !acc.accountId) {
      return { ok: false, stopped: acc.stopped, error: acc.error };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    try {
      const res = await fetch(`${dsn}/api/v1/chats`, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          account_id: acc.accountId,
          attendees_ids: [targetId],
          text: cleanText,
        }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        const stopped = /stopped|credentials|disconnected/i.test(`${errMsg} ${errorType || ""}`);
        return { ok: false, stopped, error: `❌ Error enviando mensaje a ${targetId}: ${errMsg}`, providerResponse: data };
      }

      const chatId = data?.chat_id || data?.id || data?.object?.id;
      console.log(`✅ [Unipile] Mensaje directo de LinkedIn enviado target=${formatSafeOpaqueRef(targetId, "li")} chat=${formatSafeOpaqueRef(chatId || "-", "chat")}`);
      return { ok: true, chatId: chatId ? String(chatId) : undefined, providerResponse: data };
    } catch (err: any) {
      return { ok: false, error: `❌ Excepción enviando mensaje a ${targetId}: ${err?.message || err}` };
    }
  },

  /**
   * Inicia una nueva conversación en WhatsApp hacia un teléfono móvil vía Unipile (`POST /api/v1/chats`).
   * Acepta teléfono (+346...), enlace wa.me o JID (`<digits>@s.whatsapp.net`).
   */
  async sendWhatsAppNewChat(opts: {
    phone: string;
    text: string;
    userId?: number;
    accountId?: string;
    accountStatusOverride?: UnipileAccountStatusResult;
  }): Promise<{
    ok: boolean;
    simulated?: boolean;
    stopped?: boolean;
    chatId?: string;
    accountId?: string;
    phoneDigits?: string;
    e164?: string;
    jid?: string;
    waMeUrl?: string;
    error?: string;
    providerResponse?: any;
  }> {
    const cleanText = String(opts.text || "").trim().slice(0, 1200);
    if (!cleanText) {
      return { ok: false, error: "Falta el texto del mensaje de WhatsApp." };
    }

    const norm = normalizeWhatsAppPhoneAndJid(opts.phone);
    if (!norm.ok || !norm.jid || !norm.digits) {
      return { ok: false, error: norm.error || "Teléfono inválido para WhatsApp." };
    }

    const acc = opts.accountStatusOverride || (await this.resolveWhatsAppAccountStatus(opts.userId));
    const resolvedAccountId = opts.accountId || acc.accountId;
    if (!acc.ok || !resolvedAccountId) {
      return {
        ok: false,
        stopped: acc.stopped,
        phoneDigits: norm.digits,
        e164: norm.e164,
        jid: norm.jid,
        waMeUrl: norm.waMeUrl,
        error: acc.error || "❌ No hay ninguna cuenta de WhatsApp activa en Unipile.",
      };
    }

    const dsn = this.getDsnUrl();
    const apiKey = process.env.UNIPILE_API_KEY!.trim();
    try {
      let res = await fetch(`${dsn}/api/v1/chats`, {
        method: "POST",
        headers: {
          "X-API-KEY": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          account_id: resolvedAccountId,
          attendees_ids: [norm.jid],
          text: cleanText,
        }),
      });

      if (!res.ok && [400, 415].includes(res.status)) {
        const form = new FormData();
        form.append("account_id", resolvedAccountId);
        form.append("attendees_ids", norm.jid);
        form.append("text", cleanText);
        res = await fetch(`${dsn}/api/v1/chats`, {
          method: "POST",
          headers: {
            "X-API-KEY": apiKey,
            Accept: "application/json",
          },
          body: form,
        });
      }

      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const { errMsg, errorType } = parseUnipileError(res.status, data);
        const stopped = /stopped|credentials|disconnected/i.test(`${errMsg} ${errorType || ""}`);
        return {
          ok: false,
          stopped,
          phoneDigits: norm.digits,
          e164: norm.e164,
          jid: norm.jid,
          waMeUrl: norm.waMeUrl,
          error: `❌ Error enviando WhatsApp a ${norm.e164}: ${errMsg}`,
          providerResponse: data,
        };
      }

      const chatId = data?.chat_id || data?.id || data?.object?.id || data?.object?.chat_id;
      console.log(`✅ [Unipile] Nuevo chat WhatsApp iniciado chat=${formatSafeOpaqueRef(chatId || "-", "wa")} account=${formatSafeOpaqueRef(resolvedAccountId, "acc")}`);
      return {
        ok: true,
        simulated: false,
        chatId: chatId ? String(chatId) : undefined,
        accountId: resolvedAccountId,
        phoneDigits: norm.digits,
        e164: norm.e164,
        jid: norm.jid,
        waMeUrl: norm.waMeUrl,
        providerResponse: data,
      };
    } catch (err: any) {
      return {
        ok: false,
        phoneDigits: norm.digits,
        e164: norm.e164,
        jid: norm.jid,
        waMeUrl: norm.waMeUrl,
        error: `❌ Excepción enviando WhatsApp a ${norm.e164}: ${err?.message || err}`,
      };
    }
  },
};

