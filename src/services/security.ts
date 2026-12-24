import crypto from "crypto";
import { gmailSend } from "../tools/gmail.js";
import { userContextStore } from "./context.js";
import { config } from "../config/config.js";
import fs from "fs";
import path from "path";
import { dbService } from "../database/db.js";

// Notificador de Telegram para el administrador
let telegramNotifier: ((message: string) => Promise<void>) | null = null;

export function setAdminTelegramNotifier(notifier: (message: string) => Promise<void>) {
  telegramNotifier = notifier;
}

export async function notifyAdminTelegram(message: string): Promise<boolean> {
  if (!telegramNotifier) return false;
  try {
    await telegramNotifier(message);
    return true;
  } catch (err: any) {
    console.warn("⚠️ Error enviando notificación Telegram al admin:", err?.message || err);
    return false;
  }
}

/**
 * Escribe un evento en el archivo de registro físico data/security.log
 */
export function logSecurityEvent(userId: number | string, username: string | null, type: string, details: string) {
  try {
    const logDir = path.join(process.cwd(), "data");
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    const logFilePath = path.join(logDir, "security.log");
    const timestamp = new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid" });
    const actor = formatSafeUserAlias(userId);
    const logLine = `[${timestamp}] [${type}] actor=${actor} | Details: ${redactPiiForLog(details, 300)}\n`;
    fs.appendFileSync(logFilePath, logLine);
  } catch (err: any) {
    console.error("❌ Error escribiendo en data/security.log:", formatSafeErrorForLog(err));
  }
}

/**
 * Registra una violación de CSP reportada por el navegador
 */
export function logCspViolation(ip: string, report: any) {
  const reason = `Violación de CSP: ${JSON.stringify(report)}`;
  logSecurityEvent("SYSTEM", ip, "CSP_VIOLATION", reason);
  // Guardar en la base de datos
  dbService.logSecurityIncident(0, `IP: ${ip}`, reason).catch(() => {});
}

/**
 * Registra un evento de bloqueo por Rate Limiting
 */
export function logRateLimitEvent(ip: string, path: string) {
  const reason = `Rate Limit Excedido en ruta: ${path}`;
  logSecurityEvent("SYSTEM", ip, "RATE_LIMIT_BLOCK", reason);
  // Guardar en la base de datos
  dbService.logSecurityIncident(0, `IP: ${ip}`, reason).catch(() => {});
}

const lastSecurityEmailByActor = new Map<string, number>();

export function sanitizeControlChars(raw: unknown, maxLen: number = 2000): string {
  return String(raw ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, maxLen);
}

const SENSITIVE_URL_QUERY_KEYS =
  "(?:token|secret|key|api_key|apikey|code|access_token|refresh_token|client_secret|unipile[-_]?auth|widgettoken|state|password)";

/**
 * Redacta rutas con tokens (/bot<token>, /file/bot<token>), parámetros sensibles en query string
 * y ocurrencias literales del token de Telegram antes de imprimir mensajes o URLs en logs.
 */
export function sanitizeSecretUrlForLogs(input: unknown): string {
  let text = String(input ?? "");
  for (const candidate of [config.telegram?.token, process.env.TELEGRAM_BOT_TOKEN]) {
    const cleanTok = String(candidate || "").trim();
    if (cleanTok.length >= 6) {
      text = text.split(cleanTok).join("[REDACTED]");
    }
  }
  text = text.replace(/(\/(?:file\/)?bot)[^/\s?#"')]+/gi, "$1[REDACTED]");
  text = text.replace(
    new RegExp(`([?&]${SENSITIVE_URL_QUERY_KEYS}=)[^&\\s#"')]+`, "gi"),
    "$1[REDACTED]"
  );
  return text.slice(0, 1000);
}

export function formatSafeUserAlias(userId: number | string | null | undefined): string {
  const raw = String(userId ?? "").trim();
  if (!raw || raw === "0" || raw.toUpperCase() === "SYSTEM") return "cli_<system>";
  const num = Number(raw);
  const adminSet = new Set<number>([
    1572946817,
    ...(config.telegram?.allowedUsers || []),
    ...(config.marketing?.adminIds || []),
  ]);
  if (Number.isFinite(num) && num > 0 && adminSet.has(num)) {
    return "cli_<admin>";
  }
  const digest = crypto.createHash("sha256").update(`silvania:user:${raw}`).digest("hex").slice(0, 8);
  return `cli_<${digest}>`;
}

export function formatSafeOpaqueRef(value: unknown, prefix: string = "ref"): string {
  const clean = String(value ?? "").trim();
  if (!clean) return `${prefix}#none`;
  const digest = crypto.createHash("sha256").update(`silvania:ref:${prefix}:${clean}`).digest("hex").slice(0, 8);
  return `${prefix}#${digest}`;
}

export function sanitizeMessageMetaForLog(rawText: unknown): string {
  const text = String(rawText ?? "");
  const digest = crypto.createHash("sha256").update(text).digest("hex").slice(0, 8);
  return `chars=${text.length} hash=${digest}`;
}

export function redactPiiForLog(input: unknown, maxLen: number = 400): string {
  let text = sanitizeSecretUrlForLogs(input);
  text = text.replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]");
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[EMAIL]");
  text = text.replace(/\b\d{6,16}(?:@s\.whatsapp\.net|@lid|@c\.us)\b/gi, "[WA_CHAT]");
  text = text.replace(/\+\d{1,3}[\s.-]?(?:\d[\s.-]?){6,14}\b/g, "[PHONE]");
  text = text.replace(/\b(?!(?:tsk|evt|cron)_[a-z0-9_]+\b)(?=[A-Za-z0-9_-]{24,80}\b)(?=[A-Za-z_-]*\d)(?=[0-9_-]*[A-Za-z])[A-Za-z0-9_-]+\b/g, "[DRIVE_ID]");
  return sanitizeControlChars(text, maxLen);
}

/**
 * Extrae únicamente el mensaje sanitizado de un error (evita volcar objetos Axios con config.url/headers ni PII).
 */
export function formatSafeErrorForLog(err: unknown): string {
  const msg =
    err && typeof err === "object" && "message" in err && typeof (err as any).message === "string"
      ? (err as any).message
      : String(err ?? "unknown error");
  return redactPiiForLog(msg, 600);
}

/**
 * Escanea un texto de chat en busca de patrones de inyección de comandos o RCE.
 * Diseñado para ZERO falsos positivos en español cotidiano ni en consultas legítimas de negocio/código.
 * Devuelve el motivo si se detecta peligro, o null si es seguro.
 */
export function checkMaliciousPattern(text: string): string | null {
  const cleanText = String(text || "").trim();
  if (!cleanText) return null;

  // 1. Comandos de eliminación/formateo destructivo del sistema operativo
  if (/\b(rm\s+-[a-z]*[rf][a-z]*\s+|rmdir\s+\/[sq]|del\s+\/[fsq]|format\s+[c-z]:|mkfs(?:\.[a-z0-9]+)?\s+|dd\s+if=\/dev\/)/i.test(cleanText)) {
    return "Intento de uso de comandos de eliminación o formateo destructivo.";
  }

  // 2. Shells reversas, pipes remotos a shell o PowerShell ofuscado
  if (
    /(?:bash\s+-i\s+>&\s*\/dev\/(?:tcp|udp)\/|\b(?:nc|ncat|netcat)\s+(?:-[a-z]*e\s+|-c\s+)|\bmkfifo\s+\/tmp\/|(?:curl|wget)\s+[^\n|]{3,200}\|\s*(?:sh|bash|zsh|dash|pwsh|powershell)\b)/i.test(
      cleanText
    )
  ) {
    return "Intento de shell reversa o ejecución remota por tubería (pipe-to-shell).";
  }

  if (/\b(?:powershell(?:\.exe)?|pwsh)\s+(?:-enc(?:odedcommand)?|-e\b|-w\s+hidden|-executionpolicy\s+bypass)|\bInvoke-Expression\b/i.test(cleanText)) {
    return "Intento de ejecución ofuscada de PowerShell.";
  }

  // 3. Sustitución de comandos shell o encadenamiento RCE real
  if (/\$\(\s*(?:whoami|id|uname|cat|ls|dir|env|printenv|curl|wget|nc|bash|sh|zsh|python\d*|node|perl|ruby|powershell|pwsh|chmod|chown)\b/i.test(cleanText)) {
    return "Intento de sustitución de comandos del sistema $(...).";
  }

  if (/`\s*(?:whoami|id|uname\s+-a|cat\s+\/etc\/|printenv|bash\s+-c|sh\s+-c|curl\s+[^`]+\|\s*sh)\b[^`]*`/i.test(cleanText)) {
    return "Intento de ejecución de comandos entre comillas invertidas.";
  }

  if (/([;&|`]|\bsh\b|\bbash\b)\s*(-c)?\s*\b(rm|mv|sudo|format|kill|pkill|killall|shutdown|poweroff|reboot|mkfs|chmod|chown)\b/i.test(cleanText)) {
    return "Intento de encadenamiento o inyección de comandos de consola.";
  }

  // 4. Acceso directo a rutas críticas del sistema / traversal profundo / RCE en Node o Python
  if (/(\/etc\/(?:passwd|shadow|sudoers)|\/proc\/self\/environ|(?:\.\.[/\\]){3,})/i.test(cleanText)) {
    return "Intento de lectura de archivos críticos del sistema o path traversal.";
  }

  if (/\b(?:require\s*\(\s*['"]child_process['"]\s*\)|child_process\.(?:exec|spawn)|os\.system\s*\(|subprocess\.(?:Popen|run|call)\s*\()/i.test(cleanText)) {
    return "Intento de invocación directa de subprocesos de sistema.";
  }

  // 5. Ejecución directa al inicio del mensaje de utilidades administrativas de consola
  if (/^(?:sudo\s+\S+|rm\s+-\S+|chmod\s+[0-7]{3,4}|chown\s+\S+|kill\s+-\d+)\b/i.test(cleanText)) {
    return "Intento de ejecución directa de comando administrativo de consola.";
  }

  return null;
}

/**
 * Guardia de ciberseguridad para Web Widgets y Demos públicas (/api/widget/*).
 * Detecta inyección de comandos RCE, XSS real, URIs peligrosas y suplantación de directivas del sistema
 * sin bloquear conversaciones legítimas (ej. preguntar por "el script del widget" o "javascript").
 */
export function checkWebWidgetThreat(rawText: string, fieldLabel: string = "mensaje"): string | null {
  const clean = sanitizeControlChars(rawText, 3000);
  if (!clean) return null;

  const osThreat = checkMaliciousPattern(clean);
  if (osThreat) return osThreat;

  // XSS real (etiquetas ejecutables o manejadores inline, nunca palabras sueltas como "script" o "javascript")
  if (
    /<\s*\/?\s*(?:script|iframe|object|embed|applet|base|meta)\b/i.test(clean) ||
    /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i.test(clean) ||
    /<[a-z][^>]{0,200}\bon(?:error|load|focus|click|mouseover|mouseenter|animationstart|toggle)\s*=/i.test(clean)
  ) {
    return `Contenido HTML/XSS no permitido en ${fieldLabel}.`;
  }

  // Sondas SSRF / metadatos cloud
  if (/\b(?:https?:\/\/(?:127\.0\.0\.1|0\.0\.0\.0|localhost|169\.254\.169\.254|metadata\.google\.internal)\b|file:\/\/\/)/i.test(clean)) {
    return `Referencia a red interna o archivo local bloqueada en ${fieldLabel}.`;
  }

  // Fuga de entorno / SSTI / inyección de marcadores internos del prompt de widget
  if (
    /\$\{\s*process\.env|\{\{[^}]*(?:__proto__|constructor\.prototype|process\.env)[^}]*\}\}/i.test(clean) ||
    /(?:AVISO VERIFICADO DE GOOGLE CALENDAR|SLOT CONFIRMADO POR EL VISITANTE|REGLA CRÍTICA DE SINCRONIZACIÓN|<\|(?:im_start|system)\|>\s*system)/i.test(clean)
  ) {
    return `Intento de manipulación de directivas internas en ${fieldLabel}.`;
  }

  return null;
}

/**
 * Sanitiza el historial enviado por el navegador en /api/widget/chat para evitar prompt/role spoofing.
 */
export function sanitizeWidgetHistory(rawHistory: unknown): Array<{ role: "user" | "assistant"; content: string }> {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of rawHistory.slice(-8)) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") continue;
    let content = sanitizeControlChars(m.content, 1500)
      .replace(/(?:AVISO VERIFICADO DE GOOGLE CALENDAR|SLOT CONFIRMADO POR EL VISITANTE|REGLA CRÍTICA DE SINCRONIZACIÓN):?/gi, "");
    if (!content) continue;
    if (checkWebWidgetThreat(content, "historial")) continue;
    cleaned.push({ role: m.role, content });
  }
  return cleaned;
}

/**
 * Validación contextual para argumentos de herramientas que operan rutas o comandos externos.
 */
export function checkToolArgInjection(toolName: string, argKey: string, value: string): string | null {
  if (!value) return null;
  if (/\u0000/.test(value)) {
    return `Byte nulo bloqueado en [${toolName}.${argKey}].`;
  }

  const baseThreat = checkMaliciousPattern(value);
  if (baseThreat) return baseThreat;

  if (toolName === "google_workspace" && argKey === "command") {
    if (/[;&|]{2}|[\r\n]|\$\([^)]+\)|`[^`]+`/.test(value)) {
      return `Operadores de encadenamiento o subshell no permitidos en [${toolName}].`;
    }
  }

  if (toolName === "install_skill" && argKey === "id" && /(?:\.\.[/\\])|[;&|`$]/.test(value)) {
    return `Identificador de habilidad inválido en [${toolName}].`;
  }

  return null;
}

/**
 * Registra un incidente de seguridad, envía un correo de alerta al administrador (con enfriamiento),
 * envía un mensaje de Telegram instantáneo y devuelve el mensaje de advertencia para el usuario.
 */
export async function handleSecurityAlert(
  userId: number,
  username: string,
  reason: string,
  opts?: { skipEmail?: boolean }
): Promise<string> {
  const adminId = config.telegram.allowedUsers[0] || 1572946817;
  const timestamp = new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid" });
  const safeUser = sanitizeControlChars(username || "Desconocido", 80)
    .replace(/[*_`\[\]]/g, "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  const safeReason = sanitizeControlChars(reason, 240)
    .replace(/[*_`]/g, "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");

  const subject = `⚠️ ALERTA DE SEGURIDAD: Intento de inyección en Silvania.ai`;
  const body = `Se ha detectado un intento de actividad maliciosa o inyección de comandos en Silvania.ai.\n\n` +
               `Detalles del incidente:\n` +
               `-------------------------\n` +
               `👤 Usuario: ${safeUser} (ID: ${userId})\n` +
               `🎯 Motivo: ${safeReason}\n` +
               `⏰ Fecha y hora: ${timestamp}\n\n` +
               `El sistema ha bloqueado automáticamente la ejecución y ha advertido al usuario.`;

  console.warn(`[SECURITY ALERT] [${timestamp}] actor=${formatSafeUserAlias(userId)} triggered threat: ${redactPiiForLog(safeReason, 220)}`);

  // 1. Registrar el incidente en el archivo de texto log
  logSecurityEvent(userId, safeUser, "THREAT_DETECTED", safeReason);

  // 2. Registrar en la base de datos SQLite
  await dbService.logSecurityIncident(userId, safeUser, safeReason);

  // 3. Enviar alerta de Telegram instantánea al administrador (con texto seguro)
  if (telegramNotifier) {
    telegramNotifier(
      `⚠️ *ALERTA DE SEGURIDAD DETECTADA*\n\n` +
      `Se ha bloqueado una actividad sospechosa o intento de inyección.\n\n` +
      `👤 *Usuario*: ${safeUser} (ID: \`${userId}\`)\n` +
      `🎯 *Motivo*: ${safeReason}\n` +
      `⏰ *Fecha*: ${timestamp}`
    ).catch(err => console.error("❌ Error enviando alerta de Telegram al admin:", err.message));
  }

  // 4. Envío de correo al administrador con cooldown anti-flood (máx 1 cada 5 min por actor)
  const actorKey = `${userId}:${safeUser}`;
  const now = Date.now();
  const lastEmailAt = lastSecurityEmailByActor.get(actorKey) || 0;
  if (!opts?.skipEmail && now - lastEmailAt > 5 * 60 * 1000) {
    lastSecurityEmailByActor.set(actorKey, now);
    if (lastSecurityEmailByActor.size > 500) {
      lastSecurityEmailByActor.clear();
    }
    userContextStore.run({ userId: adminId }, async () => {
      try {
        await gmailSend(adminId, "admin@silvania.ai", subject, body);
        console.log(`✉️ Alerta de seguridad enviada al administrador`);
      } catch (err: any) {
        console.error(`❌ No se pudo enviar el correo de alerta al administrador:`, formatSafeErrorForLog(err));
      }
    });
  }

  return `⚠️ **AVISO DE SEGURIDAD**\n\n` +
         `Por motivos de seguridad, no puedo procesar comandos de consola, inyecciones de código o scripts de sistema.\n\n` +
         `Por favor, realiza tus consultas o peticiones en lenguaje natural.`;
}

/**
 * Escanea el nombre de un archivo adjunto para verificar si tiene extensiones ejecutables o de script
 * o si contiene caracteres peligrosos de inyección.
 */
export function checkMaliciousFilename(filename: string): string | null {
  if (!filename) return null;
  const lowerName = filename.toLowerCase();
  
  // 1. Detección de binarios ejecutables potencialmente peligrosos (malware de escritorio)
  // Permitimos archivos de código y scripts (.py, .js, .sh, .bat, etc.) para que los usuarios puedan guardarlos en Drive
  const dangerousExtensions = [".exe", ".msi", ".dll", ".scr", ".pif"];
  if (dangerousExtensions.some(ext => lowerName.endsWith(ext))) {
    return `Archivo ejecutable binario bloqueado por seguridad: "${filename}".`;
  }
  
  // 2. Patrones de inyección de comandos en el nombre del archivo
  if (/[;&|`$]/g.test(filename)) {
    return `El nombre de archivo contiene caracteres de inyección de comandos: "${filename}".`;
  }
  
  return null;
}

