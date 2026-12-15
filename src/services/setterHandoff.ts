/**
 * Handoff anti-bot para Silvania Setter IA (WhatsApp / LinkedIn):
 * - Detecta cuando un lead percibe o señala que responde un bot/IA (regex + fallback LLM corto en casos ambiguos).
 * - Dispara máximo 1 mensaje humano de traspaso, marca `handoff_pending` en SQLite y frena respuestas autónomas futuras.
 * - Notifica al administrador en Telegram (`SETTER_HANDOFF_ADMIN_ID`).
 */
import { config } from "../config/config.js";
import { dbService } from "../database/db.js";
import { llmService } from "./llm.js";

export const HANDOFF_TEMPLATE_MESSAGE =
  "Tienes razón, te ha respondido nuestro asistente inicial para agilizar el primer contacto. Paso ahora mismo tu mensaje a Eduardo para que te atienda personalmente.";

export interface BotHandoffDetectionResult {
  triggered: boolean;
  reason: string;
  detectedBy: "regex" | "llm" | "none";
}

function normalizeAccents(raw: string): string {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSetterConversationKey(
  channel?: string,
  unipileChatId?: string,
  leadFallback?: string
): string {
  const cleanChat = String(unipileChatId || "").trim();
  if (cleanChat && !cleanChat.startsWith("sim_")) {
    return cleanChat;
  }
  const ch = String(channel || "WHATSAPP").trim().toUpperCase();
  const tail = String(leadFallback || cleanChat || "anon")
    .trim()
    .toLowerCase()
    .slice(0, 80);
  return `${ch}:${tail}`;
}

export async function detectBotDetectionHandoff(
  messageText: string,
  opts?: { useLlm?: boolean; classifyWithLlm?: (text: string) => Promise<{ handoff: boolean; reason: string } | null> }
): Promise<BotHandoffDetectionResult> {
  const norm = normalizeAccents(messageText);
  if (!norm) {
    return { triggered: false, reason: "", detectedBy: "none" };
  }

  const strongPatterns: Array<{ label: string; re: RegExp }> = [
    {
      label: "Lead indicó explícitamente respuesta de tu/un bot",
      re: /(?:ha\s+contestado|me\s+contest[oa]|me\s+respondio|respondio|escribe|escribiendo|atiende|atendiendo|hablo\s+con)\s+(?:tu|su|el|un)\s+(?:bot|robot)\b/i,
    },
    {
      label: "Lead señaló que la conversación es con bot/IA/máquina",
      re: /\b(?:eres|es|parece|pareces|suena|suenas|hablo\s+con|hablando\s+con)\s+(?:un\s+bot|una?\s+ia|un\s+robot|una\s+maquina|inteligencia\s+artificial|automatizad[oa]|automatic[oa])\b/i,
    },
    {
      label: "Lead señaló respuesta o mensaje automatizado / de IA",
      re: /\b(?:respuesta|respuestas|mensaje|mensajes|contestacion|chat|atencion)\s+(?:automatic[oa]s?|automatizad[oa]s?|de\s+(?:un\s+)?(?:bot|ia)|de\s+inteligencia\s+artificial)\b/i,
    },
    {
      label: "Lead pidió pasar con una persona o frenar el bot",
      re: /\b(?:pasame\s+con\s+(?:una?\s+)?(?:humano|persona|eduardo|duen[oa]|alguien\s+real)|quiero\s+hablar\s+con\s+(?:una?\s+)?(?:humano|persona|alguien\s+real)|deja\s+de\s+responder\s+(?:automatico|con\s+(?:el\s+)?bot)|no\s+quiero\s+hablar\s+con\s+(?:un\s+)?bot|quita\s+(?:el\s+)?bot)\b/i,
    },
    {
      label: "Lead detectó automatización",
      re: /\b(?:detecto|noto|veo|sabia)\s+(?:que\s+)?(?:esto\s+)?(?:es|eres)\s+(?:un\s+bot|una?\s+ia|automatiz)/i,
    },
    {
      label: "Interpelación directa de bot/IA",
      re: /^(?:bot|ia|robot|eres\s+bot|eres\s+ia)\??$/i,
    },
  ];

  for (const p of strongPatterns) {
    if (p.re.test(norm)) {
      return { triggered: true, reason: p.label, detectedBy: "regex" };
    }
  }

  // Fallback LLM corto solo si menciona palabras ambiguas y NO es pregunta de compra sobre nuestro producto
  const ambiguousMention = /\b(bot|robot|ia|automatiz|automatic[oa])\b/i.test(norm);
  const clearProductInterest =
    /\b(quiero|necesito|busco|implementar|poner|instalar|presupuesto)\s+(?:un\s+)?(?:bot|ia|asistente|automatiz)/i.test(norm) ||
    /\bpara\s+(?:mi|nuestra|nuestro|la|el)\s+(?:empresa|negocio|taller|clinica|despacho|agencia|centro)\b/i.test(norm);

  if (ambiguousMention && !clearProductInterest && opts?.useLlm !== false) {
    try {
      if (opts?.classifyWithLlm) {
        const res = await opts.classifyWithLlm(messageText);
        if (res?.handoff) {
          return { triggered: true, reason: res.reason || "Detección de bot señalada por el lead", detectedBy: "llm" };
        }
      } else if (config.llm.openRouterKey || config.llm.groqKey) {
        const msg = await llmService.chatSimple([
          {
            role: "user",
            content:
              `Un contacto de WhatsApp/LinkedIn escribió: "${messageText}"\n` +
              `¿Está detectando/reprochando que quien le responde es un bot/IA o pidiendo hablar con un humano (` +
              `handoff=true), o simplemente pregunta por contratar automatización/bot para su propio negocio (handoff=false)?\n` +
              `Responde SOLO JSON válido: {"handoff":true|false,"reason":"frase corta"}`,
          },
        ]);
        const raw = String(msg?.content || "")
          .replace(/^```json\s*/i, "")
          .replace(/```$/i, "")
          .trim();
        const parsed = JSON.parse(raw);
        if (parsed?.handoff === true) {
          return {
            triggered: true,
            reason: String(parsed.reason || "Detección de bot confirmada"),
            detectedBy: "llm",
          };
        }
      }
    } catch {}
  }

  return { triggered: false, reason: "", detectedBy: "none" };
}

export function getSetterHandoffAdminId(fallbackChatId?: number): number {
  return config.crm?.handoffAdminId || fallbackChatId || config.marketing?.adminIds?.[0] || 1572946817;
}

export function isConversationPausedByHandoff(
  channel?: string,
  unipileChatId?: string,
  leadFallback?: string
): boolean {
  const key = buildSetterConversationKey(channel, unipileChatId, leadFallback);
  const st = dbService.getSetterHandoffState(key);
  return Boolean(st && st.status === "handoff_pending");
}
