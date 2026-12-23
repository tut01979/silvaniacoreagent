import Groq from "groq-sdk";
import OpenAI from "openai";
import fs from "fs";
import path from "path";
import { config, resolveActiveModel } from "../config/config.js";
import { userContextStore } from "./context.js";
import { isBetaUser } from "./authHelper.js";
import { resolveUserCapabilities, hasExternalChannelsAccess } from "./planCapabilities.js";
import {
  classifyWorkload,
  computeBufferSha256,
  getCachedVisionDescription,
  setCachedVisionDescription,
} from "./capacityManager.js";

const groq = new Groq({ apiKey: config.llm.groqKey });
const openRouter = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: config.llm.openRouterKey,
});

const OPENROUTER_CHAT_FALLBACKS = [
  "google/gemini-3.5-flash-lite",
  "openai/gpt-4o-mini",
  "google/gemini-2.5-flash-lite",
  "google/gemini-3.8-flash",
  "meta-llama/llama-3.3-70b-instruct",
];

const OPENROUTER_VISION_FALLBACKS = [
  "google/gemini-3.5-flash-lite",
  "openai/gpt-4o-mini",
  "google/gemini-2.5-flash-lite",
  "meta-llama/llama-4-scout",
];

const GROQ_ACTIVE_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
];

function stripThinkingTags(text: string): string {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
}

function buildUniqueModels(candidates: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const resolved = resolveActiveModel(raw, raw);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

function isOpenRouterCreditsError(error: any): boolean {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  const msg = String(error?.message || error?.error?.message || "");
  return (
    status === 402 ||
    /\b402\b|insufficient credits|requires more credits|not enough credits|out of credits/i.test(msg)
  );
}

function isRateOrPayloadLimitError(error: any): boolean {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  const msg = String(error?.message || "");
  return status === 413 || /\b413\b|request too large|rate_limit_exceeded/i.test(msg);
}

function decorateLlmError(lastError: any, creditExhausted: boolean, fallbackMessage: string): Error {
  const errMsg = String(lastError?.message || fallbackMessage);
  const enriched: any =
    lastError instanceof Error ? lastError : new Error(errMsg);
  if (creditExhausted) {
    enriched.creditExhausted = true;
    if (!/OPENROUTER_CREDITS_EXHAUSTED/i.test(enriched.message || "")) {
      enriched.message = `[OPENROUTER_CREDITS_EXHAUSTED] ${enriched.message || errMsg}`;
    }
  }
  if (isRateOrPayloadLimitError(lastError)) {
    enriched.isPayloadOrRateLimit = true;
  }
  return enriched;
}

export function compactLongText(text: string, maxChars: number): string {
  const raw = String(text ?? "");
  if (!maxChars || maxChars <= 0 || raw.length <= maxChars) return raw;
  if (maxChars < 320) return raw.slice(0, maxChars);

  const reserveForNotice = 130;
  const usable = Math.max(180, maxChars - reserveForNotice);
  const headChars = Math.floor(usable * 0.62);
  const tailChars = Math.max(0, usable - headChars);
  const omitted = Math.max(0, raw.length - headChars - tailChars);

  return (
    raw.slice(0, headChars).trimEnd() +
    `\n\n... [texto largo compactado: ${omitted} caracteres centrales omitidos para ahorrar tokens y evitar saturación] ...\n\n` +
    (tailChars > 0 ? raw.slice(-tailChars).trimStart() : "")
  );
}

function cloneAndCompactMessageContent(msg: any, maxChars: number): any {
  if (!msg || typeof msg !== "object") return msg;
  const copy: any = { ...msg };
  delete copy.refusal;

  if (typeof copy.content === "string") {
    copy.content = compactLongText(copy.content, maxChars);
  } else if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((part: any) => {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        return { ...part, text: compactLongText(part.text, maxChars) };
      }
      return part;
    });
  }
  return copy;
}

function measureMessageChars(msg: any): number {
  if (!msg || typeof msg !== "object") return String(msg ?? "").length;
  let total = 0;
  if (typeof msg.content === "string") {
    total += msg.content.length;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        total += part.text.length;
      }
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    total += JSON.stringify(msg.tool_calls).length;
  }
  return total;
}

export interface CompactContextOptions {
  maxHistoryMsgChars: number;
  maxCurrentUserMsgChars: number;
  maxToolMsgChars: number;
  maxMessages?: number;
  maxNonSystemTotalChars?: number;
}

export function compactMessagesForContext(messages: any[], opts: CompactContextOptions): any[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const clean = messages.map((m, idx) => {
    if (!m || typeof m !== "object") return m;
    if (idx === 0 && m.role === "system") {
      const copy = { ...m };
      delete (copy as any).refusal;
      return copy;
    }

    let limit = opts.maxHistoryMsgChars;
    if (m.role === "system") {
      limit = Math.max(opts.maxCurrentUserMsgChars, 12000);
    } else if (m.role === "tool") {
      limit = opts.maxToolMsgChars;
    } else if (idx === lastUserIdx) {
      limit = opts.maxCurrentUserMsgChars;
    }
    return cloneAndCompactMessageContent(m, limit);
  });

  const hasLeadingSystem = clean[0]?.role === "system";
  const sys = hasLeadingSystem ? [clean[0]] : [];
  const restStart = sys.length;

  // Agrupar assistant(tool_calls) + tool results para no romper tool_call_id al recortar historial
  type MsgGroup = { msgs: any[]; chars: number; includesLastUser: boolean };
  const groups: MsgGroup[] = [];
  for (let i = restStart; i < clean.length; ) {
    const cur = clean[i];
    if (cur?.role === "assistant" && Array.isArray(cur.tool_calls) && cur.tool_calls.length > 0) {
      const chunk = [cur];
      let j = i + 1;
      while (j < clean.length && clean[j]?.role === "tool") {
        chunk.push(clean[j]);
        j++;
      }
      const chars = chunk.reduce((acc, item) => acc + measureMessageChars(item), 0);
      groups.push({ msgs: chunk, chars, includesLastUser: false });
      i = j;
    } else {
      groups.push({
        msgs: [cur],
        chars: measureMessageChars(cur),
        includesLastUser: i === lastUserIdx,
      });
      i++;
    }
  }

  let kept = groups;
  const maxNonSysCount =
    opts.maxMessages && opts.maxMessages > sys.length ? opts.maxMessages - sys.length : Infinity;

  const countMsgs = (arr: MsgGroup[]) => arr.reduce((acc, g) => acc + g.msgs.length, 0);
  const countChars = (arr: MsgGroup[]) => arr.reduce((acc, g) => acc + g.chars, 0);

  while (kept.length > 1 && countMsgs(kept) > maxNonSysCount && !kept[0].includesLastUser) {
    kept = kept.slice(1);
  }

  if (opts.maxNonSystemTotalChars && opts.maxNonSystemTotalChars > 0) {
    while (kept.length > 1 && countChars(kept) > opts.maxNonSystemTotalChars && !kept[0].includesLastUser) {
      kept = kept.slice(1);
    }

    if (countChars(kept) > opts.maxNonSystemTotalChars) {
      kept = kept.map((g, gIdx) => {
        const isLastGroup = gIdx === kept.length - 1;
        const shrunkMsgs = g.msgs.map((msg) => {
          if (msg.role === "tool") {
            return cloneAndCompactMessageContent(msg, Math.min(opts.maxToolMsgChars, isLastGroup ? 1600 : 900));
          }
          if (msg.role === "user" && g.includesLastUser) {
            return cloneAndCompactMessageContent(msg, Math.min(opts.maxCurrentUserMsgChars, 3500));
          }
          return cloneAndCompactMessageContent(msg, Math.min(opts.maxHistoryMsgChars, 900));
        });
        return {
          ...g,
          msgs: shrunkMsgs,
          chars: shrunkMsgs.reduce((acc, item) => acc + measureMessageChars(item), 0),
        };
      });
    }
  }

  return [...sys, ...kept.flatMap((g) => g.msgs)];
}

function prepareGroqMessages(messages: any[], maxMessages?: number): any[] {
  return compactMessagesForContext(messages, {
    maxHistoryMsgChars: 1400,
    maxCurrentUserMsgChars: 4200,
    maxToolMsgChars: 2000,
    maxMessages,
    maxNonSystemTotalChars: 12000,
  });
}

export const llmService = {
  async transcribe(filePath: string) {
    try {
      const translation = await groq.audio.transcriptions.create({
        file: fs.createReadStream(filePath),
        model: "whisper-large-v3",
      });
      return translation.text;
    } catch (error) {
      console.error("Error transcribiendo audio:", error);
      return "No pude entender el mensaje de voz.";
    }
  },

  async analyzeImage(messages: any[], imagePath: string) {
    const imageBuffer = fs.readFileSync(imagePath);
    const workloadCheck = classifyWorkload({
      kind: "image",
      fileName: path.basename(imagePath),
      fileSizeBytes: imageBuffer.length,
    });
    if (!workloadCheck.allowVisionOrLlm) {
      return {
        role: "assistant",
        content: workloadCheck.userMessage || "La imagen supera el límite permitido para análisis visual.",
      };
    }

    const base64Image = imageBuffer.toString("base64");
    const ext = imagePath.split(".").pop()?.toLowerCase();
    let mimeType = "image/jpeg";
    if (ext === "png") mimeType = "image/png";
    else if (ext === "webp") mimeType = "image/webp";
    else if (ext === "gif") mimeType = "image/gif";

    const extraPrompt = Array.isArray(messages)
      ? messages
          .map((m: any) => (typeof m?.content === "string" ? m.content.trim() : ""))
          .filter(Boolean)
          .join("\n")
      : "";
    const promptText =
      extraPrompt ||
      "¿Qué ves en esta imagen? Describe el contenido de forma detallada para poder generar un nombre de archivo profesional y descriptivo.";

    const cacheKey = `${computeBufferSha256(imageBuffer)}::${promptText}`;
    const cached = getCachedVisionDescription(cacheKey);
    if (cached) {
      console.log(`⚡ [Vision Cache Hit] Reutilizando descripción previa (${path.basename(imagePath)})`);
      return { role: "assistant", content: cached };
    }

    const payloadMessages: any[] = [
      {
        role: "user",
        content: [
          { type: "text", text: promptText },
          {
            type: "image_url",
            image_url: { url: `data:${mimeType};base64,${base64Image}` },
          },
        ],
      },
    ];

    const visionModels = buildUniqueModels([config.llm.openRouterVisionModel, ...OPENROUTER_VISION_FALLBACKS]);
    for (const vModel of visionModels) {
      try {
        console.log(`🤖 Analizando imagen con Vision (${mimeType}, ${vModel})...`);
        const response = await openRouter.chat.completions.create({
          messages: payloadMessages,
          model: vModel,
        });
        const resultMsg = response.choices[0].message;
        if (resultMsg?.content) {
          setCachedVisionDescription(cacheKey, String(resultMsg.content));
        }
        return resultMsg;
      } catch (error: any) {
        console.warn(`⚠️ Vision (${vModel}) falló:`, error.message);
      }
    }

    console.error("❌ Todos los modelos de visión fallaron");
    return { role: "assistant", content: "Lo siento, no puedo ver la imagen ahora mismo." };
  },

  async chatSimple(messages: any[], model?: string) {
    const openRouterModels = buildUniqueModels([
      model || config.llm.openRouterModel,
      ...OPENROUTER_CHAT_FALLBACKS,
    ]);
    let lastError: any = null;
    let creditExhausted = false;
    const openRouterMessages = compactMessagesForContext(messages, {
      maxHistoryMsgChars: 3500,
      maxCurrentUserMsgChars: 18000,
      maxToolMsgChars: 10000,
    });

    if (config.llm.openRouterKey) {
      for (const target of openRouterModels) {
        try {
          const response = await openRouter.chat.completions.create({
            messages: openRouterMessages,
            model: target,
          });
          const msg = response.choices[0].message;
          if (msg?.content) {
            msg.content = stripThinkingTags(msg.content);
          }
          return msg;
        } catch (error: any) {
          lastError = error;
          if (isOpenRouterCreditsError(error)) {
            creditExhausted = true;
            console.warn(`💳 [LLM chatSimple] Créditos de OpenRouter agotados (${target}). Saltando a Groq.`);
            break;
          }
          console.warn(`⚠️ [LLM chatSimple] OpenRouter (${target}) falló:`, error.message);
        }
      }
    }

    if (config.llm.groqKey) {
      const groqMessages = prepareGroqMessages(messages);
      for (const groqModel of GROQ_ACTIVE_MODELS) {
        try {
          const response = await groq.chat.completions.create({
            messages: groqMessages as any,
            model: groqModel,
            temperature: 0.4,
          });
          const msg: any = response.choices[0].message;
          delete msg.refusal;
          if (msg?.content) {
            msg.content = stripThinkingTags(msg.content);
          }
          return msg;
        } catch (groqErr: any) {
          lastError = groqErr;
          console.warn(`⚠️ [LLM chatSimple] Groq (${groqModel}) falló:`, groqErr.message);
        }
      }
    }

    console.error("❌ Error en llmService.chatSimple (todos los modelos fallaron):", lastError?.message || "Sin proveedores");
    throw decorateLlmError(lastError, creditExhausted, "No hay modelos LLM disponibles");
  },

  async chat(messages: any[], model?: string, userId?: number) {
    const targetModel = resolveActiveModel(model, config.llm.openRouterModel);
    const adminId = config.telegram.allowedUsers[0] || 1572946817;
    const isAdmin = userId === adminId;
    const marketingAdmins = config.marketing?.adminIds || [1572946817];
    const isMarketingAdmin = Boolean(userId && marketingAdmins.includes(userId));
    const userIsBeta = isBetaUser(userId);
    const userCaps = userId ? await resolveUserCapabilities(userId) : null;
    const targetModulesEnum = ["auto", "coreagent", "negocio"];
    if (userCaps?.modules.setter) targetModulesEnum.push("setter");
    if (userCaps?.modules.marketing) targetModulesEnum.push("marketing");

    const setterSchemaProps = userCaps?.modules.setter
      ? {
          setter_remitente: { type: "string", description: "Nombre de quien firma los mensajes del Setter IA" },
          setter_cargo_remitente: { type: "string", description: "Cargo del remitente en el Setter IA" },
          setter_propuesta_valor: { type: "string", description: "Propuesta de valor en 1 frase para prospección" },
          setter_precios: { type: "string", description: "Regla de precios, prueba o diagnóstico gratuito" },
          setter_cta: { type: "string", description: "Objetivo CTA al responder (ej: llamada 15 min, Meet, presupuesto)" },
          setter_perfiles_objetivo: { type: "string", description: "Cargos o perfiles ICP objetivo separados por coma" },
          setter_industrias: { type: "string", description: "Sectores o industrias objetivo separados por coma" },
          setter_ciudades: { type: "string", description: "Ciudades o zonas geográficas del Setter" },
          setter_exclusiones: { type: "string", description: "Cargos o sectores a excluir separados por coma" },
          setter_dolor: { type: "string", description: "Dolor principal del cliente que resuelve" },
          setter_tono: { type: "string", description: "Tono de conversación del Setter IA" },
          setter_nota_invitacion: { type: "string", description: "Plantilla nota de invitación LinkedIn (<190 caracteres)" },
          setter_obj_tiempo: { type: "string", description: "Respuesta a objeción 'no tengo tiempo'" },
          setter_obj_precio: { type: "string", description: "Respuesta a objeción sobre precio" },
          setter_obj_herramientas: { type: "string", description: "Respuesta a objeción 'ya usamos otro'" },
          setter_reglas_extra: { type: "string", description: "Reglas extra o cosas que el Setter nunca debe decir" },
        }
      : {};

    const mktSchemaProps = userCaps?.modules.marketing
      ? {
          mkt_marca: { type: "string", description: "Nombre comercial o marca para Marketing Studio" },
          mkt_propuesta_valor: { type: "string", description: "Sector y propuesta de valor para campañas" },
          mkt_slogan: { type: "string", description: "Slogan o lema principal de la marca" },
          mkt_tono: { type: "string", description: "Tono comunicativo de Marketing Studio" },
          mkt_web: { type: "string", description: "Web oficial o enlace CTA de marketing" },
          mkt_contacto: { type: "string", description: "Bot de Telegram o WhatsApp de contacto para CTA" },
          mkt_redes: { type: "string", description: "Cuentas o redes sociales oficiales" },
          mkt_reglas_video: { type: "string", description: "Reglas visuales explícitas de vídeo e imágenes" },
          mkt_proyecto_activo: { type: "string", description: "Nombre de proyecto/campaña aislado para crear o activar en silvania/marketing/proyectos/" },
        }
      : {};
    const tools: any[] = [
      {
        type: "function",
        function: {
          name: "get_current_time",
          description: "Obtiene la fecha y hora actual",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "web_search",
          description: "Busca información en internet (general, noticias o locales). Devuelve enlaces directos.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "La consulta de búsqueda" },
              search_type: { type: "string", enum: ["web", "news", "local"], description: "Tipo de búsqueda" },
              max_results: { type: "number", description: "Número de resultados (1-10)" }
            },
            required: ["query"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "read_url",
          description: "Lee e inspecciona en profundidad el contenido completo de una página web, dominio o portal (ej: 'https://silvania.ai', 'silvania.ai', 'https://www.mercadona.es'). Esencial para investigar empresas, redactar su resumen corporativo, actividad, servicios, productos, razón social, contactos y redes sociales oficiales directamente desde su web.",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string", description: "URL o dominio de la página a leer (ej: https://silvania.ai, silvania.ai, www.mercadona.es)" }
            },
            required: ["url"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "youtube_get_transcript",
          description: "Obtiene la transcripción (subtítulos) de un video de YouTube dada su URL o ID del video. Por defecto guarda el archivo completo en Google Drive bajo silvania/transcripciones/ y devuelve un resumen limpio en el chat con enlace directo.",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string", description: "URL completa del video de YouTube o ID del video (ej: https://www.youtube.com/watch?v=dQw4w9WgXcQ o dQw4w9WgXcQ)" },
              save_to_drive: { type: "boolean", description: "Opcional. Si es true o si la transcripción es larga (>1500 caracteres), guarda el texto completo en Google Drive y devuelve un resumen con enlace clickeable." }
            },
            required: ["url"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "youtube_search",
          description: "Busca videos en YouTube por palabra clave o nombre de canal, devolviendo títulos, duraciones y enlaces directos. Si el mensaje del usuario o su configuración está en español, incluye 'en español' en query desde la primera búsqueda.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Términos de búsqueda en YouTube. Si el usuario habla en español, añade 'en español' en la primera búsqueda (ej: 'Google Workspace tutorial en español')." },
              max_results: { type: "number", description: "Número de resultados de video a devolver (1-10)" }
            },
            required: ["query"]
          }
        }
      },

      // ─── GMAIL (PROD SCOPES: SEND ONLY) ───
      {
        type: "function",
        function: {
          name: "gmail_send",
          description:
            "Envía un correo electrónico y permite adjuntar archivos reales (PDF, Word, PPTX o Google Sheets/Docs exportados a PDF). OBLIGATORIO: si el usuario pide enviar un PDF o presupuesto adjunto, pasa `attachment_drive_id` o `attach_last_document: true`. Nunca digas que adjuntaste un archivo si la herramienta devuelve `ATTACHMENT_SENT=NONE`.",
          parameters: {
            type: "object",
            properties: {
              to: { type: "string", description: "Email del destinatario" },
              subject: { type: "string", description: "Asunto" },
              body: { type: "string", description: "Cuerpo del mensaje" },
              attachment_drive_id: {
                type: "string",
                description:
                  "Opcional. ID de Google Drive del PDF/documento a adjuntar (si es una Google Sheet/Doc/Slide, se exportará automáticamente a PDF real).",
              },
              attachment_name: {
                type: "string",
                description: "Opcional. Nombre de archivo deseado para el adjunto (ej: Presupuesto_Juan.pdf).",
              },
              attach_last_document: {
                type: "boolean",
                description:
                  "Opcional. Pon true si acabas de generar un PDF/Word/PPTX en esta conversación y quieres adjuntarlo automáticamente sin buscar el ID.",
              },
            },
            required: ["to", "subject", "body"]
          }
        }
      },
      // ─── DRIVE ───
      {
        type: "function",
        function: {
          name: "drive_list",
          description: "Lista archivos y carpetas de Google Drive. Usa all=true para ver TODO el Drive. Soporta paginación.",
          parameters: {
            type: "object",
            properties: {
              parent_id: { type: "string", description: "ID de la carpeta padre (opcional)" },
              all: { type: "boolean", description: "Si es true, lista todo el Drive." },
              page: { type: "number", description: "Número de página (0-indexed) para listados largos." }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_search",
          description: "Busca archivos en Drive por nombre o metadatos. Soporta paginación.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Nombre del archivo o consulta de búsqueda" },
              page: { type: "number", description: "Número de página (0-indexed) para listados largos." }
            },
            required: ["query"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_mkdir",
          description: "Crea una nueva carpeta en Drive. Evita duplicados automáticamente.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Nombre de la carpeta" },
              parent_id: { type: 'string', description: 'ID de la carpeta padre (opcional)' }
            },
            required: ["name"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_move",
          description: "Mueve un archivo o carpeta a una nueva ubicación.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "ID del archivo a mover" },
              parent_id: { type: "string", description: "ID de la carpeta destino" }
            },
            required: ["file_id", "parent_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_upload",
          description: "Sube un archivo local a Google Drive.",
          parameters: {
            type: "object",
            properties: {
              file_path: { type: "string", description: "Ruta local del archivo" },
              parent_id: { type: "string", description: "ID de la carpeta destino (opcional)" },
              name: { type: "string", description: "Nombre del archivo en Drive (opcional)" }
            },
            required: ["file_path"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_remove",
          description: "Elimina un archivo o carpeta de Drive permanentemente.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "ID del archivo/carpeta a eliminar" }
            },
            required: ["file_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_create_text_file",
          description: "Crea un archivo de texto (.txt/.md) en Google Drive. IMPORTANTE: si el usuario pide guardar instrucciones, reglas de negocio/prospección o prompts para recargar con `/start`, usa SIEMPRE `parent_id: 'silvania/prompts'` (NUNCA la raíz `silvania`), porque `/start` carga los prompts desde `silvania/prompts/`.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Nombre del archivo (ej: 'estrategia_prospeccion_b2b.md')" },
              content: { type: "string", description: "Contenido del archivo de texto" },
              parent_id: { type: "string", description: "ID o ruta de la carpeta destino (usa 'silvania/prompts' si son instrucciones/reglas para recargar con /start)" }
            },
            required: ["name", "content"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "drive_read_file",
          description: "Lee y extrae el contenido de un archivo de Google Drive (ej: PDF, documentos de Google, TXT, CSV, JSON, MD) dado su ID.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "El ID del archivo de Google Drive que se desea leer" }
            },
            required: ["file_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "create_document",
          description: "Crea documentos ejecutivos profesionales con diseño limpio y los guarda en Google Drive (y opcionalmente los adjunta en Telegram). Soporta PDF maquetado ('pdf'), Google Docs nativo editable ('gdoc'), Word editable ('docx') y Markdown ('md'). Úsalo para contratos, informes, propuestas, minutas, cartas o resúmenes.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título principal del documento" },
              subtitle: { type: "string", description: "Subtítulo, cliente o contexto breve (opcional)" },
              format: {
                type: "string",
                enum: ["pdf", "gdoc", "docx", "md"],
                description: "Formato de salida: 'pdf' (maquetado ejecutivo), 'gdoc' (Google Docs nativo editable), 'docx' (Word editable), 'md' (Markdown)"
              },
              sections: {
                type: "array",
                description: "Secciones estructuradas del documento (recomendado para informes y propuestas profesionales)",
                items: {
                  type: "object",
                  properties: {
                    heading: { type: "string", description: "Título de la sección" },
                    body: { type: "string", description: "Párrafo principal de la sección" },
                    bullets: {
                      type: "array",
                      items: { type: "string" },
                      description: "Lista de puntos clave"
                    },
                    table: {
                      type: "object",
                      properties: {
                        headers: { type: "array", items: { type: "string" } },
                        rows: { type: "array", items: { type: "array", items: { type: "string" } } }
                      },
                      required: ["headers", "rows"]
                    }
                  }
                }
              },
              content: { type: "string", description: "Texto completo o Markdown alternativo si no se envían sections estructuradas" },
              filename: { type: "string", description: "Nombre de archivo personalizado (opcional)" },
              parent_id: { type: "string", description: "ID o nombre de carpeta en Google Drive (opcional, por defecto 'Documentos Silvania')" },
              send_telegram: { type: "boolean", description: "Adjuntar el archivo directamente en el chat de Telegram además de subirlo a Drive (por defecto true si es archivo binario)" }
            },
            required: ["title"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "create_presentation",
          description: "Genera una presentación ejecutiva en PowerPoint (.pptx) con diseño visual corporativo (portada, diapositivas de bullets, dos columnas, KPIs o tablas) y opcionalmente crea también versión editable en Google Slides.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título principal de la presentación" },
              subtitle: { type: "string", description: "Subtítulo de portada (opcional)" },
              theme: {
                type: "string",
                enum: ["dark_executive", "clean_light"],
                description: "Estilo visual: 'dark_executive' (elegante fondo oscuro) o 'clean_light' (corporativo claro)"
              },
              also_google_slides: { type: "boolean", description: "Si es true y Drive está conectado, convierte una copia editable a Google Slides además del .pptx" },
              slides: {
                type: "array",
                description: "Lista ordenada de diapositivas de contenido (además de la portada automática)",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string", description: "Título de la diapositiva" },
                    subtitle: { type: "string", description: "Subtítulo breve de la diapositiva (opcional)" },
                    layout: {
                      type: "string",
                      enum: ["bullets", "two_column", "metrics", "closing"],
                      description: "Diseño visual de la diapositiva"
                    },
                    bullets: { type: "array", items: { type: "string" }, description: "Puntos clave concisos" },
                    metrics: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          label: { type: "string" },
                          value: { type: "string" }
                        },
                        required: ["label", "value"]
                      },
                      description: "Tarjetas KPI / métricas destacadas"
                    },
                    table: {
                      type: "object",
                      properties: {
                        headers: { type: "array", items: { type: "string" } },
                        rows: { type: "array", items: { type: "array", items: { type: "string" } } }
                      },
                      required: ["headers", "rows"]
                    },
                    notes: { type: "string", description: "Notas del orador (opcional)" }
                  },
                  required: ["title"]
                }
              },
              filename: { type: "string", description: "Nombre de archivo .pptx personalizado (opcional)" },
              parent_id: { type: "string", description: "ID o nombre de carpeta en Google Drive (opcional)" },
              send_telegram: { type: "boolean", description: "Adjuntar el .pptx directamente en Telegram (por defecto true)" }
            },
            required: ["title", "slides"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "convert_or_edit_drive_document",
          description: "Convierte o edita de forma rápida y con mínimo consumo computacional un documento existente de Google Drive (por ejemplo PDF -> Google Docs editable / Word / nuevo PDF maquetado). Extrae texto localmente sin gastar tokens extra de visión y aplica reemplazos exactos de texto o anexos.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "ID del archivo en Google Drive a convertir o editar" },
              output_format: {
                type: "string",
                enum: ["gdoc", "pdf", "docx", "md"],
                description: "Formato de destino: 'gdoc' (Google Docs editable), 'pdf' (nuevo PDF regenerado con cambios), 'docx' (Word), 'md' (Markdown)"
              },
              replacements: {
                type: "array",
                description: "Lista de sustituciones puntuales de texto a aplicar sin reescribir todo el documento",
                items: {
                  type: "object",
                  properties: {
                    find: { type: "string", description: "Texto exacto a buscar" },
                    replace: { type: "string", description: "Texto nuevo de sustitución" },
                    case_sensitive: { type: "boolean", description: "Distinguir mayúsculas/minúsculas (opcional)" }
                  },
                  required: ["find", "replace"]
                }
              },
              append_text: { type: "string", description: "Párrafo o cláusula adicional para añadir al final del documento (opcional)" },
              new_title: { type: "string", description: "Nuevo nombre del archivo resultante (opcional)" },
              parent_id: { type: "string", description: "Carpeta destino en Google Drive (opcional)" },
              send_telegram: { type: "boolean", description: "Adjuntar también por Telegram si el formato de salida es binario (pdf/docx/md)" }
            },
            required: ["file_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "create_motion_summary_video",
          description: "Genera un vídeo resumen ejecutivo en MP4 con Motion Graphics 2D ligeros (Canvas secuencial + FFmpeg + locución opcional) y lo guarda en Drive. Puede crear el vídeo desde cero (`scenes`) O convertir automáticamente cualquier Google Slides / PowerPoint `.pptx` / Google Doc / PDF de Google Drive en vídeo pasando `source_drive_file_id` (acepta ID o URL de Drive/Slides). Soporta hasta 12 escenas y 330 s. Ejecuta con cola única secuencial.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título principal del vídeo (opcional si pasas source_drive_file_id o source_last_motion)" },
              subtitle: { type: "string", description: "Subtítulo o contexto ejecutivo breve (opcional)" },
              aspect_ratio: {
                type: "string",
                enum: ["16:9", "9:16"],
                description: "'16:9' (horizontal presentación/demo) o '9:16' (vertical móvil para WhatsApp/Telegram)"
              },
              theme: {
                type: "string",
                enum: ["dark_executive", "clean_light"],
                description: "Estilo visual corporativo"
              },
              scenes: {
                type: "array",
                description: "Entre 2 y 12 escenas visuales (usa 8–12 escenas desarrolladas cuando el usuario pida vídeos de 3–5 minutos; opcional si pasas source_drive_file_id)",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string", description: "Titular de la escena" },
                    subtitle: { type: "string", description: "Subtítulo breve (opcional)" },
                    on_screen_text: { type: "string", description: "Texto destacado en pantalla (opcional)" },
                    bullets: { type: "array", items: { type: "string" }, description: "Hasta 5 puntos breves" },
                    metrics: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          label: { type: "string" },
                          value: { type: "string" }
                        },
                        required: ["label", "value"]
                      },
                      description: "Hasta 4 tarjetas KPI para animar en la escena"
                    },
                    narration: { type: "string", description: "Locución completa de esta escena (para 5 minutos, redacta 350–500 caracteres por escena dentro de 5400 caracteres totales)" }
                  },
                  required: ["title"]
                }
              },
              narration_script: { type: "string", description: "Guion unificado completo de locución (máx. 5400 caracteres, ~15–330 s; si pones 4500–5200 caracteres alcanza ~5 minutos reales)" },
              include_voiceover: { type: "boolean", description: "Incluir voz neural gratuita (Edge-TTS). Por defecto true" },
              include_music: { type: "boolean", description: "Añadir música corporativa suave de fondo. Por defecto true" },
              target_duration_seconds: { type: "number", description: "Duración objetivo en segundos (entre 10 y 330; p.ej. 300 para 5 minutos, default 25). IMPORTANTE: Si pasas source_drive_file_id para convertir Google Slides/.pptx/Doc, OMITE este parámetro (no envíes 60) para que cada diapositiva se explique al ritmo natural completo salvo que el usuario pida un clip corto explícito." },
              filename: { type: "string", description: "Nombre de archivo MP4 personalizado (opcional)" },
              parent_id: { type: "string", description: "Carpeta de Google Drive (opcional, por defecto silvania/presentaciones)" },
              send_telegram: { type: "boolean", description: "Enviar el MP4 directamente en Telegram (default true; usa false si en el mismo turno llamas a send_video_to_marketing_hitl para no enviarlo dos veces)" },
              source_last_motion: { type: "boolean", description: "Si es true, reutiliza automáticamente título, escenas y guion del último vídeo Motion del usuario (ideal para convertir el último Motion 16:9 a vertical 9:16 sin reescribir ni usar fotos)." },
              source_drive_file_id: { type: "string", description: "ID o URL de Google Slides, .pptx, Google Doc o PDF en Drive para convertir sus diapositivas/notas directamente en un vídeo MP4 explicativo guardado en Drive (sin inventar escenas y omitiendo target_duration_seconds salvo petición corta explícita)." }
            }
          }
        }
      },
      // ─── CALENDAR ───
      {
        type: "function",
        function: {
          name: "calendar_list",
          description: "Lista los eventos del calendario en zona horaria Europe/Madrid. Si no hay eventos en el rango corto, la herramienta amplía automáticamente a la semana actual (lunes-domingo) y próximos 14 días.",
          parameters: {
            type: "object",
            properties: {
              days_ahead: { type: "number", description: "Días a consultar desde start_date (default 7; usa 14 si el usuario pide ampliar o revisar bien la semana)" },
              start_date: { type: "string", description: "Fecha inicio YYYY-MM-DD en Europe/Madrid (ej: 2026-12-01)" }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "calendar_create",
          description: "Crea un nuevo evento en Google Calendar. Si se especifican asistentes (attendees), se les enviará automáticamente una invitación por correo electrónico.",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string", description: "Título o asunto del evento" },
              start: { type: "string", description: "Fecha y hora de inicio en formato ISO (ej: 2026-10-26T10:00:00+02:00)" },
              end: { type: "string", description: "Fecha y hora de fin en formato ISO (ej: 2026-10-26T11:00:00+02:00)" },
              description: { type: "string", description: "Descripción o notas del evento (opcional)" },
              location: { type: "string", description: "Lugar, dirección física o enlace de reunión del evento (ej: Palacio de Congresos de Valencia, Calle Gran Vía 12, Google Meet) (opcional)" },
              attendees: {
                type: "array",
                items: { type: "string" },
                description: "Lista de correos electrónicos de los invitados a quienes enviar la invitación (opcional)"
              }
            },
            required: ["summary", "start", "end"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "calendar_find_free_slots",
          description: "Busca huecos libres reales en Google Calendar (Europe/Madrid) comprobando eventos ocupados existentes para no solapar citas ni doble-agendar.",
          parameters: {
            type: "object",
            properties: {
              days_ahead: { type: "number", description: "Número de días a explorar hacia delante (por defecto 7)" },
              start_date: { type: "string", description: "Fecha inicio YYYY-MM-DD en Europe/Madrid (opcional)" },
              duration_minutes: { type: "number", description: "Duración requerida del hueco en minutos (por defecto 30)" },
              count: { type: "number", description: "Cantidad máxima de huecos libres a proponer (por defecto 4)" },
              include_weekends: { type: "boolean", description: "Si incluir sábados y domingos (por defecto false)" }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "calendar_delete",
          description: "Elimina un evento del calendario.",
          parameters: {
            type: "object",
            properties: {
              event_id: { type: "string", description: "ID del evento" }
            },
            required: ["event_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "calendar_update",
          description: "Actualiza un evento existente en Google Calendar. Permite cambiar título, horarios, descripción, lugar o INVITAR/AÑADIR ASISTENTES (emails) enviando invitaciones por correo electrónico.",
          parameters: {
            type: "object",
            properties: {
              event_id: { type: "string", description: "ID del evento existente a actualizar o al que invitar asistentes" },
              summary: { type: "string", description: "Nuevo título del evento (opcional)" },
              start: { type: "string", description: "Nuevo inicio en formato ISO (opcional)" },
              end: { type: "string", description: "Nuevo fin en formato ISO (opcional)" },
              description: { type: "string", description: "Nueva descripción (opcional)" },
              location: { type: "string", description: "Nuevo lugar o ubicación del evento (opcional)" },
              attendees: {
                type: "array",
                items: { type: "string" },
                description: "Lista de correos de asistentes a invitar o añadir al evento (se enviará invitación por email)"
              },
              send_updates: {
                type: "string",
                enum: ["all", "externalOnly", "none"],
                description: "Notificaciones por correo a los invitados (por defecto 'all' si hay asistentes)"
              }
            },
            required: ["event_id"]
          }
        }
      },
      // ─── SHEETS ───
      {
        type: "function",
        function: {
          name: "sheets_list",
          description: "Lista las hojas de cálculo creadas por la aplicación dentro de silvania/ (bajo permisos acotados drive.file; no lista todo el Drive personal del usuario). IMPORTANTE: Si el usuario pide el enlace a una hoja o factura recién creada en la sesión actual, NO uses sheets_list; usa directamente el SPREADSHEET_ID y LINK del turno o sesión.",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_create",
          description: "Crea una nueva hoja de cálculo en silvania/ (EXCEPTO facturas: si el usuario pide una factura o plantilla de factura, es OBLIGATORIO usar sheets_create_invoice y está prohibido usar sheets_create). Para 'Taller_Partes' aplica automáticamente el diseño corporativo oficial (banner en fila 1 y 15 cabeceras en fila 2). Tras crear Taller_Partes formateado, añadir partes solo con append/write en la siguiente fila vacía; no volver a escribir cabeceras.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título de la hoja" }
            },
            required: ["title"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_read",
          description: "Lee datos de una hoja de cálculo.",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "ID de la hoja" },
              range: { type: "string", description: "Rango (ej: 'Hoja1!A1:B10')" }
            },
            required: ["spreadsheet_id", "range"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_write",
          description: "Escribe o actualiza datos en una hoja de cálculo. values DEBE ser una matriz 2D (array de arrays: [[fila1_col1, fila1_col2], [fila2_col1, fila2_col2]]). Está estrictamente prohibido pasar strings con punto y coma (';') o texto plano para matrices. IMPORTANTE: sheets_write SOLO sobrescribe las celdas del rango indicado (p.ej. A1:J3) y NO borra ni limpia columnas existentes a la derecha (como K1); si quieres añadir o eliminar una columna, usa sheets_add_column o sheets_delete_column. Tras crear Taller_Partes formateado, añadir partes solo con append/write en la siguiente fila vacía (ej: 'A3'); no volver a escribir cabeceras.",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "ID de la hoja de cálculo" },
              range: { type: "string", description: "Rango donde escribir (ej: 'A3', 'A1:O2', 'Hoja1!A1')" },
              values: {
                type: "array",
                description: "Matriz 2D de datos (array de arrays). Cada elemento es una fila de celdas. Ejemplo: [['Col1', 'Col2'], ['Val1', 'Val2']]. PROHIBIDO pasar strings con punto y coma o texto plano CSV.",
                items: {
                  type: "array",
                  items: {
                    type: "string",
                    description: "Valor de la celda individual"
                  }
                }
              }
            },
            required: ["spreadsheet_id", "range", "values"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_add_column",
          description: "Añade una nueva columna al final de la fila de cabeceras (Fila 1) de una hoja de Google Sheets existente SIN sobrescribir ninguna columna existente (ej: sin pisar Link Meet) y aplica automáticamente la cabecera corporativa homogénea (#1a365d, texto blanco negrita centrado, bordes y wrap si es Observaciones/Notas). Úsala SIEMPRE que el usuario pida añadir una columna nueva (como 'Observaciones') a una hoja ya creada.",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "ID real de la hoja de cálculo" },
              column_name: { type: "string", description: "Nombre exacto de la columna nueva a añadir (ej: 'Observaciones')" }
            },
            required: ["spreadsheet_id", "column_name"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_delete_column",
          description: "Elimina físicamente una columna completa (valores, cabecera azul, bordes y ancho) de una hoja de Google Sheets existente por su nombre de cabecera (ej: 'Enlace PDF Propuesta') o letra de columna (ej: 'K'). Úsala SIEMPRE que el usuario pida borrar, quitar o eliminar una columna/casilla; PROHIBIDO intentar borrar columnas reescribiendo A1:J con sheets_write.",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "ID real de la hoja de cálculo" },
              column_name: { type: "string", description: "Nombre exacto (o parcial único) de la cabecera o letra de columna a eliminar (ej: 'Enlace PDF Propuesta' o 'K')" }
            },
            required: ["spreadsheet_id", "column_name"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_append",
          description: "Añade una o más filas de datos al final de una hoja de cálculo existente. Para Taller_Partes el orden de columnas es ESTRICTO (15 campos): [ID, Fecha, Cliente, Teléfono, Matrícula, Marca/Modelo, Km, Avería, Diagnóstico, Presupuesto_neto, IVA, Total, Estado, Notas, Link_fotos]. PROHIBIDO meter combustible o año en Avería o Diagnóstico; deben ir en Notas. Tras crear Taller_Partes formateado, añadir partes solo con append/write en la siguiente fila vacía; no volver a escribir cabeceras (solo la fila de datos 1x15).",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "ID de la hoja de cálculo" },
              range: { type: "string", description: "Rango orientativo de columnas (ej: 'A:O' o 'Sheet1!A:O')" },
              values: {
                type: "array",
                description: "Matriz 2D de filas a añadir (array de arrays). Cada fila es un array con las 15 celdas individuales. Ejemplo: [['PARTE-001', '2026-10-25', 'Cliente', ...]]. PROHIBIDO pasar un string con punto y coma o cadena plana.",
                items: {
                  type: "array",
                  items: {
                    type: "string",
                    description: "Valor de la celda individual"
                  }
                }
              }
            },
            required: ["spreadsheet_id", "values"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_create_invoice",
          description: "HERRAMIENTA OBLIGATORIA Y ATÓMICA para crear o modificar facturas adaptadas al sector (`template_type`: agencia_ia, clinica_dental, reformas, taller, inmobiliaria, asesoria, servicios) y tipo fiscal (`invoice_type`: ordinaria, proforma, rectificativa, simplificada, recurrente, exenta). CRÍTICO: OMITE `spreadsheet_id` si es una factura nueva o para otro cliente; NUNCA pases un ID de CRM ni de un presupuesto ajeno. Al responder incluye [Nombre](https://docs.google.com/spreadsheets/d/ID/edit).",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "SOLO el ID de una factura EXISTENTE de ESE MISMO cliente a modificar in-place; PROHIBIDO pasar IDs de CRM, Leads o presupuestos de otro cliente (omitir para crear factura nueva)." },
              title: { type: "string", description: "Título de la hoja de cálculo de la factura (obligatorio al crear; opcional al actualizar in-place)" },
              invoice_type: {
                type: "string",
                enum: ["ordinaria", "proforma", "rectificativa", "simplificada", "recurrente", "exenta"],
                description: "Tipo legal/fiscal de factura (ordinaria por defecto, exenta=0% IVA p.ej. clínica dental, proforma, rectificativa, simplificada, recurrente)"
              },
              template_type: {
                type: "string",
                enum: ["agencia_ia", "clinica_dental", "reformas", "taller", "inmobiliaria", "asesoria", "servicios"],
                description: "Sector o plantilla visual/columnar de la factura (se autodetecta del perfil y petición si se omite)"
              },
              tax_rate: { type: "number", description: "Porcentaje de IVA (ej: 21, 10, 4, 0). Por defecto 21 (0 si exenta/clinica_dental, 10 si reformas)." },
              irpf_rate: { type: "number", description: "Retención IRPF opcional en % (ej: 15 o 7 para autónomos/agencias/asesores)" },
              billing_period: { type: "string", description: "Periodo facturado (para facturas recurrentes o mantenimiento mensual, ej: 'Diciembre 2026')" },
              payment_terms: { type: "string", description: "Forma de pago o IBAN" },
              rectified_number: { type: "string", description: "Número de factura original que se rectifica (solo en rectificativa)" },
              rectification_reason: { type: "string", description: "Motivo de rectificación o abono (solo en rectificativa)" },
              note: { type: "string", description: "Nota legal o fiscal al pie opcional" },
              number: { type: "string", description: "Número de la factura (ej: '001', opcional)" },
              date: { type: "string", description: "Fecha de la factura (ej: '2026-10-31', opcional; por defecto usa =HOY())" },
              issuer: {
                type: "object",
                description: "Datos del emisor opcionales (name, nif, address, phone, email)",
                properties: {
                  name: { type: "string" },
                  nif: { type: "string" },
                  address: { type: "string" },
                  phone: { type: "string" },
                  email: { type: "string" }
                }
              },
              client: {
                type: "object",
                description: "Datos del cliente opcionales (name, nif, address, phone, email)",
                properties: {
                  name: { type: "string" },
                  nif: { type: "string" },
                  address: { type: "string" },
                  phone: { type: "string" },
                  email: { type: "string" }
                }
              },
              items: {
                type: "array",
                description: "Conceptos/líneas opcionales de la factura",
                items: {
                  type: "object",
                  properties: {
                    unit: { type: "number" },
                    description: { type: "string" },
                    unit_price: { type: "number" },
                    category: { type: "string", description: "Modalidad (Setup/Mensual), Pieza dental, Capítulo de obra o Área" }
                  },
                  required: ["description"]
                }
              },
              extra_fields: {
                type: "array",
                description: "Campos adicionales opcionales en cabecera (ej: [{ label: 'IBAN', value: 'ES...' }])",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    value: { type: "string" }
                  },
                  required: ["label", "value"]
                }
              },
              locale: { type: "string", enum: ["es", "en"], description: "Locale de fórmulas ('es' por defecto con SUMA/HOY y coma decimal; fallback automático a 'en' si falla)" }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "sheets_create_budget",
          description: "HERRAMIENTA OBLIGATORIA Y ATÓMICA para crear o modificar presupuestos/proformas adaptados por sector (`template_type`: agencia_ia, clinica_dental, reformas, taller, inmobiliaria, asesoria, servicios) con cálculo automático. NUNCA uses campos de taller (vehículo/matrícula) si el negocio es agencia IA, clínica dental, reformas o servicios. CRÍTICO: OMITE `spreadsheet_id` al crear un presupuesto nuevo o para otro cliente; NUNCA pases el `spreadsheet_id` de un CRM (`Silvania Leads CRM...`), `Leads y Citas Agendadas` ni `Taller_Partes`. Pasa SIEMPRE `items` coherentes con lo que pidió el cliente.",
          parameters: {
            type: "object",
            properties: {
              spreadsheet_id: { type: "string", description: "SOLO para modificar/rectificar un presupuesto YA EXISTENTE de ESE MISMO cliente. PROHIBIDO pasar IDs de CRM, Leads o de otro cliente; omite este campo para crear un presupuesto nuevo." },
              title: { type: "string", description: "Título de la hoja (ej: 'Presupuesto_Mantenimiento_Web_Silvania')" },
              template_type: {
                type: "string",
                enum: ["agencia_ia", "clinica_dental", "reformas", "taller", "inmobiliaria", "asesoria", "servicios"],
                description: "Sector de la plantilla: agencia_ia (Silvania/Web/IA), clinica_dental (tratamientos/piezas/exento IVA), reformas (capítulos/mediciones/10% IVA), taller (vehículo/matrícula/km), inmobiliaria, asesoria, servicios."
              },
              company: { type: "string", description: "Nombre de la empresa emisora (ej: 'SILVANIA AI', 'Clínica Dental Sonrisa', etc.)" },
              number: { type: "string", description: "Número o código de presupuesto (ej: 'P-001')" },
              date: { type: "string", description: "Fecha del presupuesto (ej: '21/10/2026')" },
              client: { type: "string", description: "Nombre del cliente o paciente" },
              project: { type: "string", description: "Proyecto / Especialista / Dirección de obra / Inmueble / Asunto" },
              reference: { type: "string", description: "Alcance / Nº Historia / Plazo estimado / Operación / NIF" },
              validity: { type: "string", description: "Validez de la oferta (ej: '15 días naturales')" },
              payment_terms: { type: "string", description: "Forma de pago o hitos (ej: '50% inicio / Cuota mensual')" },
              email: { type: "string", description: "Email de contacto del cliente" },
              vehicle: { type: "string", description: "Solo para template_type='taller': Vehículo o modelo" },
              plate: { type: "string", description: "Solo para template_type='taller': Matrícula del vehículo" },
              phone: { type: "string", description: "Teléfono de contacto" },
              km: { type: "string", description: "Solo para template_type='taller': Kilometraje" },
              extra_fields: {
                type: "array",
                description: "Campos personalizados extra en la ficha (ej: Dirección, NIF, Observaciones)",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    value: { type: "string" }
                  },
                  required: ["label", "value"]
                }
              },
              items: {
                type: "array",
                description: "Lista de partidas o conceptos específicos del presupuesto (incluye siempre conceptos acordes a la avería/servicio pedido por el cliente; si no dio importes exactos, pon partidas de diagnosis/revisión con 0 o tarifa orientativa para no caer en ejemplos genéricos)",
                items: {
                  type: "object",
                  properties: {
                    unit: { type: "number", description: "Cantidad / Horas / Sesiones / Medición (por defecto 1)" },
                    description: { type: "string", description: "Descripción de la partida, tratamiento o servicio" },
                    periodicity: { type: "string", description: "Solo agencia_ia/servicios: 'Pago único (Setup)', 'Mensual', 'Anual'" },
                    category: { type: "string", description: "Columna sectorial: Modalidad, Pieza/Arcada, Capítulo/Gremio, Inmueble o Área" },
                    unit_price: { type: "number", description: "Precio unitario o tarifa en euros" },
                    total: { type: "number", description: "Importe total de la partida en euros si no se pasa unit_price" }
                  },
                  required: ["description"]
                }
              },
              note: { type: "string", description: "Nota explicativa o condiciones al pie" },
              include_iva: { type: "boolean", description: "Si desglosa Subtotal, IVA y Total (por defecto true en agencia_ia/reformas/servicios, false en clinica_dental/taller)" },
              tax_rate: { type: "number", description: "Porcentaje de IVA (ej: 21, 10, 4, 0)" },
              irpf_rate: { type: "number", description: "Retención IRPF opcional en % (ej: 15)" },
              locale: { type: "string", enum: ["es", "en"], description: "Locale para fórmulas de Sheets ('es' para SUMA, 'en' para SUM)" }
            }
          }
        }
      },
      // ─── SKILLS ───
      {
        type: "function",
        function: {
          name: "search_skills",
          description: "Busca habilidades (skills) para el agente en el catálogo local y global.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Palabra clave para buscar habilidades" },
              limit: { type: "number", description: "Máximo de resultados" }
            },
            required: ["query"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "get_skill",
          description: "Obtiene los detalles y archivos de una habilidad específica por su ID.",
          parameters: {
            type: "object",
            properties: {
              id: { type: "string", description: "ID de la habilidad" }
            },
            required: ["id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "install_skill",
          description: "Instala una habilidad en el sistema del agente para que pueda usarla.",
          parameters: {
            type: "object",
            properties: {
              id: { type: "string", description: "ID de la habilidad a instalar" }
            },
            required: ["id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "create_skill",
          description: "Crea una nueva skill en Drive (carpeta + SKILL.md). Usa esta herramienta cuando el usuario pida crear una skill y la petición sea suficientemente clara. Debes generar un SKILL.md completo con valores por defecto razonables a partir de la descripción del usuario. NO pidas confirmación ni detalles adicionales a menos que la petición sea demasiado vaga (ej: solo 'crea una skill').",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Nombre técnico de la skill en kebab-case (ej: 'rrhh-perfil-contratacion')" },
              description: { type: "string", description: "Descripción corta del propósito de la habilidad" },
              instructions: { type: "string", description: "(Opcional) Instrucciones adicionales. Si no se proporcionan, genera unas buenas por defecto." }
            },
            required: ["name", "description"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "load_skill",
          description: "Carga el contenido de las instrucciones (SKILL.md) de una habilidad específica instalada.",
          parameters: {
            type: "object",
            properties: {
              skillName: { type: "string", description: "Nombre o ID de la habilidad a cargar" }
            },
            required: ["skillName"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "load_skills",
          description: "Carga todas las habilidades instaladas en el contexto del agente para conocer sus capacidades actuales.",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "analyze_image",
          description: "Analiza una imagen guardada en Google Drive usando visión artificial.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "ID del archivo en Google Drive" },
              prompt: { type: "string", description: "Pregunta específica sobre la imagen (opcional)" }
            },
            required: ["file_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "analyze_document",
          description: "Analiza el contenido de un documento (PDF, CSV, JSON, MD, TXT) en Google Drive usando capacidades avanzadas de lectura y comprensión de documentos.",
          parameters: {
            type: "object",
            properties: {
              file_id: { type: "string", description: "ID del archivo de documento en Google Drive" },
              prompt: { type: "string", description: "Pregunta específica, resumen o instrucciones de análisis para el documento (opcional)" }
            },
            required: ["file_id"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "generate_authorization_link",
          description: "Genera el enlace OAuth para VINCULAR o CAMBIAR la cuenta de Google (/auth). SOLO usar si la cuenta NO está vinculada o si el usuario pide explícitamente vincular, autorizar o cambiar de cuenta. NO usar para dar acceso web a Google Drive, Google Calendar o Gmail cuando el usuario solo pide abrir o ver la interfaz de su cuenta ya vinculada.",
          parameters: { type: "object", properties: {} }
        }
      },
      // ─── MEMORIA E HISTORIAL ───
      {
        type: "function",
        function: {
          name: "memory_get_summary",
          description: "Obtiene el resumen consolidado y los puntos clave de las conversaciones anteriores guardadas en Drive.",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_update_summary",
          description: "Actualiza el resumen y los puntos clave de la memoria persistente en Google Drive.",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string", description: "Nuevo resumen consolidado de las conversaciones" },
              keyPoints: { type: "array", items: { type: "string" }, description: "Lista de puntos clave o datos importantes (opcional)" }
            },
            required: ["summary"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_list_history",
          description: "Lista todos los días de conversaciones guardados en el historial de Google Drive (silvania/historial/...).",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_read_day",
          description: "Lee y devuelve el historial de mensajes de un día específico guardado en Drive.",
          parameters: {
            type: "object",
            properties: {
              year: { type: "string", description: "Año de la conversación (ej: '2026')" },
              month: { type: "string", description: "Mes de la conversación (ej: '07')" },
              day: { type: "string", description: "Día de la conversación (ej: '19')" }
            },
            required: ["year", "month", "day"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_search_by_topic",
          description: "Busca exhaustivamente en la memoria persistente e historial de conversaciones por un tema, situación o palabra clave específica (ej: 'situación sentimental', 'finanzas', 'embargo', 'proyecto Silvania').",
          parameters: {
            type: "object",
            properties: {
              topic: { type: "string", description: "Tema, situación o palabras clave a buscar en el historial de memoria." }
            },
            required: ["topic"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_save_topic",
          description: "Guarda o actualiza un archivo de tema específico en la carpeta silvania/temas/ (ej: 'familia', 'proyectos', 'finanzas'). Úsala para estructurar y persistir información clave sobre un tema específico.",
          parameters: {
            type: "object",
            properties: {
              topicName: { type: "string", description: "Nombre del tema (ej: 'familia', 'proyectos', 'finanzas')" },
              content: { type: "string", description: "Contenido detallado en formato JSON estructurado o texto para guardar sobre el tema." }
            },
            required: ["topicName", "content"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_get_diagnostics",
          description: "Obtiene un reporte detallado del estado y organización de la memoria del usuario, incluyendo los archivos reales en silvania/temas/ y el estado de memoria_conversacion.json.",
          parameters: { type: "object", properties: {} }
        }
      },
      {
        type: "function",
        function: {
          name: "memory_list_folder",
          description: "Lista el contenido de cualquier carpeta de Google Drive (como 'historial', 'silvania', '2026', '07', etc.) resolviendo su nombre a su ID real de Drive.",
          parameters: {
            type: "object",
            properties: {
              folderNameOrId: { type: "string", description: "Nombre o ID de la carpeta a listar (ej: 'historial', 'silvania', '2026', '07')." }
            },
            required: ["folderNameOrId"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "unipile_whatsapp_qr",
          description: "Genera un enlace seguro o código QR de Unipile (Hosted Auth) para que el usuario vincule su cuenta de WhatsApp (o LinkedIn si es admin) a Silvania CoreAgent.",
          parameters: {
            type: "object",
            properties: {
              provider: { type: "string", enum: ["WHATSAPP", "LINKEDIN"], description: "Plataforma a vincular (por defecto WHATSAPP)." }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "user_profile_update",
          description: `Guarda de forma persistente e incremental datos reales aportados por el usuario en lenguaje natural, voz o prompts sin borrar campos previos ni inventar nada. Escribe en silvania/negocio/, silvania/coreagent/${userCaps?.modules.setter ? ", silvania/setter/" : ""}${userCaps?.modules.marketing ? " y silvania/marketing/marca_y_reglas.md" : ""} según el plan activo.`,
          parameters: {
            type: "object",
            properties: {
              target_module: { type: "string", enum: targetModulesEnum, description: "Módulo destino o 'auto' para actualizar el perfil principal y rellenar huecos vacíos en módulos habilitados" },
              role: { type: "string", description: "Rol activo: ejecutivo, marketing, soporte, investigador o custom" },
              custom_role_label: { type: "string", description: "Etiqueta personalizada si role='custom'" },
              user_name: { type: "string", description: "Nombre personal del usuario y trato preferido" },
              cargo: { type: "string", description: "Cargo o rol profesional del usuario" },
              firma_correos: { type: "string", description: "Firma o cierre preferido para correos electrónicos" },
              nombre_marca: { type: "string", description: "Nombre de la empresa, marca o proyecto del usuario" },
              sector_actividad: { type: "string", description: "Sector o actividad a la que se dedica" },
              que_ofrece: { type: "string", description: "Productos o servicios principales" },
              cliente_ideal: { type: "string", description: "Público objetivo o tipo de clientes" },
              canal_web: { type: "string", description: "Web principal o canal de captación" },
              ubicacion_idioma: { type: "string", description: "Ciudad, país o idioma habitual" },
              tono_preferido: { type: "string", description: "Estilo de trato o comunicación preferida" },
              objetivo_principal: { type: "string", description: "Objetivo principal actual del usuario" },
              tareas_prioritarias: { type: "string", description: "Procesos o tareas que más quiere automatizar" },
              reto_cuello_botella: { type: "string", description: "Reto o cuello de botella que le quita tiempo" },
              reglas_operativas: { type: "string", description: "Preferencias o reglas de trabajo" },
              language: { type: "string", description: "Idioma preferido (ej: es, en)" },
              timezone: { type: "string", description: "Zona horaria IANA (ej: Europe/Madrid)" },
              ...setterSchemaProps,
              ...mktSchemaProps
            }
          }
        }
      }

    ];

    if (userCaps?.modules.marketing) {
      tools.push({
        type: "function",
        function: {
          name: "send_video_to_marketing_hitl",
          description:
            "Envía un vídeo MP4 ya renderizado con create_motion_summary_video (o un MP4 en Drive mediante drive_file_id) directamente a Silvania Marketing Studio en modo Human-in-the-Loop (HITL) SIN re-renderizar el vídeo, generando la tarjeta interactiva de revisión en Telegram con botón '🚀 Aprobar y Publicar', vista previa y textos para redes sociales. NUNCA auto-publica ni digas que ya está publicado: tras llamarla indica al usuario que pulse '🚀 Aprobar y Publicar' en Telegram.",
          parameters: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Título opcional para el vídeo en YouTube y cabecera de los posts."
              },
              topic: {
                type: "string",
                description: "Tema o ángulo opcional para redactar los copys si no se proporciona custom_text."
              },
              custom_text: {
                type: "string",
                description: "Texto o copy personalizado que el usuario quiere publicar acompañando al vídeo en redes sociales."
              },
              drive_file_id: {
                type: "string",
                description: "ID opcional de archivo .mp4 en Google Drive (si se omite, toma automáticamente el último vídeo Motion generado para este usuario)."
              },
              aspect_ratio: {
                type: "string",
                enum: ["16:9", "9:16"],
                description: "Orientación del vídeo (16:9 horizontal por defecto o 9:16 vertical para Shorts/Reels/TikTok)."
              }
            }
          }
        }
      });
    }

    if (userIsBeta) {
      tools.push(
        {
          type: "function",
          function: {
            name: "google_workspace",
            description: "Ejecuta comandos directos del CLI 'gog' para Google Workspace (drive, gmail, calendar, sheets).",
            parameters: {
              type: "object",
              properties: {
                command: { type: "string", description: "Comando gog (ej: 'drive ls', 'gmail list')" }
              },
              required: ["command"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "gmail_list",
            description: "Lista los correos más recientes de Gmail (recibidos o enviados, solo tier Beta). Si el usuario pide el último correo enviado, usa folder='sent'.",
            parameters: {
              type: "object",
              properties: {
                max_results: { type: "number", description: "Máximo correos a mostrar (default 10)" },
                folder: { type: "string", enum: ["inbox", "sent", "all"], description: "Bandeja a listar: 'inbox' (recibidos), 'sent' (enviados) o 'all'" },
                query: { type: "string", description: "Filtro opcional de Gmail (ej: 'in:sent', 'to:cliente@ejemplo.com')" }
              }
            }
          }
        },
        {
          type: "function",
          function: {
            name: "gmail_search",
            description: "Busca correos en Gmail usando filtros (ej: 'in:sent', 'to:vivian@...', 'from:google', 'subject:factura') (solo tier Beta).",
            parameters: {
              type: "object",
              properties: {
                query: { type: "string", description: "Consulta de búsqueda de Gmail (usa 'in:sent' para enviados)" },
                max_results: { type: "number", description: "Máximo correos a mostrar" }
              },
              required: ["query"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "gmail_thread",
            description: "Obtiene el contenido completo de un hilo o correo de Gmail por su ID (solo tier Beta).",
            parameters: {
              type: "object",
              properties: {
                thread_id: { type: "string", description: "ID del hilo/mensaje" }
              },
              required: ["thread_id"]
            }
          }
        }
      );
    }

    tools.push(
      {
        type: "function",
        function: {
          name: "leads_crm_ensure",
          description:
            "Comprueba o crea una única vez la hoja CRM en Google Sheets dentro de silvania/ con cabeceras (Fecha | Nombre | Canal | Tipo | Empresa_Headline | Estado | Proximo_paso | Notas | Link_o_contacto | Observaciones). Si se pasa `vertical` (ej. clinica_dental, taller, reformas, estetica, agencia_ia) o `title`, separa el CRM por negocio/vertical. Si Sheets no está disponible devuelve error limpio; NUNCA digas que se creó si devuelve error.",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Título explícito opcional (ej. 'CRM Clínica Dental Sonrisa')." },
              vertical: { type: "string", description: "Vertical/negocio opcional para CRM separado (clinica_dental, taller, reformas, estetica, agencia_ia, inmobiliaria, asesoria, servicios)." }
            }
          }
        }
      },
      {
        type: "function",
        function: {
          name: "leads_crm_upsert",
          description:
            "Inserta o actualiza en lote (1 batch) una fila en CRM de Leads por Link_o_contacto o Nombre+Canal. Guarda las necesidades concretas para presupuestar en `observaciones` (Col J) y el seguimiento operativo en `notas` (Col H). Estados permitidos: nuevo, en_conversacion, demo_propuesta, demo_agendada, no_interesado, partner, follow_up. PROHIBIDO afirmar '✅ guardado en CRM' si devuelve error o no se ejecutó.",
          parameters: {
            type: "object",
            properties: {
              nombre: { type: "string", description: "Nombre completo del lead." },
              canal: { type: "string", description: "Canal: LinkedIn, WhatsApp, Web o Telegram." },
              tipo: { type: "string", description: "Clasificación/segmento (ej: A, B, C, Setter, Handoff, clinica_dental)." },
              empresa_headline: { type: "string", description: "Empresa o titular profesional." },
              estado: {
                type: "string",
                enum: ["nuevo", "en_conversacion", "demo_propuesta", "demo_agendada", "no_interesado", "partner", "follow_up"],
                description: "Estado del lead en el pipeline."
              },
              proximo_paso: { type: "string", description: "Siguiente acción acordada o pendiente." },
              notas: { type: "string", description: "Eventos del embudo o hitos (no mezclar con la necesidad técnica/médica)." },
              observaciones: { type: "string", description: "Necesidad concreta recogida del cliente para poder presupuestar (tratamiento dental, avería/matrícula, metros de reforma, etc.)." },
              link_o_contacto: { type: "string", description: "URL de LinkedIn, providerId, teléfono o email." },
              vertical: { type: "string", description: "Vertical/negocio opcional para aislar en su propio CRM (ej. clinica_dental, taller, reformas, estetica, agencia_ia)." },
              title: { type: "string", description: "Título explícito opcional de hoja CRM." }
            },
            required: ["nombre", "canal", "estado"]
          }
        }
      }
    );

    if (isAdmin || userCaps?.modules.setter || (userCaps && hasExternalChannelsAccess(userCaps))) {
      tools.push(
        {
          type: "function",
          function: {
            name: "whatsapp_prospection_prepare",
            description:
              "Prepara una tarjeta de aprobación HITL en Telegram con el botón '✅ Enviar WhatsApp ahora' y enlace wa.me antes de iniciar una conversación en frío por WhatsApp vía Unipile. Valida que sea móvil real (rechaza fijos 8XX/9XX y URLs de Maps), comprueba sesión WhatsApp conectada, tope diario anti-baneo y enfriamiento de 14 días. Úsala SIEMPRE antes de disparar un primer mensaje en frío salvo que el usuario ya haya confirmado explícitamente ese envío.",
            parameters: {
              type: "object",
              properties: {
                phone: { type: "string", description: "Teléfono móvil WhatsApp (ej: '+34654170769' o enlace wa.me). Prohibido pasar fijos 9XX/8XX." },
                lead_name: { type: "string", description: "Nombre del contacto o estudio/empresa." },
                company: { type: "string", description: "Nombre de empresa o estudio (opcional)." },
                website: { type: "string", description: "Web oficial verificada con read_url." },
                sector: { type: "string", description: "Vertical/sector opcional (agencia_ia, clinica_dental, reformas, taller, asesoria, etc.)." },
                observations: { type: "string", description: "Qué hallazgo concreto se detectó en su web/necesidad para personalizar la prospección." },
                message: { type: "string", description: "Texto breve y natural de primer contacto personalizado." }
              },
              required: ["phone", "lead_name", "message"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "whatsapp_send_outreach",
            description:
              "Inicia físicamente una nueva conversación por WhatsApp vía Unipile (`POST /api/v1/chats`) enviando el primer mensaje a un móvil verificado y registrándolo en SQLite + Silvania Leads CRM (`estado='en_conversacion'`). Si `confirm_send` no es true y no había borrador HITL previo, creará tarjeta de aprobación HITL sin enviar todavía. PROHIBIDO afirmar que el WhatsApp se envió sin recibir `sent: true` de esta herramienta.",
            parameters: {
              type: "object",
              properties: {
                draft_id: { type: "string", description: "ID del borrador HITL pendiente (si ya se preparó con whatsapp_prospection_prepare)." },
                phone: { type: "string", description: "Teléfono móvil WhatsApp (ej: '+34654170769')." },
                lead_name: { type: "string", description: "Nombre del contacto o empresa." },
                company: { type: "string", description: "Empresa." },
                website: { type: "string", description: "Web oficial verificada." },
                sector: { type: "string", description: "Vertical/sector para CRM." },
                observations: { type: "string", description: "Observación concreta del lead." },
                message: { type: "string", description: "Texto del mensaje a enviar." },
                confirm_send: { type: "boolean", description: "Pon true SOLO cuando el usuario haya confirmado expresamente enviar ahora este primer mensaje por WhatsApp." }
              }
            }
          }
        }
      );
    }

    if (isMarketingAdmin && config.linkedinAuto.enabled) {
      tools.push(
        {
          type: "function",
          function: {
            name: "linkedin_list_invitations",
            description:
              "Lista las invitaciones pendientes recibidas en LinkedIn vía Unipile (nombre, headline, profileUrl/id, mutuals si existen, invitationId). NUNCA inventes invitaciones: usa solo el resultado real role=tool; si Unipile falla o LinkedIn está STOPPED devuelve el error.",
            parameters: {
              type: "object",
              properties: {
                limit: { type: "number", description: "Máximo de invitaciones a listar (1-100, default 20)." },
                cursor: { type: "string", description: "Cursor de paginación opcional." }
              }
            }
          }
        },
        {
          type: "function",
          function: {
            name: "linkedin_classify_profile",
            description:
              "Clasifica un perfil de LinkedIn en clase A (pyme operativa con citas), B (partner IA/automatización/productividad B2B) o C (resto/spam/inmobiliario individual masivo) con decisión ACEPTAR/IGNORAR/SOLO_AGRADECER y motivo.",
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "Nombre del perfil." },
                headline: { type: "string", description: "Titular o descripción del perfil en LinkedIn." },
                invitation_text: { type: "string", description: "Nota opcional incluida en la invitación." }
              },
              required: ["name", "headline"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "linkedin_accept_invitation",
            description:
              "Acepta una invitación recibida en LinkedIn vía Unipile SOLO si el perfil es clase A (o B si includeB=true). NUNCA acepta clase C ni supera el tope diario. PROHIBIDO afirmar que se aceptó sin output role=tool exitoso.",
            parameters: {
              type: "object",
              properties: {
                invitation_id: { type: "string", description: "ID de la invitación recibida." },
                includeB: { type: "boolean", description: "Si true, permite aceptar también clase B (partner IA). Default false." },
                name: { type: "string", description: "Nombre del invitador (opcional si se listó antes)." },
                headline: { type: "string", description: "Headline del invitador (opcional si se listó antes)." }
              },
              required: ["invitation_id"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "linkedin_send_message",
            description:
              "Envía el primer mensaje directo de LinkedIn (máx. 520 caracteres, SIN precios) SOLO tras aceptar en esta tanda o si ya es contacto de 1er grado, respetando tope diario. PROHIBIDO afirmar que se envió sin output role=tool exitoso.",
            parameters: {
              type: "object",
              properties: {
                profile_id: { type: "string", description: "providerId / profileId del contacto en LinkedIn." },
                text: { type: "string", description: "Texto del mensaje (opcional: si se omite genera plantilla sin precios <=520 chars)." },
                name: { type: "string", description: "Nombre del contacto para personalizar plantilla si no se pasa text." },
                headline: { type: "string", description: "Titular/sector del contacto para personalizar plantilla." }
              },
              required: ["profile_id"]
            }
          }
        },
        {
          type: "function",
          function: {
            name: "linkedin_run_invite_batch",
            description:
              "Orquesta un lote autónomo anti-ban de LinkedIn vía Unipile: lista invitaciones recibidas, clasifica A/B/C, acepta A (y B solo si includeB=true), envía primer mensaje sin precios, aplica retardos entre acciones y topes diarios en SQLite y envía resumen al admin en Telegram. PROHIBIDO afirmar éxito sin output role=tool.",
            parameters: {
              type: "object",
              properties: {
                maxAccept: { type: "number", description: "Máximo de aceptaciones en este lote (capado al límite diario, default 5)." },
                maxMessage: { type: "number", description: "Máximo de mensajes en este lote (capado al límite diario, default 5)." },
                includeB: { type: "boolean", description: "Si true incluye perfiles B (partners IA). Default false." }
              }
            }
          }
        }
      );
    }

    if (isAdmin) {
      tools.push({
        type: "function",
        function: {
          name: "execute_command",
          description: "Ejecuta un comando en la terminal del sistema. Úsalo con precaución.",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string", description: "El comando a ejecutar" }
            },
            required: ["command"]
          }
        }
      });
    }

    const openRouterModels = buildUniqueModels([targetModel, ...OPENROUTER_CHAT_FALLBACKS]);
    const openRouterMessages = compactMessagesForContext(messages, {
      maxHistoryMsgChars: 3500,
      maxCurrentUserMsgChars: 18000,
      maxToolMsgChars: 10000,
    });
    let lastError: any = null;
    let creditExhausted = false;

    const maxTokensCap = userContextStore.getStore()?.maxTokens;

    if (config.llm.openRouterKey) {
      for (const orModel of openRouterModels) {
        try {
          console.log(`🤖 [LLM] Usando OpenRouter (${orModel})...`);
          const response = await openRouter.chat.completions.create({
            messages: openRouterMessages,
            model: orModel,
            temperature: 0.5,
            tools,
            ...(maxTokensCap ? { max_tokens: maxTokensCap } : {}),
          });
          return response.choices[0].message;
        } catch (error: any) {
          lastError = error;
          if (isOpenRouterCreditsError(error)) {
            creditExhausted = true;
            console.warn(`💳 [LLM] Créditos de OpenRouter agotados o insuficientes (${orModel}). Saltando a Groq.`);
            break;
          }
          console.warn(`⚠️ OpenRouter (${orModel}) falló:`, error.message);
        }
      }
    }

    if (config.llm.groqKey) {
      const groqMessages = prepareGroqMessages(messages, 10);
      for (const groqModel of GROQ_ACTIVE_MODELS) {
        try {
          console.log(`🤖 [LLM] Intentando Groq (${groqModel})...`);
          const response = await groq.chat.completions.create({
            messages: groqMessages as any,
            model: groqModel,
            temperature: 0.5,
            tools,
            ...(maxTokensCap ? { max_tokens: maxTokensCap } : {}),
          });
          const msg = response.choices[0].message;
          delete (msg as any).refusal;
          if (msg?.content) {
            msg.content = stripThinkingTags(msg.content);
          }
          return msg;
        } catch (groqErr: any) {
          lastError = groqErr;
          console.warn(`⚠️ Groq (${groqModel}) falló:`, groqErr.message);
        }
      }
    }

    console.error("❌ Todos los modelos de LLM fallaron:", lastError?.message || "Sin proveedores");
    throw decorateLlmError(lastError, creditExhausted, "No hay modelos LLM disponibles");
  },

  async chatWithoutTools(messages: any[], model?: string): Promise<string> {
    const openRouterModels = buildUniqueModels([
      model || config.llm.openRouterModel,
      ...OPENROUTER_CHAT_FALLBACKS,
    ]);
    const openRouterMessages = compactMessagesForContext(messages, {
      maxHistoryMsgChars: 3500,
      maxCurrentUserMsgChars: 18000,
      maxToolMsgChars: 10000,
    });
    let lastError: any = null;
    let creditExhausted = false;

    const maxTokensCap = userContextStore.getStore()?.maxTokens;

    if (config.llm.openRouterKey) {
      for (const orModel of openRouterModels) {
        try {
          console.log(`🤖 [LLM] Chat sin herramientas usando OpenRouter (${orModel})...`);
          const response = await openRouter.chat.completions.create({
            messages: openRouterMessages,
            model: orModel,
            temperature: 0.3,
            ...(maxTokensCap ? { max_tokens: maxTokensCap } : {}),
          });
          return stripThinkingTags(response.choices[0].message.content || "");
        } catch (error: any) {
          lastError = error;
          if (isOpenRouterCreditsError(error)) {
            creditExhausted = true;
            console.warn(`💳 [LLM] Créditos de OpenRouter agotados (${orModel}). Saltando a Groq.`);
            break;
          }
          console.warn(`⚠️ OpenRouter sin herramientas (${orModel}) falló:`, error.message);
        }
      }
    }

    if (config.llm.groqKey) {
      const groqMessages = prepareGroqMessages(messages, 12);
      for (const groqModel of GROQ_ACTIVE_MODELS) {
        try {
          console.log(`🤖 [LLM] Chat sin herramientas usando Groq (${groqModel})...`);
          const groqRes = await groq.chat.completions.create({
            messages: groqMessages as any,
            model: groqModel,
            temperature: 0.3,
            ...(maxTokensCap ? { max_tokens: maxTokensCap } : {}),
          });
          return stripThinkingTags(groqRes.choices[0].message.content || "");
        } catch (groqErr: any) {
          lastError = groqErr;
          console.warn(`⚠️ Groq sin herramientas (${groqModel}) falló:`, groqErr.message);
        }
      }
    }

    console.error("❌ Todos los fallbacks de chat sin herramientas fallaron:", lastError?.message || "Sin proveedores");
    throw decorateLlmError(lastError, creditExhausted, "No hay modelos LLM disponibles");
  },

  async chatEva(messages: any[]): Promise<string> {
    const evaOpenRouterModels = buildUniqueModels([
      "openai/gpt-4o-mini",
      "google/gemini-3.5-flash-lite",
      "google/gemini-2.5-flash-lite",
      "meta-llama/llama-3.3-70b-instruct",
    ]);
    let lastError: any = null;

    if (config.llm.openRouterKey) {
      for (const evaModel of evaOpenRouterModels) {
        try {
          console.log(`🤖 [Eva LLM] Usando OpenRouter (${evaModel})...`);
          const response = await openRouter.chat.completions.create({
            messages,
            model: evaModel,
            temperature: 0.4,
          });
          return stripThinkingTags(response.choices[0]?.message?.content || "");
        } catch (err: any) {
          lastError = err;
          console.warn(`⚠️ [Eva LLM] OpenRouter (${evaModel}) falló:`, err.message);
        }
      }
    }

    if (config.llm.groqKey) {
      const groqMessages = prepareGroqMessages(messages, 12);
      for (const groqModel of GROQ_ACTIVE_MODELS) {
        try {
          console.log(`🤖 [Eva LLM] Usando Groq (${groqModel})...`);
          const response = await groq.chat.completions.create({
            messages: groqMessages as any,
            model: groqModel,
            temperature: 0.4,
          });
          return stripThinkingTags(response.choices[0]?.message?.content || "");
        } catch (err: any) {
          lastError = err;
          console.warn(`⚠️ [Eva LLM] Groq (${groqModel}) falló:`, err.message);
        }
      }
    }

    console.error("❌ [Eva LLM] Todos los modelos de Eva fallaron:", lastError?.message || "Sin proveedores");
    throw lastError || new Error("No hay modelos LLM disponibles para Eva");
  }
};
