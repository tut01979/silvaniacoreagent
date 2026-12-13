import fs from "fs";
import path from "path";
import crypto from "crypto";
import { google } from "googleapis";
import { getGoogleAuthForUser } from "./googleAuth.js";
import { generateGmailLink, generateGmailSearchLink } from "../services/linkGenerator.js";
import { formatEmailLink, formatWebLink } from "../services/linkFormatter.js";
import { getLastGeneratedDocumentForUser } from "./documents.js";

const SEP = "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━";

// Helper: Decodificar cuerpo de email desde base64url
function decodeEmailBody(data: string): string {
  try {
    return Buffer.from(data, "base64url").toString("utf-8");
  } catch {
    return "";
  }
}

// Helper: Extraer cuerpo del email (prioriza text/plain)
function extractEmailBody(payload: any): string {
  if (payload.body?.data && payload.mimeType === "text/plain") {
    return decodeEmailBody(payload.body.data);
  }

  if (payload.body?.data && payload.mimeType === "text/html") {
    const html = decodeEmailBody(payload.body.data);
    return htmlToPlainText(html);
  }

  if (payload.parts) {
    // Primero buscar text/plain
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body?.data) {
        return decodeEmailBody(part.body.data);
      }
    }
    // Si no hay text/plain, usar text/html
    for (const part of payload.parts) {
      if (part.mimeType === "text/html" && part.body?.data) {
        const html = decodeEmailBody(part.body.data);
        return htmlToPlainText(html);
      }
      if (part.parts) {
        const nested = extractEmailBody(part);
        if (nested) return nested;
      }
    }
  }

  return "";
}

// Helper: Convertir HTML a texto plano
function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function getTodayQueryDate(): string {
  const now = new Date();
  const madridTime = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Madrid" }));
  const YYYY = madridTime.getFullYear();
  const MM = String(madridTime.getMonth() + 1).padStart(2, "0");
  const DD = String(madridTime.getDate()).padStart(2, "0");
  return `${YYYY}/${MM}/${DD}`;
}

function isTodayRequestQuery(query: string): boolean {
  const q = query.toLowerCase().trim();
  
  if (!q || q === "in:inbox -label:sent" || q === "in:inbox") {
    return false;
  }

  // Comprobación de si pide específicamente correos de hoy / el día actual
  const regexes = [
    /\bhoy\b/,
    /\btoday\b/,
    /del d[íi]a/,
    /d[íi]a actual/,
    /correo(s)? de hoy/,
    /mensaje(s)? de hoy/,
    /mail(s)? de hoy/,
    /email(s)? de hoy/
  ];

  return regexes.some(regex => regex.test(q));
}

export function formatGmailList(messages: any[], query?: string): string {
  const isSentQuery = /\bin:sent\b|\bfrom:me\b/i.test(query || "");
  if (messages.length === 0) {
    return isSentQuery
      ? "📭 **No se encontraron correos enviados** con esa consulta."
      : "📭 **Bandeja de entrada vacía.** No se han encontrado mensajes recientes.";
  }
  
  let output = `${isSentQuery ? "📤 **CORREOS ENVIADOS (GMAIL)**" : "📬 **CENTRO DE MENSAJERÍA GMAIL**"}\n${SEP}\n\n`;
  messages.forEach((m: any) => {
    const from = m.from || "Desconocido";
    const to = m.to || "";
    const subject = m.subject || "(Sin asunto)";
    const date = m.date || "";
    const hasValidId = m.id && typeof m.id === "string" && m.id !== "N/A" && /^[a-zA-Z0-9_-]{8,65}$/.test(m.id);
    const labels = (m.labels || []).join(", ");
    const mailboxHash = isSentQuery || (m.labels || []).includes("SENT") ? "sent" : "inbox";
    
    output += `📧 **${subject}**\n`;
    if (hasValidId) {
      output += `> 🆔 ID: \`${m.id}\` | 🌐 Enlace: https://mail.google.com/mail/u/0/#${mailboxHash}/${m.id}\n`;
    } else {
      output += `> ⚠️ [Enlace no disponible — no devuelto por la herramienta]\n`;
    }
    if (isSentQuery && to) {
      output += `📩 Para: ${to}\n`;
    } else {
      output += `👤 Remitente: ${from}\n`;
      if (to) output += `📩 Para: ${to}\n`;
    }
    if (date) {
      output += `📅 ${date}  |  🏷️ ${labels}\n\n`;
    } else {
      output += `🏷️ ${labels}\n\n`;
    }
  });
  
  const queryLink = generateGmailSearchLink(query);
  output += `${SEP}\n🔗 Navegación Directa:\n${queryLink}`;
  return output.trim();
}

export function normalizeGmailSearchQuery(rawQuery: string): string {
  const q = String(rawQuery || "").trim();
  if (/^(?:enviados?|correos?\s+enviados?|[uú]ltimos?\s+enviados?|sent|label:sent)$/i.test(q)) {
    return "in:sent";
  }
  if (/^(?:recibidos?|bandeja\s+de\s+entrada|inbox)$/i.test(q)) {
    return "in:inbox";
  }
  return q;
}

export async function gmailSearch(userId: number, query: string, count?: number): Promise<string> {
  try {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const gmail = google.gmail({ version: "v1", auth });
    
    let activeQuery = normalizeGmailSearchQuery(query);
    const isToday = isTodayRequestQuery(activeQuery);
    if (isToday) {
      activeQuery = `in:inbox after:${getTodayQueryDate()}`;
    }

    // Limitar a 10-15 resultados por defecto (15) para consultas de hoy, o 30 por defecto general
    let limitCount = count;
    if (limitCount === undefined || limitCount === 30) {
      limitCount = isToday ? 15 : 30;
    }
    
    const res = await gmail.users.messages.list({
      userId: "me",
      q: activeQuery,
      maxResults: limitCount,
    });

    const messagesList = res.data.messages || [];
    const formattedMessages: any[] = [];

    for (const msg of messagesList) {
      const details = await gmail.users.messages.get({
        userId: "me",
        id: msg.id!,
        format: "metadata",
        metadataHeaders: ["Subject", "From", "To", "Date"],
      });

      const headers = details.data.payload?.headers || [];
      const subject = headers.find(h => h.name === "Subject")?.value || "(Sin asunto)";
      const from = headers.find(h => h.name === "From")?.value || "Desconocido";
      const to = headers.find(h => h.name === "To")?.value || "";
      const dateRaw = headers.find(h => h.name === "Date")?.value || "";
      
      let dateStr = dateRaw;
      try {
        const d = new Date(dateRaw);
        if (!isNaN(d.getTime())) {
          dateStr = d.toLocaleString("es-ES", { timeZone: "Europe/Madrid" });
        }
      } catch {}

      formattedMessages.push({
        id: msg.id,
        subject,
        from,
        to,
        date: dateStr,
        dateParsed: new Date(dateRaw),
        labels: details.data.labelIds || []
      });
    }

    // Ordenar de más nuevo a más viejo
    formattedMessages.sort((a, b) => {
      const timeA = isNaN(a.dateParsed.getTime()) ? 0 : a.dateParsed.getTime();
      const timeB = isNaN(b.dateParsed.getTime()) ? 0 : b.dateParsed.getTime();
      return timeB - timeA;
    });

    return formatGmailList(formattedMessages, activeQuery);
  } catch (error: any) {
    const errorMsg = error.message || "";
    const lower = errorMsg.toLowerCase();

    if (
      lower.includes("insufficient") ||
      lower.includes("scope") ||
      lower.includes("permission") ||
      lower.includes("403")
    ) {
      return (
        "⚠️ **Permisos de Gmail limitados:** Tu cuenta de Google vinculada tiene permisos de solo envío (`gmail.send`) en producción para proteger tu privacidad. No tengo permisos para leer o listar los correos de tu bandeja de entrada.\n\n" +
        "✉️ Si lo deseas, puedes pedirme que **redacte y envíe un correo** nuevo, o consultar tus correos directamente en [Gmail](https://mail.google.com/mail/u/0/#inbox)."
      );
    }

    if (
      lower.includes("invalid_grant") ||
      lower.includes("unauthorized_client") ||
      lower.includes("expiró") ||
      lower.includes("revocada")
    ) {
      return "❌ Tu sesión de Google expiró o fue revocada. Usa el comando /auth para volver a conectar tu cuenta.";
    }

    const queryLink = generateGmailSearchLink(query);
    return `❌ Error buscando emails: ${error.message}\n\n🔗 **Navegación Directa:** [Intentar búsqueda manual en Gmail](${queryLink})`;
  }
}

export async function gmailList(
  userId: number,
  count?: number,
  folder: "inbox" | "sent" | "all" = "inbox",
  query?: string
): Promise<string> {
  const cleanFolder = String(folder || "inbox").toLowerCase();
  const effectiveQuery =
    query && query.trim()
      ? query.trim()
      : cleanFolder === "sent"
        ? "in:sent"
        : cleanFolder === "all"
          ? "-in:trash"
          : "in:inbox";
  const limitCount = (count === undefined || count === 30) ? 15 : count;
  return await gmailSearch(userId, effectiveQuery, limitCount);
}

export async function gmailThread(userId: number, threadId: string): Promise<string> {
  try {
    const auth = await getGoogleAuthForUser(userId);
    if (!auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const gmail = google.gmail({ version: "v1", auth });
    
    // Obtener detalles del mensaje
    let payload: any;
    let snippet = "";
    try {
      const msg = await gmail.users.messages.get({
        userId: "me",
        id: threadId,
        format: "full"
      });
      payload = msg.data.payload;
      snippet = msg.data.snippet || "";
    } catch {
      // Fallback a hilo si el ID no es de mensaje directo sino de hilo
      const thread = await gmail.users.threads.get({
        userId: "me",
        id: threadId,
        format: "full"
      });
      const lastMsg = thread.data.messages?.[thread.data.messages.length - 1];
      payload = lastMsg?.payload;
      snippet = lastMsg?.snippet || "";
    }

    const headers = payload?.headers || [];
    const subject = headers.find((h: any) => h.name === "Subject")?.value || "(Sin asunto)";
    const from = headers.find((h: any) => h.name === "From")?.value || "Desconocido";
    const date = headers.find((h: any) => h.name === "Date")?.value || "";

    const emailLink = generateGmailLink(threadId);
    const body = extractEmailBody(payload) || snippet || "(Sin contenido)";

    let finalOutput = `📜 **DETALLE DEL CORREO**\n${SEP}\n`;
    finalOutput += `${formatEmailLink(subject, emailLink)}\n`;
    finalOutput += `> 👤 De: ${from}\n`;
    finalOutput += `> 📅 Fecha: ${date}\n`;
    finalOutput += `${SEP}\n\n`;
    finalOutput += body;
    finalOutput += `\n\n💡 *Para responder a este correo, pídeme que redacte una respuesta indicando el destinatario y el asunto.*`;
    return finalOutput.trim();
  } catch (error: any) {
    const lower = (error.message || "").toLowerCase();
    if (
      lower.includes("insufficient") ||
      lower.includes("scope") ||
      lower.includes("permission") ||
      lower.includes("403")
    ) {
      return "⚠️ **Permisos de Gmail limitados:** Tu cuenta tiene permisos de solo envío (`gmail.send`). No tengo autorización para leer el contenido de este correo.";
    }
    return `❌ Error leyendo el correo: ${error.message}`;
  }
}

const MAX_GMAIL_ATTACHMENT_BYTES = 18 * 1024 * 1024;

const GOOGLE_EXPORT_PDF_MIMES = new Set([
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.presentation",
]);

export interface GmailAttachmentData {
  fileName: string;
  mimeType: string;
  content: Buffer;
}

export interface GmailSendOptions {
  attachmentDriveId?: string;
  attachmentPath?: string;
  attachmentName?: string;
  attachLastDocument?: boolean;
  driveClientOverride?: any;
  gmailClientOverride?: any;
}

function encodeRfc2047(text: string): string {
  const clean = String(text || "").replace(/[\r\n]+/g, " ").trim();
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function wrapBase64(b64: string, lineLength = 76): string {
  if (!b64) return "";
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += lineLength) {
    chunks.push(b64.slice(i, i + lineLength));
  }
  return chunks.join("\r\n");
}

function guessMimeTypeFromFileName(fileName: string): string {
  const ext = path.extname(fileName || "").toLowerCase();
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".csv":
      return "text/csv";
    case ".md":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".mp4":
      return "video/mp4";
    default:
      return "application/octet-stream";
  }
}

export function extractDriveIdFromReference(raw?: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  const urlMatch = trimmed.match(/\/(?:file|spreadsheets|document|presentation)\/d\/([A-Za-z0-9_-]{15,})/);
  if (urlMatch?.[1]) return urlMatch[1];
  const paramMatch = trimmed.match(/[?&]id=([A-Za-z0-9_-]{15,})/);
  if (paramMatch?.[1]) return paramMatch[1];
  return trimmed;
}

function sanitizeHeaderValue(value: string): string {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function sanitizeAttachmentFileName(name: string): string {
  const cleaned = sanitizeHeaderValue(name).replace(/["\\/]+/g, "_");
  return cleaned || "adjunto.pdf";
}

function ensureExtension(fileName: string, extWithDot: string): string {
  const trimmed = sanitizeAttachmentFileName(fileName);
  if (trimmed.toLowerCase().endsWith(extWithDot.toLowerCase())) {
    return trimmed;
  }
  const base = path.parse(trimmed).name || trimmed;
  return `${base}${extWithDot}`;
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "string") return Buffer.from(data, "utf8");
  return Buffer.alloc(0);
}

/**
 * Construye un mensaje MIME RFC 2822/2045 válido, con soporte multipart/mixed para adjuntos binarios.
 */
export function buildRawMimeEmail(
  to: string,
  subject: string,
  body: string,
  attachment?: GmailAttachmentData | null
): string {
  const cleanTo = sanitizeHeaderValue(to);
  const cleanSubject = sanitizeHeaderValue(subject || "Sin asunto");
  const bodyB64 = wrapBase64(Buffer.from(body || "", "utf8").toString("base64"));

  if (!attachment) {
    return [
      `To: ${cleanTo}`,
      `Subject: ${encodeRfc2047(cleanSubject)}`,
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      bodyB64,
    ].join("\r\n");
  }

  const boundary = `----=_Silvania_${crypto.randomBytes(12).toString("hex")}`;
  const safeName = sanitizeAttachmentFileName(attachment.fileName);
  const headerFileName = /^[\x20-\x7E]+$/.test(safeName) ? safeName : encodeRfc2047(safeName);
  const cleanMime = sanitizeHeaderValue(attachment.mimeType || "application/octet-stream") || "application/octet-stream";
  const attB64 = wrapBase64(attachment.content.toString("base64"));

  return [
    `To: ${cleanTo}`,
    `Subject: ${encodeRfc2047(cleanSubject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    bodyB64,
    "",
    `--${boundary}`,
    `Content-Type: ${cleanMime}; name="${headerFileName}"`,
    `Content-Disposition: attachment; filename="${headerFileName}"`,
    "Content-Transfer-Encoding: base64",
    "",
    attB64,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function resolveDriveAttachment(
  drive: any,
  rawDriveRef: string,
  explicitName?: string
): Promise<{ ok: true; attachment: GmailAttachmentData } | { ok: false; error: string }> {
  const fileId = extractDriveIdFromReference(rawDriveRef);
  if (!fileId) {
    return { ok: false, error: "ID de archivo de Google Drive vacío o inválido." };
  }

  try {
    const metaRes = await drive.files.get({
      fileId,
      fields: "id, name, mimeType, size",
      supportsAllDrives: true,
    });
    const meta = metaRes?.data || {};
    const driveName = String(meta.name || "documento");
    const driveMime = String(meta.mimeType || "application/octet-stream");

    if (GOOGLE_EXPORT_PDF_MIMES.has(driveMime)) {
      const exportRes = await drive.files.export(
        { fileId, mimeType: "application/pdf" },
        { responseType: "arraybuffer" }
      );
      const content = toBuffer(exportRes?.data);
      if (content.length === 0) {
        return { ok: false, error: `La exportación a PDF del archivo ${driveName} devolvió 0 bytes.` };
      }
      if (content.length > MAX_GMAIL_ATTACHMENT_BYTES) {
        return { ok: false, error: `El PDF exportado (${Math.round(content.length / 1024 / 1024)} MB) supera el límite de 18 MB.` };
      }
      return {
        ok: true,
        attachment: {
          fileName: ensureExtension(explicitName || driveName, ".pdf"),
          mimeType: "application/pdf",
          content,
        },
      };
    }

    const declaredSize = Number(meta.size || 0);
    if (declaredSize > MAX_GMAIL_ATTACHMENT_BYTES) {
      return { ok: false, error: `El archivo "${driveName}" supera el límite de 18 MB para adjuntos en Gmail.` };
    }

    const mediaRes = await drive.files.get(
      { fileId, alt: "media", supportsAllDrives: true },
      { responseType: "arraybuffer" }
    );
    const content = toBuffer(mediaRes?.data);
    if (content.length === 0) {
      return { ok: false, error: `El archivo "${driveName}" en Drive está vacío (0 bytes).` };
    }
    if (content.length > MAX_GMAIL_ATTACHMENT_BYTES) {
      return { ok: false, error: `El archivo "${driveName}" supera el límite de 18 MB para adjuntos en Gmail.` };
    }

    const finalName = sanitizeAttachmentFileName(explicitName || driveName);
    const finalMime =
      driveMime && driveMime !== "application/octet-stream"
        ? driveMime
        : guessMimeTypeFromFileName(finalName);

    return {
      ok: true,
      attachment: {
        fileName: finalName,
        mimeType: finalMime,
        content,
      },
    };
  } catch (err: any) {
    return {
      ok: false,
      error: `No se pudo descargar de Google Drive (${fileId}): ${err?.message || "error desconocido"}`,
    };
  }
}

async function resolveGmailAttachment(
  userId: number,
  opts: GmailSendOptions | undefined,
  auth: any
): Promise<
  | { requested: false; ok: true; attachment: null }
  | { requested: true; ok: true; attachment: GmailAttachmentData }
  | { requested: true; ok: false; error: string }
> {
  const hasDriveId = Boolean(opts?.attachmentDriveId?.trim());
  const hasPath = Boolean(opts?.attachmentPath?.trim());
  const wantsLastDoc = Boolean(opts?.attachLastDocument);

  if (!hasDriveId && !hasPath && !wantsLastDoc) {
    return { requested: false, ok: true, attachment: null };
  }

  const errors: string[] = [];

  // 1. Ruta local explícita (si aún existe en disco)
  if (hasPath) {
    const filePath = path.resolve(opts!.attachmentPath!.trim());
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_GMAIL_ATTACHMENT_BYTES) {
        return {
          requested: true,
          ok: false,
          error: `El archivo local supera el límite máximo de 18 MB.`,
        };
      }
      const content = fs.readFileSync(filePath);
      if (content.length > 0) {
        const fileName = sanitizeAttachmentFileName(opts?.attachmentName || path.basename(filePath));
        return {
          requested: true,
          ok: true,
          attachment: {
            fileName,
            mimeType: guessMimeTypeFromFileName(fileName),
            content,
          },
        };
      }
    }
    errors.push(`Archivo local no disponible en disco (${path.basename(filePath)}).`);
  }

  // 2. ID explícito de Google Drive (usando RAM si coincide con el último generado en local, o descarga/exportación desde Drive)
  let fallbackDriveId = opts?.attachmentDriveId?.trim() || "";
  if (fallbackDriveId) {
    const cleanRequestedId = extractDriveIdFromReference(fallbackDriveId);
    const cached = !opts?.driveClientOverride ? getLastGeneratedDocumentForUser(userId) : null;
    if (cached && cached.driveFileId && cached.driveFileId === cleanRequestedId && cached.buffer?.length > 0) {
      if (cached.buffer.length <= MAX_GMAIL_ATTACHMENT_BYTES) {
        return {
          requested: true,
          ok: true,
          attachment: {
            fileName: sanitizeAttachmentFileName(opts?.attachmentName || cached.fileName),
            mimeType: cached.mimeType || guessMimeTypeFromFileName(cached.fileName),
            content: cached.buffer,
          },
        };
      }
    }

    const drive = opts?.driveClientOverride || google.drive({ version: "v3", auth: auth ?? undefined });
    const res = await resolveDriveAttachment(drive, fallbackDriveId, opts?.attachmentName);
    if (res.ok) {
      return { requested: true, ok: true, attachment: res.attachment };
    }
    errors.push(res.error);
  }

  // 3. Último documento generado en esta sesión (caché en memoria + fallback a su driveFileId)
  if (wantsLastDoc) {
    const cached = getLastGeneratedDocumentForUser(userId);
    if (cached) {
      if (cached.buffer && cached.buffer.length > 0) {
        if (cached.buffer.length > MAX_GMAIL_ATTACHMENT_BYTES) {
          return {
            requested: true,
            ok: false,
            error: `El último documento generado (${cached.fileName}) supera los 18 MB.`,
          };
        }
        return {
          requested: true,
          ok: true,
          attachment: {
            fileName: sanitizeAttachmentFileName(opts?.attachmentName || cached.fileName),
            mimeType: cached.mimeType || guessMimeTypeFromFileName(cached.fileName),
            content: cached.buffer,
          },
        };
      }
      if (cached.driveFileId && !fallbackDriveId) {
        const drive = opts?.driveClientOverride || google.drive({ version: "v3", auth: auth ?? undefined });
        const res = await resolveDriveAttachment(drive, cached.driveFileId, opts?.attachmentName || cached.fileName);
        if (res.ok) {
          return { requested: true, ok: true, attachment: res.attachment };
        }
        errors.push(res.error);
      }
    } else {
      errors.push("No hay ningún documento generado recientemente en caché para adjuntar.");
    }
  }

  return {
    requested: true,
    ok: false,
    error: errors.join(" | ") || "No se pudo resolver el archivo adjunto.",
  };
}

export async function gmailSend(
  userId: number,
  to: string,
  subject: string,
  body: string,
  opts?: GmailSendOptions
): Promise<string> {
  try {
    const needsGoogleAuth =
      !opts?.gmailClientOverride || (Boolean(opts?.attachmentDriveId) && !opts?.driveClientOverride);
    const auth = needsGoogleAuth ? await getGoogleAuthForUser(userId) : undefined;
    if (needsGoogleAuth && !auth) {
      return "❌ No has vinculado tu cuenta de Google. Usa el comando /auth para conectarla.";
    }

    const resolved = await resolveGmailAttachment(userId, opts, auth);
    if (resolved.requested && !resolved.ok) {
      return (
        `❌ No se pudo adjuntar el archivo solicitado (${resolved.error}). ` +
        `El correo NO fue enviado para evitar enviarlo sin adjunto.\n\nATTACHMENT_SENT=NONE`
      );
    }

    const gmail = opts?.gmailClientOverride || google.gmail({ version: "v1", auth: auth ?? undefined });
    const message = buildRawMimeEmail(to, subject, body, resolved.attachment);

    const raw = Buffer.from(message, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const result = await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw },
    });

    const id = result.data.threadId || result.data.id || "";
    const webLink = id ? generateGmailLink(id) : "https://mail.google.com/mail/u/0/#inbox";
    const cleanSubject = (subject || "Correo enviado").replace(/[\[\]\r\n]+/g, " ").trim();
    const fullMarkdown = `[${cleanSubject}](${webLink})`;
    const linkStr = id
      ? `\n\nGMAIL_MARKDOWN=${fullMarkdown}\n${fullMarkdown}\n> 🆔 **Message ID:** \`${id}\`\n> 🔗 **Enlace directo:** ${fullMarkdown}`
      : `\n\nGMAIL_MARKDOWN=${fullMarkdown}\n> 🔗 **Enlace directo:** ${fullMarkdown}`;

    const attMarker = resolved.attachment ? `ATTACHMENT_SENT=${resolved.attachment.fileName}` : "ATTACHMENT_SENT=NONE";
    const attLine = resolved.attachment
      ? `\n> 📎 **Adjunto enviado realmente:** ${resolved.attachment.fileName} (${Math.max(1, Math.round(resolved.attachment.content.length / 1024))} KB)`
      : `\n> 📎 **Adjunto:** Ninguno (solo texto)`;
    const attRule = resolved.attachment
      ? `\n⚠️ ADJUNTO VERIFICADO: El archivo \`${resolved.attachment.fileName}\` SÍ fue adjuntado en el correo.`
      : `\n⚠️ REGLA CRÍTICA: Este envío NO lleva archivo adjunto (ATTACHMENT_SENT=NONE). PROHIBIDO decir al usuario que se adjuntó un PDF o archivo.`;

    return `✅ **Email enviado correctamente**\n\n> 👤 **Para:** ${to}\n> 📌 **Asunto:** ${cleanSubject}${attLine}${linkStr}\n\n${attMarker}${attRule}\n\n⚠️ OBLIGATORIO: En tu respuesta al usuario incluye SIEMPRE en una línea el Markdown completo: ${fullMarkdown} (prohibido dejar solo "Abrir" o el título sin URL).`;
  } catch (error: any) {
    return `❌ Error enviando email: ${error.message}\n\nATTACHMENT_SENT=NONE`;
  }
}
