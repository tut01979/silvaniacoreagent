import { InlineKeyboard } from "grammy";
import { google } from "googleapis";
import { llmService } from "./llm.js";
import {
  appendCalendarAuthUser,
  buildCalendarDayUrl,
  buildCanonicalCalendarLink,
  calendarCreateStructured,
  calendarFindFreeSlots,
  isCalendarSlotFree,
  type FindFreeSlotsOptions,
  type FreeSlotOption,
} from "../tools/calendar.js";
import { getGoogleAuthForUser } from "../tools/googleAuth.js";
import {
  addDaysToYmd,
  getMadridOffsetStrForYmd,
  getMadridYmdParts,
} from "../tools/calendarDates.js";
import { unipileService } from "./unipileService.js";
import { agentProfilesService, SetterBusinessProfile } from "./agentProfiles.js";
import { dbService } from "../database/db.js";
import { appendLeadRow, buildLeadObservationsSummary, computeMadridSlotIsoRange } from "./leadsSheet.js";
import { SILVANIA_PRODUCT_GUIDE } from "../config/silvaniaProductGuide.js";
import { resolvePilotWidgetProfile } from "../config/pilotWidgets.js";
import { whatsappVoiceService } from "./whatsappVoice.js";
import { ANALYTICS_EVENTS, trackEvent } from "./analytics.js";
import { config } from "../config/config.js";
import { leadsCrmService, resolveLeadsCrmTitle, type LeadCrmStatus } from "./leadsCrm.js";
import {
  HANDOFF_TEMPLATE_MESSAGE,
  buildSetterConversationKey,
  detectBotDetectionHandoff,
  getSetterHandoffAdminId,
} from "./setterHandoff.js";
import { notifyAdminTelegram } from "./security.js";
import {
  convertMarkdownToTelegramHtml,
  sendTelegramMarkdownSafe,
  stripTelegramMarkdownSafely,
} from "./linkFormatter.js";
import { hasExternalChannelsAccess, resolveUserCapabilities } from "./planCapabilities.js";

function normalizeCrmChannelLabel(channel?: string): string {
  const up = String(channel || "").trim().toUpperCase();
  if (up === "WHATSAPP") return "WhatsApp";
  if (up === "LINKEDIN") return "LinkedIn";
  if (up === "TELEGRAM") return "Telegram";
  return "Web";
}

export function isPoliteDeclineMessage(text: string): boolean {
  const norm = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return false;
  return (
    /\b(?:no\s+(?:me|nos)\s+interesa|no\s+(?:estoy|estamos)\s+interesad[oa]s?|no\s+necesitaremos(?:\s+de)?\s+(?:vuestros|tus|sus)?\s*servicios|no\s+necesitamos(?:\s+de)?\s+(?:vuestros|tus|sus)?\s*servicios|no\s+lo\s+necesitamos|no\s+requerimos|por\s+el\s+momento,?\s*no|de\s+momento,?\s*no|ahora\s+mismo,?\s*no|en\s+este\s+momento,?\s*no|ahora\s+no|quiz[aá]s?\s+m[aá]s\s+adelante|en\s+otro\s+momento|ya\s+contamos\s+con|ya\s+trabajamos\s+con|ya\s+tenemos\s+(?:cubierto|resuelto|proveedor|sistema)|no\s+estamos\s+buscando|gracias,?\s*pero\s+no|no\s+quiero\s+(?:reunion|llamada|demo)|sin\s+reunion|deja\s+de\s+escribir|nos\s+guardamos\s+(?:el|tu|vuestro)\s+contacto\s+por\s+si(?:\s+en\s+un\s+futuro)?)\b/i.test(
      norm
    )
  );
}

export function hasExplicitSilvaniaInterest(text: string): boolean {
  const norm = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!norm || isPoliteDeclineMessage(norm)) return false;
  return /\b(?:silvania|vuestro\s+asistente|vuestra\s+herramienta|vuestro\s+servicio|vuestros\s+servicios|tu\s+agente|tu\s+solucion|wasap|whatsapp|automatiz\w*|me\s+interesa\s+(?:verlo|probar|silvania)|quiero\s+(?:una\s+)?(?:demo|cita|prueba)|cu[aá]nto\s+cuesta|qu[eé]\s+precio|ense[ñn]anos|c[oó]mo\s+funciona\s+(?:silvania|lo\s+vuestro)|agenda(?:mos|r)\s+(?:la\s+)?demo|p[aá]same\s+(?:el\s+)?(?:enlace|bot))\b/i.test(
    norm
  );
}

export function isReversePitchMessage(text: string): boolean {
  const norm = String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!norm || hasExplicitSilvaniaInterest(norm)) return false;
  return /\b(?:si\s+(?:est[aá]is|est[aá]s)\s+pensando\s+en|est[aá]s\s+pensando\s+en\s+(?:reformar|renovar|cambiar|contratar)|renovar\s+(?:tu|vuestro)\s+espacio|reformar\s+(?:tu|vuestro)\s+espacio|tienes\s+un\s+proyecto\s+personal\s+en\s+mente|no\s+dudes\s+en\s+ponerte\s+en\s+contacto\s+con\s+nosotros|conocer\s+m[aá]s\s+sobre\s+nosotros|ponerte\s+en\s+contacto\s+mediante\s+llamada|nuestros\s+servicios|podemos\s+ayudaros\s+con)\b/i.test(
    norm
  );
}

export function sanitizeLinkedInHumanTone(
  rawReply: string,
  opts: { canOfferCalendar: boolean; declined: boolean; reversePitch: boolean }
): string {
  let text = String(rawReply || "").trim();
  if (!text && !opts.declined && !opts.reversePitch) return text;

  // Eliminar errores frecuentes de persona/muletillas robóticas
  text = text
    .replace(/\bAprecias\s+mucho\s+[^.?!]*[.?!]?\s*/gi, "")
    .replace(/\bSuena\s+muy\s+interesante\s+y\s+ambicioso[.!]?\s*/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!opts.canOfferCalendar) {
    const roleConfusionOrSlop =
      /\b(?:me\s+encantar[ií]a\s+(?:conocer|escuchar)\s+m[aá]s\s+sobre\s+(?:lo\s+que\s+tienen|sus\s+planes)|en\s+cuanto\s+a\s+renovar\s+su\s+espacio|si\s+est[aá]n\s+considerando\s+reformas\s+para\s+su\s+espacio)\b/i.test(
        text
      );
    const leakedScheduling =
      /\b(?:google\s+meet|invitaci[oó]n(?:\s+con\s+google)?|a\s+qu[eé]\s+correo|tengo\s+(?:disponibles|libres|hueco)|cu[aá]l\s+de\s+los\s+dos|te\s+va\s+mejor|te\s+encaja\s+mejor|\d{1,2}:\d{2})\b/i.test(
        text
      );

    if (leakedScheduling || roleConfusionOrSlop || !text) {
      const kept = text
        .split(/(?<=[.!?])\s+/)
        .filter(
          (s) =>
            !/\b(?:google\s+meet|meet|invitaci[oó]n|correo|tengo\s+(?:disponibles|libres|hueco)|cu[aá]l\s+de\s+los\s+dos|te\s+encaja|te\s+parece\s+bien|\d{1,2}:\d{2}|me\s+encantar[ií]a\s+(?:conocer|escuchar)\s+m[aá]s\s+sobre\s+(?:lo\s+que\s+tienen|sus\s+planes)|en\s+cuanto\s+a\s+renovar\s+su\s+espacio|si\s+est[aá]n\s+considerando\s+reformas\s+para\s+su\s+espacio)\b/i.test(
              s
            )
        )
        .join(" ")
        .trim();

      if (opts.declined && opts.reversePitch) {
        return "¡Gracias a vosotros por responder! Por aquí tampoco tenemos ningún proyecto ahora mismo, pero me guardo vuestro contacto por si surge más adelante. ¡Un saludo!";
      }
      if (opts.declined) {
        return "¡Gracias a vosotros por contestar! Quedo por aquí por si en otro momento os encaja verlo. ¡Mucho éxito y un saludo!";
      }
      if (opts.reversePitch) {
        return "¡Gracias por el detalle! De momento por aquí no estamos con ningún proyecto de ese tipo, pero me apunto vuestro contacto por si surge. ¡Un saludo!";
      }
      if (kept && kept.length >= 12) {
        return kept;
      }
    }
  }

  return text;
}

function resolveSetterCrmStatus(reply: PendingLeadReply, sentText: string): LeadCrmStatus {
  if (reply.bookedRecord?.ok) return "demo_agendada";
  if (isPoliteDeclineMessage(reply.messageText || "")) {
    return "no_interesado";
  }
  if (/\b(hueco|agenda|calendar|demo|reuni[oó]n|llamada|diagn[oó]stico)\b/i.test(sentText || "")) {
    return "demo_propuesta";
  }
  return "en_conversacion";
}

async function syncSetterLeadToCrm(
  userId: number,
  reply: PendingLeadReply,
  opts: { estado: LeadCrmStatus; proximoPaso: string; notas?: string; observaciones?: string }
): Promise<{ ok: boolean; line: string }> {
  try {
    const crmTitle = resolveLeadsCrmTitle({ pilotAgentId: reply.pilotAgentId });
    const resolvedObs =
      opts.observaciones !== undefined
        ? opts.observaciones
        : reply.observaciones || buildLeadObservationsSummary({ messages: [{ sender: "lead", text: reply.messageText }] });
    const res = await leadsCrmService.upsertLeadRow(
      userId,
      {
        nombre: reply.leadName || "Contacto",
        canal: normalizeCrmChannelLabel(reply.channel),
        tipo: reply.pilotAgentId || "Setter",
        empresaHeadline: reply.leadRole || "",
        estado: opts.estado,
        proximoPaso: opts.proximoPaso,
        notas: opts.notas || "",
        observaciones: resolvedObs,
        linkOrContact: reply.leadProfileUrl || reply.leadEmail || reply.unipileChatId || "",
        pilotAgentId: reply.pilotAgentId,
      },
      { title: crmTitle }
    );
    if (res.ok && res.sheetLink) {
      return {
        ok: true,
        line: `\n📊 *CRM Leads:* [${crmTitle}](${res.sheetLink}) (\`${res.estado}\`, fila ${res.rowNumber || "-"})`,
      };
    }
    return {
      ok: false,
      line: `\n⚠️ *CRM Leads:* ${res.error || "No se pudo actualizar Google Sheets"}`,
    };
  } catch (err: any) {
    return {
      ok: false,
      line: `\n⚠️ *CRM Leads:* ${err?.message || "Error actualizando Sheets"}`,
    };
  }
}

export interface ProspectingPersona {
  key: string;
  name: string;
  emoji: string;
  targetRole: string;
  mainPain: string;
  dorkSearch: string;
  connectionNote: string;
  followUpMessage: string;
  objections: {
    noTime: string;
    price: string;
    alreadyHaveTools: string;
  };
  meetingProposal: string;
}

export interface SetterBookingRecord {
  ok: boolean;
  eventId: string;
  eventTitle: string;
  eventLink: string;
  meetLink?: string;
  sheetRecorded: boolean;
  sheetLink?: string;
  sheetError?: string;
  fechaCita: string;
  horaCita: string;
  slotLabel: string;
  leadEmail?: string;
  error?: string;
  alternatives?: FreeSlotOption[];
  alreadySentToLead?: boolean;
}

export interface PendingLeadReply {
  id: string;
  leadName: string;
  leadRole: string;
  leadProfileUrl?: string;
  messageText: string;
  personaKey?: string;
  suggestedReply: string;
  status: "pending" | "approved" | "edited" | "discarded";
  createdAt: number;
  chatId: number;
  unipileChatId?: string;
  accountId?: string;
  pilotAgentId?: string;
  inboundWasAudio?: boolean;
  channel?: string;
  proposedSlotStart?: string;
  proposedSlotLabel?: string;
  secondarySlotStart?: string;
  secondarySlotLabel?: string;
  selectedSlotStart?: string;
  selectedSlotLabel?: string;
  leadEmail?: string;
  observaciones?: string;
  readyToBook?: boolean;
  isSilvaniaIdentity?: boolean;
  bookedRecord?: SetterBookingRecord;
}

export interface PendingLinkedInInvite {
  id: string;
  providerId: string;
  name: string;
  headline: string;
  location: string;
  profileUrl: string;
  note: string;
  chatId: number;
  status: "pending" | "sent" | "discarded";
}

const pendingInvites = new Map<string, PendingLinkedInInvite>();

export const PERSONAS: Record<string, ProspectingPersona> = {
  inmobiliaria: {
    key: "inmobiliaria",
    name: "Agente o Asesor Inmobiliario",
    emoji: "🏡",
    targetRole: "Asesor / Agente Inmobiliario / Broker",
    mainPain: "Pasa el día en la calle visitando inmuebles; perder citas o no poder abrir el portátil en el coche para apuntar datos en Sheets y Calendar.",
    dorkSearch: 'site:linkedin.com/in ("agente inmobiliario" OR "asesor inmobiliario" OR "consultor inmobiliario") [CIUDAD]',
    connectionNote: "Hola [Nombre], veo tu labor con inmuebles en [Zona]. Sé lo caótico que es cuadrar visitas en la calle. Creamos un bot en Telegram que agenda en Calendar por voz. ¿Conectamos?",
    followUpMessage: 
      "¡Hola [Nombre]! Gracias por conectar. Te contacto brevemente porque muchos asesores pierden visitas o notas por estar fuera de la oficina sin poder abrir el ordenador.\n\n" +
      "Con Silvania CoreAgent puedes dictar una nota de voz en Telegram tipo:\n" +
      "👉 'Apunta visita con Juan Pérez el jueves a las 17:00 en Calle Alcalá'\n" +
      "...y el bot te lo deja agendado en tu Google Calendar y registrado en tu Google Sheet de clientes al instante.\n\n" +
      "¿Te cuadra que te pase un vídeo de 2 minutos para que veas cómo funciona?",
    objections: {
      noTime: "Totalmente comprensible, sé que vivís de visita en visita. Son solo 10 min por Google Meet y te llevas ideas prácticas aunque no lo uses. ¿Te viene mejor martes a las 10:00 o jueves a las 16:30?",
      price: "Ahora mismo estamos en fase de validación privada sin tarifas públicas cerradas todavía; invitamos a profesionales encajados a probar CoreAgent Office (/auth) y los canales Pro a cambio de su feedback real.",
      alreadyHaveTools: "La ventaja de CoreAgent es que no reemplaza lo que ya tienes: trabaja directamente sobre el Google Calendar, Sheets y Drive que ya utilizas, pero controlado desde Telegram con lenguaje natural."
    },
    meetingProposal: 
      "Genial [Nombre]. Para mostrártelo en directo en 10 minutos y ver cómo se adapta a tus visitas diarias:\n" +
      "📅 ¿Te viene mejor este Jueves a las 11:00 o Viernes a las 16:30?\n" +
      "En cuanto me confirmes, te paso la sala de Google Meet directa."
  },

  autonomos: {
    key: "autonomos",
    name: "Autónomo o Consultor Profesional",
    emoji: "💼",
    targetRole: "Autónomo / Consultor / Asesor / Freelance",
    mainPain: "Sobrecarga de tareas administrativas: saltar entre 15 pestañas para emitir presupuestos, buscar facturas y organizar la semana.",
    dorkSearch: 'site:linkedin.com/in ("consultor" OR "asesor" OR "autónomo" OR "profesional independiente") [CIUDAD]',
    connectionNote: "Hola [Nombre], como autónomo sé lo frustrante que es saltar entre 10 pestañas para facturar y agendar. Creamos tu oficina ejecutiva en Telegram para Google Workspace. ¿Conectamos?",
    followUpMessage:
      "¡Hola [Nombre]! Qué bueno conectar.\n\n" +
      "En Silvania unimos CoreAgent (oficina en Telegram sobre tu Google Workspace) con nuestro frente Pro (WhatsApp Setter y Setter Web / Widget Web 24/7 para agendar clientes), y próximamente Marketing Studio en Premium.\n\n" +
      "¿Cómo gestionas tú ahora mismo la agenda y captación en tu día a día?",
    objections: {
      noTime: "Te entiendo al 100%, ser autónomo es no tener un minuto libre. Justo por eso te interesará: son 10 min de llamada para ver si te encaja en tu operativa diaria. ¿Cuándo tienes un hueco corto esta semana?",
      price: "Estamos en fase de validación privada sin precios públicos todavía, dando acceso guiado a profesionales para recoger feedback real.",
      alreadyHaveTools: "Lo mejor es que no tienes que aprender un software nuevo: opera sobre el Google Workspace que ya tienes configurado en tu día a día."
    },
    meetingProposal:
      "Estupendo [Nombre]. Te propongo un Google Meet rápido de 10 minutos para enseñarte cómo opera desde Telegram:\n" +
      "📅 Tengo hueco el Martes a las 11:00 o Jueves a las 17:00, ¿cuál te encaja mejor?"
  },

  comerciales: {
    key: "comerciales",
    name: "Comercial o Ejecutivo de Cuentas B2B",
    emoji: "📞",
    targetRole: "Comercial / Account Executive / Director de Ventas",
    mainPain: "Tener que pasar notas de reuniones y actualizar hojas de cálculo de clientes al final del día.",
    dorkSearch: 'site:linkedin.com/in ("ejecutivo de cuentas" OR "account executive" OR "responsable comercial") [CIUDAD]',
    connectionNote: "Hola [Nombre], veo tu labor comercial en [Empresa]. Si te da pereza actualizar hojas de clientes tras cada llamada, creamos un bot que lo hace por ti desde Telegram. ¿Conectamos?",
    followUpMessage:
      "¡Hola [Nombre]! Te contacto porque sé de primera mano lo tedioso que es terminar 5 reuniones y tener que sentarse a actualizar el CRM o la hoja de cálculo.\n\n" +
      "Con CoreAgent, cuelgas la llamada, abres Telegram y dictas: 'Reunión con Marta de Empresa X, le interesa el plan anual, agendar seguimiento el viernes'. El agente registra el dato en Google Sheets y te crea el recordatorio en Google Calendar.\n\n" +
      "¿Te gustaría ver cómo encaja en nuestra fase de validación privada para aligerarte el seguimiento?",
    objections: {
      noTime: "¡Claro! Los comerciales siempre estamos en llamada. Son 10 minutos justos para que lo veas en tu móvil. ¿Te encaja un café virtual el miércoles a las 10:30?",
      price: "Es una herramienta de productividad personal; se amortiza sola cerrando un cliente gracias al seguimiento puntual que te hace el bot.",
      alreadyHaveTools: "Complementa perfectamente a cualquier CRM corporativo porque te sirve de puente rápido mientras estás en movilidad."
    },
    meetingProposal:
      "Perfecto [Nombre]. Agendamos una demo ágil de 10 min con Google Meet:\n" +
      "📅 ¿Te viene mejor Miércoles a las 10:30 o Jueves a las 12:00?"
  },

  emprendedores: {
    key: "emprendedores",
    name: "Emprendedor o Fundador de Pyme",
    emoji: "🚀",
    targetRole: "Fundador / CEO / Co-founder / Director General",
    mainPain: "Falta de foco y tiempo; el fundador pasa demasiado tiempo en micro-gestión operativa en lugar de en estrategia y ventas.",
    dorkSearch: 'site:linkedin.com/in ("fundador" OR "co-founder" OR "ceo" OR "director general") [CIUDAD]',
    connectionNote: "Hola [Nombre], enhorabuena por el crecimiento de [Empresa]. De fundador a fundador: creamos una oficina en Telegram para no perder tiempo en Google Workspace. Me encantaría conectar.",
    followUpMessage:
      "¡Hola [Nombre]! Te escribo brevemente de fundador a fundador.\n\n" +
      "Sé lo difícil que es mantener el foco cuando la operativa diaria te consume horas. En Silvania creamos CoreAgent para centralizar la agenda, métricas de Sheets y gestión de archivos de tu empresa directamente en Telegram, sobre el Google Workspace que tu equipo ya utiliza.\n\n" +
      "¿Te encajaría una demo de 10 minutos este jueves a las 11:00 o viernes a las 16:30 para ver si le ahorra tiempo a tu equipo?",
    objections: {
      noTime: "Lo sé bien, el tiempo de un fundador es lo más escaso. Te prometo que en 10 minutos sabrás si esto le ahorra 10 horas semanales a tu equipo. ¿Viernes a las 12:00?",
      price: "Diseñado para pymes que quieren máxima eficiencia sin inflar los costes fijos de personal administrativo.",
      alreadyHaveTools: "Cero fricción de adopción: tu equipo no tiene que instalar nada nuevo; funciona en su Telegram sobre las cuentas de Google que ya usan."
    },
    meetingProposal:
      "Excelente [Nombre]. Hagamos un Google Meet de 10 minutos:\n" +
      "📅 ¿Te encaja este Jueves a las 11:00 o Viernes a las 16:30?"
  }
};

// Store en memoria para respuestas entrantes pendientes de aprobación
const pendingReplies = new Map<string, PendingLeadReply>();

// Límite diario estricto anti-baneos (máx 10 leads diarios por defecto)
const MAX_DAILY_LEADS = 10;
const dailyUsageTracker = new Map<string, { date: string; count: number }>();

export type SetterMode = "hitl" | "auto";
const setterModeTracker = new Map<number, SetterMode>();
const seenProspectIdsByUser = new Map<number, Set<string>>();
const searchCursorByUserQuery = new Map<string, string>();
const pendingLinkedInReplyTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function clearPendingLinkedInReplyTimer(convKey?: string): boolean {
  if (!convKey) {
    const hadAny = pendingLinkedInReplyTimers.size > 0;
    for (const timer of pendingLinkedInReplyTimers.values()) clearTimeout(timer);
    pendingLinkedInReplyTimers.clear();
    return hadAny;
  }
  const existing = pendingLinkedInReplyTimers.get(convKey);
  if (existing) {
    clearTimeout(existing);
    pendingLinkedInReplyTimers.delete(convKey);
    return true;
  }
  return false;
}

export function computeLinkedInReplyDelayMs(): number {
  const rawMin = process.env.LINKEDIN_REPLY_MIN_DELAY_SEC;
  const rawMax = process.env.LINKEDIN_REPLY_MAX_DELAY_SEC;
  const minSec = rawMin !== undefined ? Math.max(0, Number(rawMin) || 0) : config.crm?.linkedinReplyMinDelaySec ?? 35;
  const maxSec = rawMax !== undefined ? Math.max(minSec, Number(rawMax) || minSec) : Math.max(minSec, config.crm?.linkedinReplyMaxDelaySec ?? 75);
  if (maxSec <= 0) return 0;
  const sec = minSec + Math.random() * (maxSec - minSec);
  return Math.round(sec * 1000);
}

function getTodayKey(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" }); // YYYY-MM-DD
}

const bookedLeadChats = new Map<string, SetterBookingRecord>();
const inFlightBookingLocks = new Set<string>();
const pendingAlternativeSlots = new Map<string, FreeSlotOption[]>();
const audioTranscriptsByChat = new Map<string, Set<string>>();

function recordInboundAudioTranscript(chatKey: string | undefined, text: string): void {
  const key = String(chatKey || "").trim();
  const norm = normalizeAccents(text);
  if (!key || !norm) return;
  let set = audioTranscriptsByChat.get(key);
  if (!set) {
    set = new Set<string>();
    audioTranscriptsByChat.set(key, set);
  }
  set.add(norm);
}

function isRecordedAudioTranscript(chatKey: string | undefined, text: string): boolean {
  const key = String(chatKey || "").trim();
  if (!key) return false;
  return Boolean(audioTranscriptsByChat.get(key)?.has(normalizeAccents(text)));
}

function looksLikeEmailOrSpokenAddress(text: string): boolean {
  if (!text) return false;
  return (
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(text) ||
    /\b[a-z0-9._-]{2,}\s+arroba\s+[a-z0-9.-]{2,}(?:\s+punto\s+[a-z]{2,})?\b/i.test(text)
  );
}

function didAssistantEchoEmailForConfirmation(
  priorHistory: Array<{ sender: "me" | "lead"; text: string }>,
  email: string
): boolean {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail) return false;
  return priorHistory.some(
    (m) =>
      m.sender === "me" &&
      m.text.toLowerCase().includes(cleanEmail) &&
      /(?:env[ií]o|confirm|correcto|invitaci[oó]n|ese correo|a este correo|\?)/i.test(m.text)
  );
}

function normalizeAccents(s: string): string {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

function cleanPriorHistory(
  threadHistory: Array<{ sender: "me" | "lead"; text: string }> | undefined,
  currentMessageText: string
): Array<{ sender: "me" | "lead"; text: string }> {
  if (!Array.isArray(threadHistory) || threadHistory.length === 0) return [];
  const last = threadHistory[threadHistory.length - 1];
  if (last?.sender === "lead" && last.text.trim() === currentMessageText.trim()) {
    return threadHistory.slice(0, -1);
  }
  return threadHistory;
}

function isSilvaniaSetterIdentity(profile?: SetterBusinessProfile): boolean {
  return Boolean(
    profile?.isSilvaniaPreset ||
    !profile?.configured ||
    /silvania/i.test(`${profile?.companyName || ""} ${profile?.offerSummary || ""}`)
  );
}

function extractEmailFromMessages(
  messageText: string,
  priorHistory: Array<{ sender: "me" | "lead"; text: string }>,
  opts?: { currentIsAudio?: boolean; chatKey?: string }
): string {
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
  if (!opts?.currentIsAudio) {
    const direct = messageText.match(emailRegex);
    if (direct?.[0]) return direct[0].toLowerCase();
  }

  for (let i = priorHistory.length - 1; i >= 0; i--) {
    if (priorHistory[i].sender !== "lead") continue;
    if (isRecordedAudioTranscript(opts?.chatKey, priorHistory[i].text)) continue;
    const m = priorHistory[i].text.match(emailRegex);
    if (m?.[0]) return m[0].toLowerCase();
  }
  return "";
}

function extractExplicitLeadName(
  defaultName: string,
  messageText: string,
  priorHistory: Array<{ sender: "me" | "lead"; text: string }>
): { displayName: string; hasHumanName: boolean } {
  const allLeadTexts = [
    ...priorHistory.filter((m) => m.sender === "lead").map((m) => m.text),
    messageText,
  ];
  const nonNameWord = /^(un|una|el|la|de|del|en|para|autonom[oa]|abogad[oa]|dentist[ao]|medic[oa]|ingenier[oa]|asesor[a]?|consultor[a]?|comercial|fundador[a]?|ceo|gerente|clinica|clínica|empresa|aut[oó]nom[oa]|freelance|profesor[a]?|logopeda|fiscal|contable|carpinter[oa]|fontaner[oa]|peluquer[oa])$/i;

  for (let i = allLeadTexts.length - 1; i >= 0; i--) {
    const t = allLeadTexts[i];
    const m = t.match(/\b(?:me llamo|mi nombre es|soy)\s+([A-ZÁÉÍÓÚÑa-záéíóúñ]{2,20}(?:\s+[A-ZÁÉÍÓÚÑa-záéíóúñ]{2,20})?)/i);
    if (m?.[1]) {
      const candidate = m[1].trim();
      const firstWord = candidate.split(/\s+/)[0] || "";
      if (!nonNameWord.test(firstWord) && !nonNameWord.test(candidate)) {
        return { displayName: candidate, hasHumanName: true };
      }
    }
  }

  const cleanedDefault = String(defaultName || "").trim();
  const looksLikePhoneOrGeneric =
    !cleanedDefault ||
    /^\+?\d[\d\s-]{5,}$/.test(cleanedDefault) ||
    /^(prospecto|contacto|usuario|desconocido)$/i.test(cleanedDefault);

  return {
    displayName: looksLikePhoneOrGeneric ? "Contacto WhatsApp" : cleanedDefault,
    hasHumanName: !looksLikePhoneOrGeneric && priorHistory.length > 0,
  };
}

const WEEKDAY_TO_MON0: Record<string, number> = {
  lunes: 0,
  martes: 1,
  miercoles: 2,
  jueves: 3,
  viernes: 4,
  sabado: 5,
  domingo: 6,
};

function formatSetterSlotLabel(startMs: number, hm: string): string {
  const dayLabel = new Date(startMs)
    .toLocaleDateString("es-ES", {
      timeZone: "Europe/Madrid",
      weekday: "long",
      day: "numeric",
      month: "short",
    })
    .replace(".", "");
  return `${dayLabel} a las ${hm}`;
}

function normalizeHourWithMeridiem(rawHour: number, meridiemRaw?: string): number | null {
  if (!Number.isFinite(rawHour) || rawHour < 0 || rawHour > 23) return null;
  const meridiem = String(meridiemRaw || "").trim().toLowerCase();
  let hour = rawHour;
  if (meridiem === "pm" && hour >= 1 && hour <= 11) {
    hour += 12;
  } else if (meridiem === "am" && hour === 12) {
    hour = 0;
  }
  return hour >= 0 && hour <= 23 ? hour : null;
}

export function extractMentionedHoursInText(rawText: string): string[] {
  const norm = normalizeAccents(rawText);
  if (!norm) return [];
  const hours: string[] = [];
  const seen = new Set<string>();
  const re =
    /\b(?:(?:a\s+las?|a\s+tus|sobre\s+las?|hacia\s+las?|alas|sobre|desde\s+las?|hasta\s+las?)\s*(\d{1,2})(?:[:.](\d{2}))?(?:\s*(am|pm|h|hs|hrs))?|(\d{1,2}):(\d{2})(?:\s*(am|pm|h|hs|hrs))?|(\d{1,2})\s*(am|pm|h|hs|hrs))\b/gi;
  for (const m of norm.matchAll(re)) {
    const rawH = Number(m[1] ?? m[4] ?? m[7]);
    const rawMin = Number(m[2] ?? m[5] ?? "0");
    const mer = m[3] ?? m[6] ?? m[8];
    const hour = normalizeHourWithMeridiem(rawH, mer);
    if (hour === null || !Number.isFinite(rawMin) || rawMin < 0 || rawMin > 59) continue;
    const hm = `${String(hour).padStart(2, "0")}:${String(rawMin).padStart(2, "0")}`;
    if (!seen.has(hm)) {
      seen.add(hm);
      hours.push(hm);
    }
  }
  return hours;
}

/**
 * Extrae menciones concretas de día + hora en español (p. ej. "lunes, 14 dic a las 18:00", "el lunes 14 a tus 16 pm" o "martes a las 16:30")
 * normalizadas a ISO real en Europe/Madrid.
 */
export function extractExplicitMadridSlotsFromText(
  rawText: string,
  now: Date = new Date()
): Array<{ start: string; label: string; weekdayWord: string; hm: string }> {
  const norm = normalizeAccents(rawText);
  if (!norm) return [];

  const today = getMadridYmdParts(now);
  const re =
    /\b(hoy|pasado\s+manana|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo)(?:,?\s*(\d{1,2})(?:\s+(?:de\s+)?[a-z]{3,10}\.?)?)?\s+(?:(?:a\s+las?|a\s+tus|sobre\s+las?|hacia\s+las?|alas)\s+(\d{1,2})(?:[:.](\d{2}))?(?:\s*(am|pm|h|hs|hrs))?|(\d{1,2}):(\d{2})(?:\s*(am|pm|h|hs|hrs))?|(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|h|hs|hrs))\b/gi;

  const found: Array<{ start: string; label: string; weekdayWord: string; hm: string }> = [];
  const seen = new Set<string>();
  const matches = Array.from(norm.matchAll(re));

  for (const m of matches) {
    const dayToken = String(m[1] || "").replace(/\s+/g, " ").trim();
    const explicitDayNum = m[2] ? Number(m[2]) : undefined;
    const rawHour = Number(m[3] ?? m[6] ?? m[9]);
    const rawMin = Number(m[4] ?? m[7] ?? m[10] ?? "00");
    const mer = m[5] ?? m[8] ?? m[11];
    const hour = normalizeHourWithMeridiem(rawHour, mer);
    const min = rawMin;
    if (hour === null || !Number.isFinite(min) || min < 0 || min > 59) {
      continue;
    }
    const hm = `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;

    let targetYmd = "";
    if (dayToken === "hoy") {
      targetYmd = today.ymd;
    } else if (dayToken === "manana") {
      targetYmd = addDaysToYmd(today.ymd, 1);
    } else if (dayToken === "pasado manana") {
      targetYmd = addDaysToYmd(today.ymd, 2);
    } else if (dayToken in WEEKDAY_TO_MON0) {
      const targetMon0 = WEEKDAY_TO_MON0[dayToken];
      if (explicitDayNum && explicitDayNum >= 1 && explicitDayNum <= 31) {
        for (let d = 0; d <= 28; d++) {
          const cand = addDaysToYmd(today.ymd, d);
          const candDay = Number(cand.split("-")[2]);
          if (candDay === explicitDayNum) {
            targetYmd = cand;
            break;
          }
        }
      }
      if (!targetYmd) {
        let delta = (targetMon0 - today.weekdayMon0 + 7) % 7;
        const candidateSameDay = addDaysToYmd(today.ymd, delta);
        const testStart = new Date(`${candidateSameDay}T${hm}:00${getMadridOffsetStrForYmd(candidateSameDay)}`).getTime();
        if (delta === 0 && testStart <= now.getTime() + 15 * 60_000) {
          delta = 7;
        }
        targetYmd = addDaysToYmd(today.ymd, delta);
      }
    }

    if (!targetYmd) continue;
    const offsetStr = getMadridOffsetStrForYmd(targetYmd);
    const startIso = `${targetYmd}T${hm}:00${offsetStr}`;
    const startMs = new Date(startIso).getTime();
    if (!Number.isFinite(startMs) || seen.has(startIso)) continue;
    seen.add(startIso);

    const resolvedWeekday = normalizeAccents(
      new Date(startMs).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid", weekday: "long" })
    );
    found.push({
      start: startIso,
      label: formatSetterSlotLabel(startMs, hm),
      weekdayWord: resolvedWeekday,
      hm,
    });
  }

  return found;
}

export function detectChosenSlotFromThread(
  messageText: string,
  priorHistory: Array<{ sender: "me" | "lead"; text: string }>,
  slots: { primaryStart: string; primaryLabel: string; secondaryStart: string; secondaryLabel: string },
  now: Date = new Date()
): { start: string; label: string } | null {
  // 1. Si el último mensaje del lead indica explícitamente un día y hora ("el lunes a las 18:00", "el lunes 14 a tus 16 pm", "martes 15 a las 16:30")
  const explicitInCurrent = extractExplicitMadridSlotsFromText(messageText, now);
  if (explicitInCurrent.length === 1) {
    return { start: explicitInCurrent[0].start, label: explicitInCurrent[0].label };
  }

  // 2. Recuperar los huecos concretos que nuestro asistente propuso en el historial reciente
  const offeredInHistory: Array<{ start: string; label: string; weekdayWord: string; hm: string }> = [];
  for (let i = priorHistory.length - 1; i >= 0 && offeredInHistory.length < 2; i--) {
    if (priorHistory[i].sender !== "me") continue;
    const extracted = extractExplicitMadridSlotsFromText(priorHistory[i].text, now);
    if (extracted.length > 0) {
      offeredInHistory.push(...extracted.slice(0, 2));
      break;
    }
  }

  const slotPairs: Array<{ start: string; label: string; dayWord: string; hour: string }> = [];
  if (offeredInHistory.length >= 1) {
    slotPairs.push({
      start: offeredInHistory[0].start,
      label: offeredInHistory[0].label,
      dayWord: offeredInHistory[0].weekdayWord,
      hour: offeredInHistory[0].hm,
    });
    const secondOffered = offeredInHistory[1] || {
      start: slots.secondaryStart,
      label: slots.secondaryLabel,
      weekdayWord: normalizeAccents(slots.secondaryLabel.split(",")[0] || ""),
      hm: (slots.secondaryStart.split("T")[1] || "").slice(0, 5),
    };
    if (secondOffered.start && secondOffered.start !== offeredInHistory[0].start) {
      slotPairs.push({
        start: secondOffered.start,
        label: secondOffered.label,
        dayWord: secondOffered.weekdayWord,
        hour: secondOffered.hm,
      });
    }
  }

  // Incluir también los huecos calculados actuales si difieren
  if (slotPairs.length === 0) {
    slotPairs.push({
      start: slots.primaryStart,
      label: slots.primaryLabel,
      dayWord: normalizeAccents(slots.primaryLabel.split(",")[0] || ""),
      hour: (slots.primaryStart.split("T")[1] || "").slice(0, 5),
    });
    if (slots.secondaryStart && slots.secondaryStart !== slots.primaryStart) {
      slotPairs.push({
        start: slots.secondaryStart,
        label: slots.secondaryLabel,
        dayWord: normalizeAccents(slots.secondaryLabel.split(",")[0] || ""),
        hour: (slots.secondaryStart.split("T")[1] || "").slice(0, 5),
      });
    }
  }

  const opt1 = slotPairs[0];
  const opt2 = slotPairs[1] || opt1;

  const leadTurnsNewestFirst = [
    messageText,
    ...priorHistory.filter((m) => m.sender === "lead").map((m) => m.text).reverse(),
  ];

  for (const raw of leadTurnsNewestFirst) {
    const norm = normalizeAccents(raw);
    const mentionedHours = extractMentionedHoursInText(raw);
    const matchesHour1 = Boolean(opt1.hour) && (norm.includes(opt1.hour) || mentionedHours.includes(opt1.hour));
    const matchesHour2 = opt2 !== opt1 && Boolean(opt2.hour) && (norm.includes(opt2.hour) || mentionedHours.includes(opt2.hour));
    const conflictsHour1 = mentionedHours.length > 0 && !matchesHour1;
    const conflictsHour2 = mentionedHours.length > 0 && !matchesHour2;

    const sameDay = Boolean(opt1.dayWord && opt2.dayWord && opt1.dayWord === opt2.dayWord);
    const match1 =
      (!sameDay && !conflictsHour1 && Boolean(opt1.dayWord) && norm.includes(opt1.dayWord)) ||
      matchesHour1 ||
      (!conflictsHour1 && /\b(primer[oa]?|opci[oó]n 1)\b/i.test(norm));
    const match2 =
      opt2 !== opt1 &&
      ((!sameDay && !conflictsHour2 && Boolean(opt2.dayWord) && norm.includes(opt2.dayWord)) ||
        matchesHour2 ||
        (!conflictsHour2 && /\b(segund[oa]?|opci[oó]n 2)\b/i.test(norm)));

    if (match1 && !match2) return { start: opt1.start, label: opt1.label };
    if (match2 && !match1) return { start: opt2.start, label: opt2.label };
    if (mentionedHours.length > 0 && !matchesHour1 && !matchesHour2) {
      // El lead indicó otra hora distinta en su turno más reciente; no mapear por error a un slot con distinta hora de turnos antiguos
      return null;
    }
  }
  return null;
}

function didAssistantMentionSlots(priorHistory: Array<{ sender: "me" | "lead"; text: string }>): boolean {
  return priorHistory.some(
    (m) => m.sender === "me" && /(hueco|espacios?|10:30|16:30|\d{1,2}:\d{2}|google meet|agenda|demo)/i.test(m.text)
  );
}

function didAssistantAskForEmail(priorHistory: Array<{ sender: "me" | "lead"; text: string }>): boolean {
  return priorHistory.some(
    (m) => m.sender === "me" && /\b(correo|e-?mail|direcci[oó]n\s+de\s+correo|tu email)\b/i.test(m.text)
  );
}

function didLeadConfirmOrAskLink(messageText: string): boolean {
  const norm = normalizeAccents(messageText);
  return (
    /@/.test(norm) ||
    /\b(vale|si|perfecto|genial|ok|de acuerdo|esa|ese|esta bien|me va bien|me viene bien|me viene perfecto|me encaja|confirmo|agend\w*|reserv\w*|dale|enlace|link|meet|mandamelo|pasamelo)\b/i.test(norm)
  );
}

export function sanitizeUnverifiedMeetingText(text: string, verifiedMeetLink?: string): string {
  let clean = String(text || "").trim();
  const fakeMeetRegex = /(?:https?:\/\/)?meet\.google\.com\/[a-z]{3,}-[a-z]{3,}-[a-z]{3,}/gi;

  if (verifiedMeetLink) {
    clean = clean.replace(fakeMeetRegex, verifiedMeetLink);
    clean = clean.replace(/\[?Enlace de Google Meet\]?(?!\(https?:)/gi, verifiedMeetLink);
    return clean;
  }

  if (fakeMeetRegex.test(clean) || /:\s*\[?Enlace de Google Meet\]?\.?/i.test(clean)) {
    clean = clean
      .replace(fakeMeetRegex, "")
      .replace(/:\s*\[?Enlace de Google Meet\]?\.?/gi, ".")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!/\b(correo|e-?mail)\b/i.test(clean)) {
      clean = `${clean} Para poder confirmarte la reserva y enviarte el enlace real de Google Meet, ¿me facilitas tu correo electrónico?`.trim();
    }
  }
  const fakeEmailSentRegex = /\b(?:ya\s+he\s+enviado|te\s+acabo\s+de\s+enviar|he\s+enviado)\s+(?:el\s+|un\s+)?(?:correo|e-?mail|mail)(?:\s+de\s+prueba)?(?:\s+a\s+[^\s.,!?]+)?[^.!\n]*[.!]?/gi;
  if (!verifiedMeetLink && fakeEmailSentRegex.test(clean)) {
    clean = clean
      .replace(fakeEmailSentRegex, "Desde este canal comercial de WhatsApp no puedo enviar correos libres ni ejecutar acciones privadas de Workspace; para ello usa CoreAgent en Telegram (@Silvania_Core_Agent_Bot) o habilita este chat como Dueño.")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  clean = clean
    .replace(/https?:\/\/t\.me\/SilvaniaCoreAgentBot\b|(?<![a-z0-9_/])t\.me\/SilvaniaCoreAgentBot\b/gi, "https://t.me/Silvania_Core_Agent_Bot")
    .replace(/@SilvaniaCoreAgentBot\b/gi, "@Silvania_Core_Agent_Bot");
  return clean;
}

function buildBookedConfirmationReply(firstName: string, booking: SetterBookingRecord): string {
  const emailNote =
    booking.leadEmail && !booking.leadEmail.includes("No facilitado")
      ? ` Te acabo de enviar la invitación oficial a ${booking.leadEmail}.`
      : "";
  const linkPart = booking.meetLink
    ? ` Aquí tienes tu enlace real de Google Meet: ${booking.meetLink}`
    : booking.eventLink
      ? ` Aquí tienes el enlace del evento: ${booking.eventLink}`
      : "";
  return `¡Perfecto, ${firstName}! Ya tienes tu cita reservada para el ${booking.slotLabel}.${emailNote}${linkPart} ¡Nos vemos pronto!`;
}

export function buildAlreadyBookedFollowupReply(
  firstName: string,
  messageText: string,
  priorHistory: Array<{ sender: "me" | "lead"; text: string }>,
  booking: SetterBookingRecord
): string {
  const bookedHm = (booking.horaCita || "").slice(0, 5);
  const mentionedHours = extractMentionedHoursInText(messageText);
  const conflictingHour = mentionedHours.find((h) => h !== bookedHm);
  const asksToReschedule = /\b(cambi\w*|mov\w*|reprogram\w*|otra\s+hora|otro\s+d[ií]a|no\s+puedo|aplaz\w*)\b/i.test(
    normalizeAccents(messageText)
  );

  if (conflictingHour || asksToReschedule) {
    const meetHint = booking.meetLink ? ` (${booking.meetLink})` : "";
    const diffText = conflictingHour ? `mencionas las ${conflictingHour}, aunque ` : "";
    return (
      `¡Gracias, ${firstName}! Te confirmo que ${diffText}en nuestra agenda la cita figura reservada para el ${booking.slotLabel}${meetHint}. ` +
      `¿Prefieres mantener el ${booking.slotLabel} o prefieres que la ajustemos a otro horario?`
    );
  }

  const alreadySentDetailsInThread = priorHistory.some(
    (m) =>
      m.sender === "me" &&
      (
        (booking.meetLink && m.text.includes(booking.meetLink)) ||
        /ya\s+tienes\s+tu\s+cita\s+reservada|invitaci[oó]n\s+oficial/i.test(normalizeAccents(m.text))
      )
  );

  if (alreadySentDetailsInThread) {
    return `¡Perfecto, ${firstName}! Queda todo confirmado para el ${booking.slotLabel}. ¡Nos vemos entonces!`;
  }

  const meetPart = booking.meetLink ? ` (${booking.meetLink})` : "";
  return `¡Genial, ${firstName}! Te confirmo que ya tienes reservada la cita en agenda para el ${booking.slotLabel}${meetPart}. ¡Nos vemos entonces!`;
}

function doesCalendarEventMatchLead(
  ev: any,
  opts: { leadEmail?: string; leadName?: string }
): boolean {
  if (!ev || ev.status === "cancelled") return false;
  const cleanEmail = String(opts.leadEmail || "").trim().toLowerCase();
  if (cleanEmail && cleanEmail.includes("@")) {
    const attendees: any[] = Array.isArray(ev.attendees) ? ev.attendees : [];
    if (attendees.some((a) => String(a?.email || "").trim().toLowerCase() === cleanEmail)) {
      return true;
    }
  }

  const normName = normalizeAccents(opts.leadName || "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normName || normName.length < 5 || /^(contacto(?:\s+whatsapp)?|prospecto(?:\s+web)?)$/i.test(normName)) {
    return false;
  }
  const summaryNorm = normalizeAccents(String(ev.summary || ""));
  const descNorm = normalizeAccents(String(ev.description || ""));
  const haystack = `${summaryNorm} ${descNorm}`;
  const escaped = normName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wholeNameRegex = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
  if (!wholeNameRegex.test(haystack)) return false;

  const isSetterOrSilvaniaEvent =
    /\b(silvania|acceso\s+anticipado|reuni[oó]n|demo|cita|setter)\b/i.test(summaryNorm) ||
    /\b(setter|participante:|observaciones:|acceso\s+anticipado)\b/i.test(descNorm);
  return isSetterOrSilvaniaEvent;
}

export async function findExistingAppointmentForLead(
  ownerUserId: number,
  opts: {
    cleanChatId?: string;
    convKey?: string;
    channel?: string;
    leadName?: string;
    leadEmail?: string;
    calendarClientOverride?: FindFreeSlotsOptions["calendarClientOverride"];
    eventsOverride?: any[];
    now?: Date;
  }
): Promise<SetterBookingRecord | undefined> {
  const now = opts.now || new Date();
  const todayYmd = getMadridYmdParts(now).ymd;

  // 1. Memoria en proceso
  if (opts.cleanChatId) {
    const mem = bookedLeadChats.get(opts.cleanChatId);
    if (mem?.ok && (!mem.fechaCita || mem.fechaCita >= todayYmd)) {
      return mem;
    }
  }

  // 2. Persistencia SQLite (sobrevive reinicios de contenedor y comparte entre canales)
  const stored = dbService.getSetterBookingByIdentity({
    userId: ownerUserId,
    conversationKey: opts.convKey,
    unipileChatId: opts.cleanChatId,
    leadEmail: opts.leadEmail,
    leadName: opts.leadName,
    todayYmd,
  });
  if (stored) {
    const rec: SetterBookingRecord = {
      ok: true,
      eventId: stored.eventId,
      eventTitle: stored.eventTitle,
      eventLink: buildCanonicalCalendarLink(stored.eventId, stored.eventLink),
      meetLink: stored.meetLink || undefined,
      sheetRecorded: stored.sheetRecorded,
      sheetLink: stored.sheetLink || undefined,
      fechaCita: stored.fechaCita,
      horaCita: stored.horaCita,
      slotLabel: stored.slotLabel,
      leadEmail: stored.leadEmail || undefined,
      alreadySentToLead: stored.alreadySentToLead,
    };
    if (opts.cleanChatId) bookedLeadChats.set(opts.cleanChatId, rec);
    return rec;
  }

  // 3. Consulta directa a eventos próximos de Google Calendar (detecta reservas manuales hechas fuera del Setter)
  try {
    let events: any[] | null = Array.isArray(opts.eventsOverride) ? opts.eventsOverride : null;
    if (!events) {
      let cal = opts.calendarClientOverride;
      if (!cal) {
        const auth = await getGoogleAuthForUser(ownerUserId).catch(() => null);
        if (auth) cal = google.calendar({ version: "v3", auth }) as any;
      }
      if (cal?.events?.list) {
        const timeMin = new Date(now.getTime() - 2 * 3600_000).toISOString();
        const timeMax = new Date(now.getTime() + 21 * 86400_000).toISOString();
        const resp = await cal.events.list({
          calendarId: "primary",
          timeMin,
          timeMax,
          timeZone: "Europe/Madrid",
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 50,
        });
        events = resp?.data?.items || [];
      }
    }

    if (events && events.length > 0) {
      const matched = events.find((ev) =>
        doesCalendarEventMatchLead(ev, { leadEmail: opts.leadEmail, leadName: opts.leadName })
      );
      if (matched) {
        const startRaw = matched.start?.dateTime || matched.start?.date;
        if (startRaw) {
          const { fechaCita, horaCita } = computeMadridSlotIsoRange(startRaw, 30);
          const startMs = Date.parse(startRaw);
          const slotLabel = Number.isFinite(startMs)
            ? formatSetterSlotLabel(startMs, horaCita)
            : `${fechaCita} ${horaCita}`;
          const videoEntry = matched.conferenceData?.entryPoints?.find((ep: any) => ep.entryPointType === "video")?.uri;
          const meetLink = String(matched.hangoutLink || videoEntry || "").trim() || undefined;
          const eventTitle = String(matched.summary || "Reunión agendada").trim();
          const eventId = String(matched.id || "");
          const eventLink = buildCanonicalCalendarLink(eventId, matched.htmlLink || undefined);
          const attendeeEmail =
            opts.leadEmail ||
            (Array.isArray(matched.attendees)
              ? String(matched.attendees.find((a: any) => a?.email && !a?.self)?.email || "").trim()
              : "") ||
            undefined;

          const rec: SetterBookingRecord = {
            ok: true,
            eventId,
            eventTitle,
            eventLink,
            meetLink,
            sheetRecorded: false,
            fechaCita,
            horaCita,
            slotLabel,
            leadEmail: attendeeEmail,
          };

          if (opts.cleanChatId) bookedLeadChats.set(opts.cleanChatId, rec);
          if (opts.convKey && eventId) {
            dbService.upsertSetterBooking({
              conversationKey: opts.convKey,
              userId: ownerUserId,
              unipileChatId: opts.cleanChatId,
              channel: opts.channel || "LINKEDIN",
              leadName: opts.leadName || eventTitle,
              leadEmail: attendeeEmail,
              eventId,
              eventTitle,
              eventLink,
              meetLink,
              fechaCita,
              horaCita,
              slotLabel,
            });
          }
          return rec;
        }
      }
    }
  } catch (calLookupErr: any) {
    console.warn("⚠️ [SetterLookup] No se pudo verificar citas previas en Calendar:", calLookupErr?.message || calLookupErr);
  }

  return undefined;
}

async function notifyAdminSetterBooking(
  bot: any,
  adminId: number,
  reply: PendingLeadReply,
  booking: SetterBookingRecord,
  opts?: { sendLeadMeetButton?: boolean }
): Promise<void> {
  if (!bot?.api?.sendMessage) return;
  const ownerEmail = await dbService.getUserEmail(adminId).catch(() => null);
  const ownerEventLink = appendCalendarAuthUser(booking.eventLink, ownerEmail);
  const mobileDayLink = buildCalendarDayUrl(booking.fechaCita, ownerEmail);
  const meetLine = booking.meetLink ? `\n📹 **Google Meet:** [Google Meet](${booking.meetLink})` : "";
  const sheetLine = booking.sheetRecorded && booking.sheetLink
    ? `\n📊 **Sheet Leads:** [Leads y Citas Agendadas](${booking.sheetLink})`
    : `\n⚠️ **Aviso:** Cita OK en Calendar; falló registro en Sheet (${booking.sheetError || "error"})`;

  const hasValidEmail = Boolean(booking.leadEmail && booking.leadEmail.includes("@"));
  const emailDisplay = hasValidEmail
    ? `${booking.leadEmail} _(✅ invitación Google Calendar/Meet enviada)_`
    : (booking.leadEmail || "No facilitado (WhatsApp)");

  const channelLabel = String(reply.channel || "WHATSAPP").toUpperCase();
  const notifyMessage =
    `🎉 **NUEVA CITA AGENDADA DESDE SETTER (${channelLabel})**\n\n` +
    `👤 **Lead:** ${reply.leadName}\n` +
    `📧 **Email:** ${emailDisplay}\n` +
    `📅 **Fecha:** ${booking.slotLabel || `${booking.fechaCita} ${booking.horaCita}`}\n` +
    `🔗 **Evento Calendar:** [${booking.eventTitle}](${ownerEventLink})\n` +
    `📱 **Vista móvil (día):** [Abrir día en Calendar](${mobileDayLink})` +
    `${meetLine}` +
    `${sheetLine}\n` +
    `🆔 **ID Evento:** \`${booking.eventId}\``;

  let replyMarkup: InlineKeyboard | undefined;
  if (opts?.sendLeadMeetButton && reply.unipileChatId && !reply.unipileChatId.startsWith("sim_")) {
    pendingReplies.set(reply.id, reply);
    const first = reply.leadName.split(" ")[0] || reply.leadName;
    replyMarkup = new InlineKeyboard().text(
      `📩 Enviar enlace Meet a ${first}`,
      `setter_sendmeet_${reply.id}`
    );
  }

  await sendTelegramMarkdownSafe(
    bot.api,
    adminId,
    notifyMessage,
    replyMarkup ? { reply_markup: replyMarkup } : {}
  );
}

export const leadSetter = {
  getSetterMode(userId: number): SetterMode {
    const cached = setterModeTracker.get(userId);
    if (cached) return cached;
    const stored = dbService.getSetterMode(userId);
    setterModeTracker.set(userId, stored);
    return stored;
  },

  setSetterMode(userId: number, mode: SetterMode): void {
    setterModeTracker.set(userId, mode);
    dbService.setSetterMode(userId, mode);
  },

  /**
   * Comprueba si el usuario ha alcanzado el límite diario seguro (10 leads).
   */
  checkDailyLimit(userId: number): { allowed: boolean; currentCount: number; max: number } {
    const today = getTodayKey();
    const userKey = String(userId);
    const record = dailyUsageTracker.get(userKey);

    if (!record || record.date !== today) {
      dailyUsageTracker.set(userKey, { date: today, count: 0 });
      return { allowed: true, currentCount: 0, max: MAX_DAILY_LEADS };
    }

    return {
      allowed: record.count < MAX_DAILY_LEADS,
      currentCount: record.count,
      max: MAX_DAILY_LEADS
    };
  },

  /**
   * Incrementa el contador diario o desbloquea un lote adicional con /setter more
   */
  incrementDailyCount(userId: number, quantity: number = 10): void {
    const today = getTodayKey();
    const userKey = String(userId);
    const record = dailyUsageTracker.get(userKey);

    if (!record || record.date !== today) {
      dailyUsageTracker.set(userKey, { date: today, count: quantity });
    } else {
      record.count += quantity;
    }
  },

  /**
   * Desbloquea un lote extra manual (/setter more o /setter 10)
   */
  unlockExtraBatch(userId: number): void {
    const userKey = String(userId);
    const today = getTodayKey();
    // Reinicia el contador diario para permitir un nuevo lote de 10
    dailyUsageTracker.set(userKey, { date: today, count: 0 });
  },

  /**
   * Comprueba si el usuario ya configuró su carpeta silvania/setter/.
   * Si las plantillas están en blanco, lanza onboarding escalonado sin suplantar otra marca.
   */
  async ensureConfiguredOrPromptOnboarding(
    bot: any,
    userId: number
  ): Promise<{ ok: boolean; profile: SetterBusinessProfile }> {
    const profile = await agentProfilesService.ensureSetterStructure(userId, true);
    if (profile.configured) {
      return { ok: true, profile };
    }

    // Si es administrador existente y no pidió reset explícito, conservar 100% su configuración previa de Silvania sin pedir setup inicial
    if (agentProfilesService.isAdminUser(userId) && !agentProfilesService.wasExplicitlyResetToBlank(userId)) {
      const preset = await agentProfilesService.loadSilvaniaSetterPreset(userId);
      return { ok: true, profile: preset };
    }

    const kb = new InlineKeyboard().text("✨ Configurar Mi Negocio (3 pasos)", "setter_onb_start");
    if (agentProfilesService.isAdminUser(userId)) {
      kb.row().text("🚀 Cargar Preset Silvania AI", "setter_onb_preset_silvania");
    }

    await bot.api.sendMessage(
      userId,
      `🎯 *Setter IA · Configura tu Negocio Primero*\n` +
      `───────────────────────────\n\n` +
      `Acabo de preparar tu carpeta en Google Drive (\`silvania/setter/\`) con plantillas en blanco:\n` +
      `• \`empresa_y_oferta.md\`\n• \`icp_y_exclusiones.md\`\n• \`objeciones_y_tono.md\`\n\n` +
      `Para no contactar ni responder en LinkedIn con datos genéricos, dime qué vendes y a quién buscas. Puedes pulsar el botón abajo o dictarme una nota de voz.`,
      { parse_mode: "Markdown", reply_markup: kb }
    );
    return { ok: false, profile };
  },

  /**
   * Construye una nota de invitación <= 195 caracteres adaptada al negocio configurado.
   */
  buildConnectionNoteForProspect(
    firstName: string,
    headline: string,
    profile?: SetterBusinessProfile
  ): string {
    if (profile?.configured && profile.inviteTemplate) {
      const sectorHint = (headline || "tu sector").split(/[|,–-]/)[0].trim().slice(0, 32) || "tu sector";
      return profile.inviteTemplate
        .replace(/\[Nombre\]/gi, firstName)
        .replace(/\[Sector\]/gi, sectorHint)
        .replace(/\[Empresa\]/gi, profile.companyName || "nuestro equipo")
        .slice(0, 195);
    }
    if (profile?.configured) {
      const biz = profile.companyName || "nuestro equipo";
      const val = (profile.valuePropShort || profile.offerSummary || "").slice(0, 75);
      return `Hola ${firstName}, veo tu labor en LinkedIn. Desde ${biz} ayudamos con ${val}. ¿Conectamos?`.slice(0, 195);
    }
    return `Hola ${firstName}, veo tu perfil en LinkedIn y me gustaría conectar contigo por aquí.`.slice(0, 195);
  },

  /**
   * Genera el pack completo de prospección adaptado a un nicho o perfil
   */
  getPack(personaKey: string, city: string = "España", profile?: SetterBusinessProfile): ProspectingPersona | undefined {
    const cleanCity = city.trim();
    if (profile?.configured && !profile.isSilvaniaPreset) {
      const targetRole = profile.targetRoles.join(", ") || personaKey || "Clientes ideales";
      const senderLabel = profile.companyName || "Nuestro equipo";
      const offer = profile.offerSummary || profile.valuePropShort || "nuestra solución";
      const cta = profile.goalCta || "una breve llamada de 15 min";
      const dorkKw = (personaKey && personaKey !== "custom" ? personaKey : profile.targetRoles[0] || "director");
      return {
        key: "custom",
        name: `${senderLabel} · ${personaKey || targetRole}`,
        emoji: "🎯",
        targetRole,
        mainPain: `Clientes que necesitan ${offer}`,
        dorkSearch: `site:linkedin.com/in ("${dorkKw}") ${cleanCity ? `"${cleanCity}"` : ""}`.trim(),
        connectionNote: this.buildConnectionNoteForProspect("[Nombre]", targetRole, profile),
        followUpMessage:
          `¡Hola [Nombre]! Gracias por conectar.\n\n` +
          `En ${senderLabel} ayudamos a perfiles como el tuyo con ${offer}.\n\n` +
          `¿Cómo estáis gestionando actualmente esta parte? Si te encaja, podemos ver cómo aplicarlo con ${cta}.`,
        objections: {
          noTime: profile.objectionNoTime || "Totalmente comprensible. Son solo 10-15 minutos enfocados en tu caso real.",
          price: profile.objectionPrice || profile.pricingRule || "Se adapta a cada cliente; lo vemos sin compromiso.",
          alreadyHaveTools: profile.objectionTools || "Complementamos lo que ya usas para mejorar resultados sin fricción.",
        },
        meetingProposal:
          `Genial [Nombre]. Para verlo en directo (${cta}):\n` +
          `📅 ¿Te viene mejor este Jueves a las 11:00 o Viernes a las 16:30?` +
          (profile.calendarLinkOrFlow ? `\n🔗 ${profile.calendarLinkOrFlow}` : ""),
      };
    }

    const normKey = personaKey.toLowerCase().trim();
    let foundKey = "autonomos";

    if (normKey.includes("inmob") || normKey.includes("piso") || normKey.includes("casa")) {
      foundKey = "inmobiliaria";
    } else if (normKey.includes("comer") || normKey.includes("ventas") || normKey.includes("sales")) {
      foundKey = "comerciales";
    } else if (normKey.includes("empren") || normKey.includes("fundad") || normKey.includes("ceo") || normKey.includes("startup")) {
      foundKey = "emprendedores";
    } else {
      foundKey = "autonomos";
    }

    const persona = PERSONAS[foundKey];
    if (!persona) return undefined;

    return {
      ...persona,
      dorkSearch: persona.dorkSearch.replace("[CIUDAD]", cleanCity ? `"${cleanCity}"` : "")
    };
  },

  /**
   * Formatea el pack de prospección en Markdown listo para el chat de Telegram
   */
  formatTelegramReport(persona: ProspectingPersona, city: string = "España", profile?: SetterBusinessProfile): string {
    if (profile?.configured && !profile.isSilvaniaPreset) {
      const searchKw = persona.targetRole.split(",")[0]?.trim() || "profesional";
      const linkedinDirectUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${searchKw} ${city}`)}`;
      const googleDirectUrl = `https://www.google.com/search?q=${encodeURIComponent(persona.dorkSearch)}`;

      return (
        `🎯 *PLAYBOOK SETTER (${(profile.companyName || "TU NEGOCIO").toUpperCase()})*\n` +
        `───────────────────────────\n\n` +
        `👤 *Remitente:* ${profile.senderName || "Equipo"} (${profile.roleTitle || "-"})\n` +
        `📌 *Perfil Objetivo:* ${persona.targetRole}\n` +
        `💡 *Oferta:* _${profile.offerSummary || profile.valuePropShort}_\n\n` +
        `🚀 *Búsqueda Directa en 1 Clic:*\n` +
        `• 👉 [Abrir Lista en LinkedIn](${linkedinDirectUrl})\n` +
        `• 🌐 [Abrir Perfiles en Google](${googleDirectUrl})\n\n` +
        `📨 *1. Nota de Invitación (${persona.connectionNote.length}/198 car.):*\n` +
        `\`\`\`text\n${persona.connectionNote}\n\`\`\`\n\n` +
        `💬 *2. Primer Mensaje tras Conectar:*\n` +
        `\`\`\`text\n${persona.followUpMessage}\n\`\`\`\n\n` +
        `🛡️ *3. Manejo de Objeciones:*\n` +
        `• *Sin tiempo:* _${persona.objections.noTime}_\n` +
        `• *Precio:* _${persona.objections.price}_\n` +
        `• *Ya tiene proveedor:* _${persona.objections.alreadyHaveTools}_\n\n` +
        `📅 *4. Propuesta de Cierre:*\n` +
        `\`\`\`text\n${persona.meetingProposal}\n\`\`\`\n\n` +
        `🛡️ *Límite Anti-Baneo:* 10/día (ampliable con \`/setter more\`). Para editar tu perfil: \`/setter config\`.`
      );
    }

    const keywordMap: Record<string, string> = {
      inmobiliaria: "asesor inmobiliario",
      autonomos: "consultor autonomo",
      comerciales: "ejecutivo comercial ventas",
      emprendedores: "fundador ceo director"
    };
    const baseKeyword = keywordMap[persona.key] || "consultor";
    const linkedinDirectUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${baseKeyword} ${city}`)}`;
    const googleDirectUrl = `https://www.google.com/search?q=${encodeURIComponent(persona.dorkSearch)}`;

    const validationUniversalNote = "¡Hola! Estamos validando una herramienta verificada por Google que gestiona por voz tu Google Workspace desde Telegram. Es gratis. ¿Conectamos?";
    const noNoteFollowUpShort =
      "¡Hola! Gracias por conectar. Estamos validando una IA verificada por Google para gestionar Calendar, Gmail, Sheets, Youtube, web research entre otras muchas cosas por voz desde Telegram, consiguiendo ahorrar +2h al día en tareas repetitivas, como agendar reuniones, etc. ¿Te paso el enlace para que la pruebes? ¡Es gratis!";
    const validationFollowUp =
      "¡Gracias por conectar! Estamos en fase de validación de Silvania CoreAgent (https://silvania.ai): un asistente verificado por Google que te permite agendar en Calendar, registrar datos en Sheets y redactar correos simplemente enviando un audio en Telegram.\n\n" +
      "Estamos dando acceso gratuito a profesionales para conocer vuestro feedback real y ahorrarte hasta 2h al día.\n\n" +
      "¿Te paso el acceso directo para probarlo gratis o prefieres verlo en 5 min por Google Meet?";

    return (
      `🎯 *PLAYBOOK SETTER B2B: ${persona.name.toUpperCase()}*\n` +
      `───────────────────────────\n\n` +
      `📌 *Perfil Objetivo:* ${persona.targetRole}\n` +
      `⚠️ *Dolor Principal:* _${persona.mainPain}_\n\n` +
      `🚀 *Búsqueda Directa en 1 Clic (Sin copiar nada):*\n` +
      `• 👉 [Abrir Lista de Personas en LinkedIn](${linkedinDirectUrl})\n` +
      `• 🌐 [Abrir Perfiles desde Google](${googleDirectUrl})\n\n` +
      `⭐ *1A. Nota Universal de Validación (143 caracteres - Copiar y pegar directo sin editar nada):*\n` +
      `\`\`\`text\n${validationUniversalNote}\n\`\`\`\n\n` +
      `📨 *1B. Nota Personalizada por Sector (< 200 caracteres):*\n` +
      `\`\`\`text\n${persona.connectionNote}\n\`\`\`\n\n` +
      `💬 *2A. Si enviaste "Conectar" SIN nota y te han aceptado (Corto y Directo):*\n` +
      `\`\`\`text\n${noNoteFollowUpShort}\n\`\`\`\n\n` +
      `💬 *2B. Mensaje Completo tras Conectar (Enfoque Validación Gratis):*\n` +
      `\`\`\`text\n${validationFollowUp}\n\`\`\`\n\n` +
      `💬 *2C. Mensaje tras Conectar (Enfoque Dolor Específico):*\n` +
      `\`\`\`text\n${persona.followUpMessage}\n\`\`\`\n\n` +
      `🛡️ *3. Manejo de Objeciones:*\n` +
      `• *Si dice "No tengo tiempo":*\n_${persona.objections.noTime}_\n\n` +
      `• *Si pregunta por el precio:*\n_${persona.objections.price}_\n\n` +
      `• *Si dice "Ya uso otras herramientas":*\n_${persona.objections.alreadyHaveTools}_\n\n` +
      `📅 *4. Propuesta de Cierre en Google Calendar:* \n` +
      `\`\`\`text\n${persona.meetingProposal}\n\`\`\`\n\n` +
      `🎥 *Google Meet:* Automático con enlace único generado por Google Calendar.\n\n` +
      `🛡️ *Seguridad Anti-Baneo:* Límite seguro activo (10 invitaciones/día). Para pedir 10 adicionales: \`/setter more\` o \`/setter 10\`.`
    );
  },

  /**
   * Calcula 2 huecos reales en los próximos días laborables consultando Google Calendar si está conectado.
   */
  async getSuggestedCalendarSlots(
    userId: number,
    opts?: Pick<FindFreeSlotsOptions, "daysAhead" | "durationMinutes" | "now" | "calendarClientOverride" | "eventsOverride">
  ): Promise<{ primaryStart: string; primaryLabel: string; secondaryStart: string; secondaryLabel: string; verifiedWithCalendar: boolean }> {
    const res = await calendarFindFreeSlots(userId, {
      count: 2,
      durationMinutes: opts?.durationMinutes ?? 30,
      daysAhead: opts?.daysAhead ?? 10,
      allowSameDay: false,
      preferDifferentDays: true,
      now: opts?.now,
      calendarClientOverride: opts?.calendarClientOverride,
      eventsOverride: opts?.eventsOverride,
    });

    const first = res.slots[0];
    const second = res.slots[1] || res.slots[0];

    return {
      primaryStart: first?.startIso || "",
      primaryLabel: first?.label || "próximo hueco disponible",
      secondaryStart: second?.startIso || "",
      secondaryLabel: second?.label || first?.label || "siguiente hueco disponible",
      verifiedWithCalendar: res.verifiedWithCalendar,
    };
  },

  /**
   * Ejecuta la reserva real en Google Calendar (+ Meet) y registra en Google Sheet canónica y analytics.
   */
  async executeSetterBooking(
    bot: any,
    ownerUserId: number,
    reply: PendingLeadReply,
    opts?: {
      slotStart?: string;
      slotLabel?: string;
      leadEmail?: string;
      sendLeadMeetButton?: boolean;
      calendarClientOverride?: FindFreeSlotsOptions["calendarClientOverride"];
      eventsOverride?: any[];
    }
  ): Promise<SetterBookingRecord> {
    const cleanChatId = reply.unipileChatId && !reply.unipileChatId.startsWith("sim_") ? reply.unipileChatId : "";
    if (cleanChatId) {
      const existing = bookedLeadChats.get(cleanChatId);
      if (existing && existing.ok) {
        reply.bookedRecord = existing;
        return existing;
      }
    }

    const rawSlotStart = opts?.slotStart || reply.selectedSlotStart || reply.proposedSlotStart || `${getTodayKey()}T11:00:00`;
    const lockKey = cleanChatId || `${ownerUserId}:${normalizeAccents(reply.leadName)}:${rawSlotStart}`;
    if (inFlightBookingLocks.has(lockKey)) {
      return {
        ok: false,
        eventId: "",
        eventTitle: "Reserva en curso",
        eventLink: "",
        sheetRecorded: false,
        fechaCita: "",
        horaCita: "",
        slotLabel: opts?.slotLabel || rawSlotStart,
        error: "Ya hay una reserva en curso para este contacto. Espera unos segundos.",
      };
    }

    inFlightBookingLocks.add(lockKey);
    try {
      const slotLabel = opts?.slotLabel || reply.selectedSlotLabel || reply.proposedSlotLabel || rawSlotStart;
      const leadEmail = (opts?.leadEmail ?? reply.leadEmail ?? "").trim();
      const slotTimes = computeMadridSlotIsoRange(rawSlotStart, 30);

      const prof = agentProfilesService.getCachedSetterProfile(ownerUserId);
      const pilotProfile =
        reply.pilotAgentId && reply.pilotAgentId !== "silvania"
          ? resolvePilotWidgetProfile(reply.pilotAgentId, ownerUserId)
          : null;
      const isPilotClient = Boolean(pilotProfile?.isPilotClient);
      const isSilvania = !isPilotClient && (reply.isSilvaniaIdentity ?? isSilvaniaSetterIdentity(prof));
      const channelUpper = String(reply.channel || "WHATSAPP").toUpperCase();
      const calBrand = isSilvania
        ? "Acceso Anticipado Silvania AI"
        : `Reunión ${prof.companyName || "Silvania AI"}`;
      const eventTitle = isPilotClient && pilotProfile
        ? pilotProfile.buildCalendarTitle(reply.leadName)
        : `${calBrand} - ${reply.leadName}`;
      const pilotNotes = buildLeadObservationsSummary({
        explicitNotes: reply.observaciones,
        messages: [{ sender: "lead", text: reply.messageText }],
      }) || `Canal: ${channelUpper}`;
      const eventDesc = isPilotClient && pilotProfile
        ? pilotProfile.buildCalendarDescription({
            leadName: reply.leadName,
            leadEmail: leadEmail || "No facilitado (WhatsApp)",
            notes: pilotNotes,
          })
        : isSilvania
          ? `Sesión de validación y acceso anticipado agendada vía Setter ${channelUpper}.\nParticipante: ${reply.leadName}\nEmail: ${leadEmail || "No facilitado (WhatsApp)"}${reply.observaciones ? `\nObservaciones: ${reply.observaciones}` : ""}`
          : `Reunión breve con ${prof.companyName || "nuestro equipo"} junto a ${reply.leadName} (${reply.leadRole}).\nOrigen: Setter IA (${channelUpper}).${reply.observaciones ? `\nObservaciones: ${reply.observaciones}` : ""}`;

      // Verificar antes de reservar que el hueco siga realmente libre en Calendar
      try {
        const avail = await isCalendarSlotFree(ownerUserId, slotTimes.startIso, 30, {
          calendarClientOverride: opts?.calendarClientOverride,
          eventsOverride: opts?.eventsOverride,
        });
        if (avail.verified && !avail.free) {
          const altsText = avail.alternatives.length > 0
            ? ` Huecos libres recomendados: ${avail.alternatives.map((a) => a.label).join(" o ")}.`
            : "";
          return {
            ok: false,
            eventId: "",
            eventTitle,
            eventLink: "",
            sheetRecorded: false,
            fechaCita: slotTimes.fechaCita,
            horaCita: slotTimes.horaCita,
            slotLabel,
            leadEmail: leadEmail || undefined,
            alternatives: avail.alternatives,
            error: `Ese horario (${slotTimes.fechaCita} ${slotTimes.horaCita}) ya está ocupado en Google Calendar.${altsText}`,
          };
        }
      } catch (availErr: any) {
        console.warn("⚠️ [SetterBooking] Error comprobando disponibilidad en Calendar:", availErr?.message || availErr);
      }

      const calRes = await calendarCreateStructured(
        ownerUserId,
        eventTitle,
        slotTimes.startIso,
        slotTimes.endIso,
        eventDesc,
        leadEmail && leadEmail.includes("@") ? [leadEmail] : undefined
      );

      if (!calRes.ok || !calRes.eventId) {
        return {
          ok: false,
          eventId: "",
          eventTitle,
          eventLink: "",
          sheetRecorded: false,
          fechaCita: slotTimes.fechaCita,
          horaCita: slotTimes.horaCita,
          slotLabel,
          leadEmail: leadEmail || undefined,
          error: calRes.error || "No se pudo crear la cita en Google Calendar.",
        };
      }

      let sheetRecorded = false;
      let sheetLink: string | undefined;
      let sheetError: string | undefined;
      const isOwnerAdmin = agentProfilesService.isAdminUser(ownerUserId);

      const isCliTenantBooking = Boolean(isPilotClient && pilotProfile?.agentId.startsWith("cli_"));
      if (!isCliTenantBooking && (isPilotClient || isSilvania || isOwnerAdmin)) {
        const sheetRes = await appendLeadRow(
          {
            nombre: reply.leadName,
            email: leadEmail || "No facilitado (WhatsApp)",
            fechaCita: slotTimes.fechaCita,
            horaCita: slotTimes.horaCita,
            canalOrigen: isPilotClient && pilotProfile
              ? pilotProfile.leadChannelLabel
              : channelUpper === "WHATSAPP"
                ? "WhatsApp Silvania"
                : `Setter ${channelUpper}`,
            voz: isPilotClient && pilotProfile
              ? pilotProfile.displayName
              : channelUpper === "WHATSAPP"
                ? "WhatsApp IA"
                : channelUpper,
            eventId: calRes.eventId,
            eventLink: calRes.eventLink,
            meetLink: calRes.meetLink,
            observaciones:
              reply.observaciones ||
              buildLeadObservationsSummary({ messages: [{ sender: "lead", text: reply.messageText }] }),
          },
          ownerUserId
        );
        sheetRecorded = sheetRes.ok;
        sheetLink = sheetRes.sheetLink;
        sheetError = sheetRes.error;
      }

      const record: SetterBookingRecord = {
        ok: true,
        eventId: calRes.eventId,
        eventTitle: calRes.eventTitle,
        eventLink: calRes.eventLink,
        meetLink: calRes.meetLink,
        sheetRecorded,
        sheetLink,
        sheetError,
        fechaCita: slotTimes.fechaCita,
        horaCita: slotTimes.horaCita,
        slotLabel,
        leadEmail: leadEmail || undefined,
      };

      reply.bookedRecord = record;
      if (cleanChatId) {
        bookedLeadChats.set(cleanChatId, record);
      }
      const convKeyPersist = buildSetterConversationKey(
        reply.channel,
        cleanChatId || reply.unipileChatId,
        reply.leadProfileUrl || reply.leadName
      );
      dbService.upsertSetterBooking({
        conversationKey: convKeyPersist,
        userId: ownerUserId,
        unipileChatId: cleanChatId || undefined,
        channel: channelUpper,
        leadName: reply.leadName,
        leadEmail: leadEmail || undefined,
        eventId: calRes.eventId,
        eventTitle: calRes.eventTitle,
        eventLink: calRes.eventLink,
        meetLink: calRes.meetLink,
        fechaCita: slotTimes.fechaCita,
        horaCita: slotTimes.horaCita,
        slotLabel,
        sheetRecorded,
        sheetLink,
      });

      // Actualizar también el CRM de Leads (LinkedIn / WhatsApp) a `demo_agendada`
      await syncSetterLeadToCrm(ownerUserId, reply, {
        estado: "demo_agendada",
        proximoPaso: `Demo agendada (${slotTimes.fechaCita} ${slotTimes.horaCita})`,
        notas: calRes.meetLink
          ? `Meet: ${calRes.meetLink}${leadEmail ? ` · Email: ${leadEmail}` : ""}`
          : `Calendar ID: ${calRes.eventId}`,
      }).catch(() => {});

      trackEvent(ANALYTICS_EVENTS.UNIPILE_BOOKING_COMPLETED, "modules", ownerUserId, {
        channel: channelUpper,
        nombre: reply.leadName.slice(0, 80),
        email: leadEmail.slice(0, 100),
        eventId: calRes.eventId,
        fechaCita: slotTimes.fechaCita,
        horaCita: slotTimes.horaCita,
        sheetOk: sheetRecorded,
        hasMeet: Boolean(calRes.meetLink),
      });

      await notifyAdminSetterBooking(bot, ownerUserId, reply, record, {
        sendLeadMeetButton: opts?.sendLeadMeetButton,
      });
      return record;
    } finally {
      inFlightBookingLocks.delete(lockKey);
    }
  },

  /**
   * Genera una respuesta inteligente con IA a un mensaje entrante (WhatsApp / LinkedIn / Unipile)
   * aplicando la guía oficial de Silvania.ai, flujo consultivo de punto de dolor y reglas cero-alucinación.
   */
  async generateSuggestedReply(
    leadName: string,
    leadRole: string,
    messageText: string,
    personaKey?: string,
    slots?: { primaryStart?: string; primaryLabel: string; secondaryStart?: string; secondaryLabel: string },
    threadHistory?: Array<{ sender: "me" | "lead"; text: string }>,
    setterProfile?: SetterBusinessProfile,
    channel: string = "LINKEDIN",
    extra?: {
      alreadyBooked?: SetterBookingRecord;
      chosenSlot?: { start: string; label: string } | null;
      leadEmail?: string;
      hasHumanName?: boolean;
      pilotAgentId?: string;
      inboundWasAudio?: boolean;
      spokenEmailNeedsText?: boolean;
      emailPendingConfirmation?: boolean;
    }
  ): Promise<string> {
    const slot1 = slots?.primaryLabel || "mañana a las 10:30";
    const slot2 = slots?.secondaryLabel || "pasado mañana a las 16:30";
    const upperChannel = String(channel || "LINKEDIN").toUpperCase();
    const isWhatsApp = upperChannel === "WHATSAPP";
    const channelNameEs = isWhatsApp ? "WhatsApp" : upperChannel === "INSTAGRAM" ? "Instagram DM" : "LinkedIn";

    const priorHistory = cleanPriorHistory(threadHistory, messageText);
    const historyText = priorHistory.length > 0
      ? priorHistory.map((m) => `${m.sender === "me" ? "Nosotros" : leadName}: "${m.text}"`).join("\n")
      : "(Primer mensaje / sin historial previo)";

    if (extra?.alreadyBooked?.ok) {
      const first = leadName.split(" ")[0] || leadName;
      return buildAlreadyBookedFollowupReply(
        first === "Contacto" ? "qué tal" : first,
        messageText,
        priorHistory,
        extra.alreadyBooked
      );
    }

    if (extra?.spokenEmailNeedsText) {
      return `Para no equivocarme al enviar la invitación, ¿me escribes el correo en un mensaje de texto?`;
    }

    if (isWhatsApp && extra?.emailPendingConfirmation && extra?.leadEmail) {
      return extra.chosenSlot
        ? `¿Envío la invitación para el ${extra.chosenSlot.label} a ${extra.leadEmail}?`
        : `¿Envío la invitación a ${extra.leadEmail}?`;
    }

    const isSilvania = isSilvaniaSetterIdentity(setterProfile);
    const leadTurns = priorHistory.filter((m) => m.sender === "lead").length + 1;
    const scheduleIntentRegex =
      /\b(reuni[oó]n|llamada|videollamada|call|meet|google\s+meet|calendly|agend\w*|quiero\s+(?:una\s+)?(?:demo|cita|llamada|reuni[oó]n)|acepto\s+(?:la\s+|esa\s+)?demo|pedir\s+cita|reservar|vernos|quedamos|cu[aá]ndo\s+podemos|ens[eé]ñamelo|huecos?|espacios?(?:\s+disponibles?)?|horarios?(?:\s+disponibles?)?|disponibilidad|tu\s+agenda)\b/i;
    const declinedThisTurn = isPoliteDeclineMessage(messageText);
    const declinedPreviously =
      !hasExplicitSilvaniaInterest(messageText) &&
      priorHistory.some((m) => m.sender === "lead" && isPoliteDeclineMessage(m.text));
    const reversePitchThisTurn = isReversePitchMessage(messageText);
    const explicitCallRequest = !declinedThisTurn && !reversePitchThisTurn && scheduleIntentRegex.test(messageText);
    const hadScheduleIntentInHistory =
      priorHistory.some((m) => m.sender === "lead" && scheduleIntentRegex.test(m.text)) ||
      Boolean(extra?.chosenSlot) ||
      Boolean(extra?.leadEmail && (didAssistantAskForEmail(priorHistory) || didAssistantMentionSlots(priorHistory)));
    const commercialInterestMature =
      !declinedThisTurn &&
      !declinedPreviously &&
      !reversePitchThisTurn &&
      leadTurns >= 2 &&
      /\b(para\s+mi\s+(?:negocio|empresa|taller|cl[ií]nica)|c[oó]mo\s+lo\s+(?:pongo|contrato|instalo|pruebo)|precios?|tarifas?|cu[aá]nto\s+cuesta|quiero\s+(?:una\s+)?demo|interesa\s+implantar)\b/i.test(
        messageText
      );
    const isMatureThread =
      !declinedThisTurn &&
      !declinedPreviously &&
      !reversePitchThisTurn &&
      leadTurns >= 3 &&
      /\b(?:me\s+interesa|c[oó]mo\s+funciona|probarlo|cita|huecos|espacios|meet|demo|correo|invitaci[oó]n)\b/i.test(
        messageText
      );
    const canOfferCalendar =
      !declinedThisTurn &&
      !declinedPreviously &&
      !reversePitchThisTurn &&
      (explicitCallRequest || hadScheduleIntentInHistory || commercialInterestMature || isMatureThread);

    const hasCustomBiz = Boolean(setterProfile?.configured);
    const identityLine = isSilvania
      ? `Silvania / Nia, asistente de Silvania.ai`
      : hasCustomBiz
        ? `${setterProfile!.senderName || "el equipo"} (${setterProfile!.roleTitle || "Atención"} de ${setterProfile!.companyName || "nuestro negocio"})`
        : (isWhatsApp ? "el equipo de atención de nuestro negocio" : "el remitente comercial");

    const offerContext = isSilvania
      ? `\n${SILVANIA_PRODUCT_GUIDE}\n`
      : hasCustomBiz
        ? `\nCONTEXTO DEL NEGOCIO QUE REPRESENTAS (silvania/setter/):\n` +
          `- Empresa: ${setterProfile!.companyName || "-"}\n` +
          `- Qué ofrecemos: ${setterProfile!.offerSummary || setterProfile!.valuePropShort || "-"}\n` +
          `- Precios/Prueba: ${setterProfile!.pricingRule || "Consultar sin compromiso"}\n` +
          `- Objetivo de cierre: ${setterProfile!.goalCta || (isWhatsApp ? "Agendar cita o resolver duda" : "Llamada o reunión breve")}\n` +
          `- Tono deseado: ${setterProfile!.tone || "Cercano, profesional y humano"}\n` +
          (setterProfile!.objectionNoTime ? `- Si dice no tengo tiempo: ${setterProfile!.objectionNoTime}\n` : "") +
          (setterProfile!.objectionPrice ? `- Si pregunta precio: ${setterProfile!.objectionPrice}\n` : "") +
          (setterProfile!.objectionTools ? `- Si ya trabaja con otro proveedor: ${setterProfile!.objectionTools}\n` : "")
        : "";

    try {
      let messagesForLlm: Array<{ role: "system" | "user" | "assistant"; content: string }>;

      if (isWhatsApp && isSilvania) {
        // Reutiliza exactamente el mismo cerebro conversacional del widget Silvania (Lucía / chat + voz)
        const silvaniaWidget = resolvePilotWidgetProfile("silvania", 0);
        const widgetPrompt = silvaniaWidget.buildSystemPrompt(
          {
            primaryStart: slots?.primaryStart || "",
            primaryLabel: slot1,
            secondaryStart: slots?.secondaryStart || "",
            secondaryLabel: slot2,
          },
          "whatsapp"
        );
        const stateLines =
          `\nESTADO DETECTADO EN EL HILO DE WHATSAPP:\n` +
          `- Nombre detectado: ${extra?.hasHumanName ? leadName : "aún no confirmado"}\n` +
          `- Turno actual del usuario (#${leadTurns}): ${canOfferCalendar ? "dudas ya encaminadas/interés claro — resuelve su punto y cierra invitando a probar CoreAgent (https://t.me/Silvania_Core_Agent_Bot) y unirse al acceso anticipado (o diagnóstico breve) terminando con pregunta" : "responde dudas/visión/ejemplos y pasa el turno SIEMPRE terminando con 2–3 ideas rápidas de respuesta + una pregunta directa (sin empujar reunión todavía)"}\n` +
          `- Origen último mensaje: ${extra?.inboundWasAudio ? "NOTA DE VOZ (NUNCA aceptes correo de voz; pide que lo escriba en texto)" : "TEXTO ESCRITO"}\n` +
          `- Hueco de interés: ${extra?.chosenSlot ? `"${extra.chosenSlot.label}"` : "ninguno todavía"}\n` +
          `- Email escrito: ${extra?.leadEmail || "ninguno todavía"}${extra?.emailPendingConfirmation && extra?.leadEmail ? ` (PENDIENTE DE CONFIRMAR: repite "${extra.leadEmail}" y pregunta "¿Envío la invitación a ${extra.leadEmail}?")` : ""}\n` +
          `- GUÍA OFICIAL RESUMIDA:\n${SILVANIA_PRODUCT_GUIDE}\n` +
          `- PROHIBICIÓN ANTI-ALUCINACIÓN DE HERRAMIENTAS: En este modo comercial NO tienes herramienta para enviar correos libres (gmail_send) ni acceder a Drive/Sheets privados. NUNCA digas "Ya he enviado el correo" ni simules envíos de emails; si piden enviar un email libre o acciones privadas de Workspace, indícales que se hace desde CoreAgent en Telegram (@Silvania_Core_Agent_Bot).\n` +
          `- FORMATO: 1 a 3 frases/párrafos breves, tono cercano y sin asteriscos/Markdown.`;

        const formattedHist = priorHistory.map((m) => ({
          role: (m.sender === "me" ? "assistant" : "user") as "assistant" | "user",
          content: m.text,
        }));
        messagesForLlm = [
          { role: "system", content: `${widgetPrompt}\n${stateLines}` },
          ...formattedHist,
          { role: "user", content: messageText },
        ];
      } else {
        let channelRule = "";
        if (isWhatsApp) {
          channelRule =
            `1. Longitud y estilo WhatsApp: 1 a 3 párrafos o frases cortas y cercanas (aptas para texto y voz, sin asteriscos ni tablas), un solo CTA como máximo.\n` +
            `2. ATENCIÓN REAL Y CIERRE ACTIVO: Si pregunta qué haces, ejemplos, precios o funcionamiento, responde con claridad y NUNCA termines en seco con una explicación; pasa siempre el turno al usuario dándole 2–3 ideas sobre qué contarte (sector, si le quita tiempo la agenda, clientes o redes) y cerrando con una pregunta directa.\n` +
            `3. EMAIL PARA INVITACIONES: Nunca aceptes emails dictados por nota de voz (pídelo por texto). Cuando escriba un correo nuevo, repítelo y pide confirmación ("¿Envío la invitación a nombre@dominio.com?") antes de confirmar cita.\n` +
            (canOfferCalendar
              ? `4. Tras resolver dudas o si pide cita/demo: invítale a probar CoreAgent / unirse al acceso anticipado o avanzar hacia "${setterProfile?.goalCta || "una breve llamada o diagnóstico"}" con opciones (${slot1}, ${slot2} o "dime qué día y hora te encaja").\n`
              : `4. NO ofrezcas reunión ni metas huecos de calendario en el saludo inicial ni antes de resolver 1–2 dudas informativas salvo que pida reunión expresamente.\n`);
        } else {
          const knownEmailNote = extra?.leadEmail
            ? `Email ya facilitado por el contacto: "${extra.leadEmail}" (NO lo vuelvas a pedir).`
            : `Email del contacto: aún no facilitado (si acepta o pide cita/Meet, pídeselo junto con los 2 huecos).`;
          const situationBlock =
            declinedThisTurn || declinedPreviously
              ? `SITUACIÓN CRÍTICA — DECLINÓ CON EDUCACIÓN: El contacto ha dicho que NO necesita el servicio ahora (y quizá te ofreció los suyos). ` +
                `Contesta en 1 o 2 frases muy cortas, naturales y humanas agradeciendo y cerrando con elegancia (sin insistir, sin preguntar por sus planes, SIN mencionar demos, citas, horarios ni Google Meet).`
              : reversePitchThisTurn
                ? `SITUACIÓN CRÍTICA — REVERSE-PITCH: El contacto NO te pide información de Silvania; te está ofreciendo SUS propios servicios (p. ej. reformas/diseño para TU oficina). ` +
                  `Responde como Eduardo en 1-2 frases breves declinando con naturalidad si no estás reformando, SIN confundir quién reforma qué y SIN pedirle cita ni Google Meet.`
                : canOfferCalendar
                  ? `CITA / DEMO ACTIVA (${knownEmailNote}): El contacto SÍ ha pedido o aceptado demo/espacios o ya envió su correo. ` +
                    `PROHIBIDO dar largas ("te escribo en breve", "en un ratito te digo", "te propongo un par de huecos" sin dar fechas). ` +
                    (extra?.chosenSlot
                      ? `Ya eligió el hueco "${extra.chosenSlot.label}". Confirma la reserva${extra?.leadEmail ? ` y que le enviamos la invitación oficial de Google Calendar + Meet a ${extra.leadEmail}` : " y pídele su correo si falta"}.`
                      : `DEBES incluir LITERALMENTE en esta respuesta nuestros dos huecos reales verificados: "${slot1}" y "${slot2}"` +
                        (extra?.leadEmail
                          ? ` y preguntarle cuál prefiere para mandarle ahora mismo la invitación con Google Meet a ${extra.leadEmail}.`
                          : ` y preguntarle cuál prefiere y a qué correo enviarle la invitación con Google Meet.`))
                  : `CONVERSACIÓN INICIAL SIN AGENDA: Responde en 1 o 2 frases breves y cercanas al contenido real de su mensaje. ` +
                    `PROHIBIDO soltar huecos de calendario, horarios ni Google Meet todavía porque aún no ha pedido demo ni reunión.`;

          channelRule =
            `1. Tono humano real de fundador español en LinkedIn DM: 1 o 2 frases cortas, naturales y directas (< 260 caracteres si no agendas).\n` +
            `2. CERO estilo IA / cero muletillas: PROHIBIDO empezar con "Aprecias mucho", "Suena muy interesante y ambicioso", "Gracias por compartir tu enfoque" o repetir su slogan. Mantén coherencia de persona (tuteo cercano o "vosotros" si escriben como equipo, NUNCA mezcles usted/su con tú/te).\n` +
            `3. DISTINGUE BIEN QUIÉN HABLA ("Nosotros/Eduardo" = quien envía como Silvania; "${leadName}" = el contacto): no confundas si te ofrecen sus servicios con que quieran contratar los tuyos.\n` +
            `4. ${situationBlock}\n`;
        }

        const formattedHist = priorHistory.map((m) => ({
          role: (m.sender === "me" ? "assistant" : "user") as "assistant" | "user",
          content: m.text,
        }));

        const systemContext =
          `Eres ${identityLine} respondiendo un mensaje privado en ${channelNameEs}.\n` +
          `IMPORTANTE SOBRE ROLES: los mensajes de "assistant" son los que TÚ/Eduardo enviaste antes; los de "user" son de ${leadName} (${leadRole}).\n` +
          `${offerContext}\n` +
          (extra?.leadEmail ? `Email conocido de ${leadName}: ${extra.leadEmail}\n` : "") +
          `REGLAS ESTRICTAS DE RESPUESTA:\n` +
          channelRule +
          `5. Nunca inventes precios, capacidades no disponibles ni enlaces Meet/Calendar.\n` +
          `6. Devuelve EXCLUSIVAMENTE el texto del mensaje de respuesta, sin comillas ni notas internas.`;

        messagesForLlm = [
          { role: "system", content: systemContext },
          ...formattedHist,
          { role: "user", content: messageText },
        ];
      }

      const response = await llmService.chatSimple(messagesForLlm);

      const rawText = response?.content ? String(response.content).trim() : "";
      if (rawText) {
        let sanitized = sanitizeUnverifiedMeetingText(rawText);
        // Salvaguarda anti-evasivas: si el hilo pide/espera cita o espacios y aún no se eligió hora, garantizar huecos reales en Calendar
        const shouldEnforceSlots =
          canOfferCalendar &&
          !declinedThisTurn &&
          !declinedPreviously &&
          !reversePitchThisTurn &&
          !extra?.pilotAgentId &&
          !extra?.alreadyBooked?.ok &&
          !extra?.chosenSlot &&
          !extra?.spokenEmailNeedsText &&
          !extra?.emailPendingConfirmation &&
          (!isWhatsApp || explicitCallRequest || hadScheduleIntentInHistory || Boolean(extra?.leadEmail));

        if (shouldEnforceSlots) {
          const hasConcreteHour = /\b\d{1,2}:\d{2}\b/.test(sanitized);
          const hasStallingPromise =
            /\b(te\s+escribo\s+en\s+breve|en\s+un\s+ratito|te\s+mando\s+la\s+invitaci[oó]n\s+en\s+un\s+ratito|te\s+propongo\s+un\s+par\s+de\s+huecos|para\s+cuadrar\s+esos\s+huecos|espacios?\s+disponibles?\s+luego)\b/i.test(
              sanitized
            );

          if (!hasConcreteHour || hasStallingPromise) {
            sanitized = sanitized
              .replace(
                /(?:M[aá]ndame\s+tu\s+correo[^.?!]*y\s+te\s+propongo\s+un\s+par\s+de\s+huecos[^.?!]*|Tomo\s+nota\s+del\s+correo\s+y\s+te\s+escribo\s+en\s+breve[^.?!]*|Te\s+escribo\s+en\s+breve(?:\s+por\s+aqu[ií])?(?:\s+o\s+te\s+mando\s+la\s+invitaci[oó]n)?[^.?!]*|Te\s+mando\s+la\s+invitaci[oó]n\s+en\s+un\s+ratito[^.?!]*)[.!?]*/gi,
                ""
              )
              .replace(/\s{2,}/g, " ")
              .trim();
            if (!/\b\d{1,2}:\d{2}\b/.test(sanitized)) {
              const slotClosing = extra?.leadEmail
                ? `Ya tengo tu correo (${extra.leadEmail}). Tengo libres ${slot1} o ${slot2}, ¿cuál de los dos te va mejor para enviarte ahora mismo la invitación con Google Meet?`
                : `Tengo disponibles ${slot1} o ${slot2}. ¿Cuál de los dos te encaja mejor y a qué correo te envío la invitación con Google Meet?`;
              sanitized = sanitized ? `${sanitized} ${slotClosing}`.trim() : slotClosing;
            }
          }
        }

        if (!isWhatsApp && !extra?.pilotAgentId) {
          sanitized = sanitizeLinkedInHumanTone(sanitized, {
            canOfferCalendar,
            declined: declinedThisTurn || declinedPreviously,
            reversePitch: reversePitchThisTurn,
          });
        }

        return sanitized;
      }
    } catch (err: any) {
      console.warn("⚠️ Falló llamada a LLM para respuesta sugerida, usando fallback contextual:", err.message);
    }

    if (isWhatsApp && isSilvania) {
      if (extra?.chosenSlot && !extra?.leadEmail) {
        return `¡Genial! Para no equivocarme al enviar la invitación del ${extra.chosenSlot.label}, ¿me escribes tu correo electrónico en un mensaje de texto?`;
      }
      if (!canOfferCalendar) {
        if (/\b(qu[eé]\s+es|para\s+qu[eé]\s+sirve|c[oó]mo\s+funciona|qu[eé]\s+hac[eé]is|ejemplos|ayud\w*)\b/i.test(messageText)) {
          return `Silvania es tu oficina digital: empiezas con CoreAgent para organizar agenda en Google Calendar, tablas de clientes en Sheets, citas y WhatsApp sin salir del chat. Si me dices a qué se dedica tu negocio o qué te quita más horas (agenda, presupuestos, citas o mensajes), te pongo un ejemplo exacto para ti: ¿qué te pesa más hoy?`;
        }
        if (priorHistory.length === 0 && !extra?.hasHumanName) {
          return `¡Hola! Soy Silvania. Creamos asistentes que organizan agenda, clientes en Sheets, citas y WhatsApp para autónomos y pymes. Cuéntame, ¿tienes un negocio propio o qué tarea te gustaría quitarte de encima primero?`;
        }
        return `Operamos directo sobre tu Google Workspace (Calendar, Sheets, Drive acotado y Gmail con confirmación), además de Marketing Studio en acceso anticipado. ¿Quieres ver cómo se aplicaría a tu sector, o prefieres que te pase ya el acceso anticipado a CoreAgent para probarlo?`;
      }
      if (explicitCallRequest) {
        return `¡Claro! Podemos hacer un diagnóstico breve de 20–30 minutos para verlo aplicado a tu negocio. Tengo hueco ${slot1} o ${slot2}, ¿cuál te encaja mejor o qué otro día y hora prefieres?`;
      }
      return `Genial, cuando quieras dar el siguiente paso puedes probar CoreAgent ya mismo uniéndote al acceso anticipado en https://t.me/Silvania_Core_Agent_Bot, o si prefieres verlo en 20 min para tu negocio dime si te va bien ${slot1} o ${slot2}. ¿Qué prefieres?`;
    }

    const firstName = leadName.split(" ")[0] || leadName;
    if (declinedThisTurn || declinedPreviously || reversePitchThisTurn) {
      return sanitizeLinkedInHumanTone("", {
        canOfferCalendar: false,
        declined: declinedThisTurn || declinedPreviously,
        reversePitch: reversePitchThisTurn,
      }) || `¡Gracias por responder, ${firstName}! Aquí me tienes si más adelante os encaja. ¡Un saludo!`;
    }
    if (canOfferCalendar) {
      if (extra?.leadEmail) {
        return `¡Genial, ${firstName}! Ya tengo tu correo (${extra.leadEmail}). Tengo libre ${slot1} o ${slot2}, ¿cuál te viene mejor para enviarte la invitación con Google Meet?`;
      }
      return `¡Genial ${firstName}! Si te encaja podemos comentarlo en una demo breve. Tengo libre ${slot1} o ${slot2}, ¿cuál te viene mejor y a qué correo te envío la invitación?`;
    }
    return `¡Gracias por responder, ${firstName}! Si en algún momento quieres que te enseñe cómo lo aplicamos en casos reales, me dices. ¡Un saludo!`;
  },

  /**
   * Crea un registro de mensaje entrante pendiente de aprobación HITL (o ejecución Autónoma) en Telegram
   */
  async createPendingLeadReply(opts: {
    leadName: string;
    leadRole: string;
    leadProfileUrl?: string;
    messageText: string;
    personaKey?: string;
    chatId: number;
    customSuggestedReply?: string;
    unipileChatId?: string;
    accountId?: string;
    pilotAgentId?: string;
    inboundWasAudio?: boolean;
    channel?: string;
    calendarClientOverride?: FindFreeSlotsOptions["calendarClientOverride"];
    eventsOverride?: any[];
  }): Promise<PendingLeadReply> {
    const id = `lr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const slots = await this.getSuggestedCalendarSlots(opts.chatId);
    const threadHistory = opts.unipileChatId
      ? await unipileService.getChatMessages(opts.unipileChatId, 25)
      : [];
    const priorHistory = cleanPriorHistory(threadHistory, opts.messageText);
    const setterProfile = await agentProfilesService.ensureSetterStructure(opts.chatId, false);
    const isSilvania = isSilvaniaSetterIdentity(setterProfile);

    const cleanChatId = opts.unipileChatId && !opts.unipileChatId.startsWith("sim_") ? opts.unipileChatId : "";
    const outreachCtx = cleanChatId
      ? dbService.getLatestWhatsAppOutreachByChatId(opts.chatId, cleanChatId)
      : null;
    if (outreachCtx?.messageText && !priorHistory.some((m) => m.sender === "me")) {
      priorHistory.unshift({ sender: "me", text: outreachCtx.messageText });
    }
    const effectiveRole = outreachCtx?.company
      ? `${opts.leadRole} · ${outreachCtx.company}`
      : opts.leadRole;
    if (opts.inboundWasAudio && cleanChatId) {
      recordInboundAudioTranscript(cleanChatId, opts.messageText);
    }

    const nameInfo = extractExplicitLeadName(outreachCtx?.leadName || opts.leadName, opts.messageText, priorHistory);
    const effectiveName = nameInfo.displayName || outreachCtx?.leadName || opts.leadName;
    const leadEmail = extractEmailFromMessages(opts.messageText, priorHistory, {
      currentIsAudio: opts.inboundWasAudio,
      chatKey: cleanChatId || undefined,
    });
    const spokenEmailNeedsText = Boolean(
      opts.inboundWasAudio &&
      !leadEmail &&
      (
        looksLikeEmailOrSpokenAddress(opts.messageText) ||
        /\b(invitaci[oó]n|correo|e-?mail|m[aá]ndamelo\s+al\s+correo|env[ií]ame\s+la\s+invitaci[oó]n)\b/i.test(opts.messageText)
      )
    );
    const declinedInbound = isPoliteDeclineMessage(opts.messageText);
    const reversePitchInbound = isReversePitchMessage(opts.messageText);
    const chosenSlot = (declinedInbound || reversePitchInbound)
      ? null
      : detectChosenSlotFromThread(opts.messageText, priorHistory, slots);

    const convKey = buildSetterConversationKey(
      opts.channel,
      cleanChatId || opts.unipileChatId,
      opts.leadProfileUrl || effectiveName
    );
    const alreadyBooked = await findExistingAppointmentForLead(opts.chatId, {
      cleanChatId,
      convKey,
      channel: opts.channel,
      leadName: effectiveName,
      leadEmail: leadEmail || undefined,
      calendarClientOverride: opts.calendarClientOverride,
      eventsOverride: opts.eventsOverride,
    });

    const askedEmailBefore = didAssistantAskForEmail(priorHistory);
    const mentionedSlotsBefore = didAssistantMentionSlots(priorHistory);
    const confirmedThisTurn = didLeadConfirmOrAskLink(opts.messageText);
    const askedForDirectLink = /\b(enlace|link|donde esta|mandamelo|pasamelo)\b/i.test(normalizeAccents(opts.messageText));
    const isWaChannel = String(opts.channel || "").toUpperCase() === "WHATSAPP";
    const assistantEchoedEmail = leadEmail ? didAssistantEchoEmailForConfirmation(priorHistory, leadEmail) : false;
    const typedEmailInCurrentMsg = !opts.inboundWasAudio && /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(opts.messageText);
    const hasInviteOrBookingContext = Boolean(
      chosenSlot ||
      askedEmailBefore ||
      /\b(invitaci[oó]n|cita|reuni[oó]n|agenda|env[ií]a|manda|meet)\b/i.test(opts.messageText)
    );
    const emailPendingConfirmation = Boolean(
      isWaChannel &&
      leadEmail &&
      !spokenEmailNeedsText &&
      !assistantEchoedEmail &&
      hasInviteOrBookingContext &&
      (typedEmailInCurrentMsg || !confirmedThisTurn)
    );
    const emailConfirmedForWaInvite = Boolean(
      leadEmail &&
      assistantEchoedEmail &&
      (confirmedThisTurn || !typedEmailInCurrentMsg)
    );

    const readyToBook = Boolean(
      !alreadyBooked &&
      !spokenEmailNeedsText &&
      chosenSlot &&
      (isWaChannel
        ? emailConfirmedForWaInvite
        : (
            Boolean(leadEmail) ||
            (askedEmailBefore && confirmedThisTurn) ||
            (mentionedSlotsBefore && (confirmedThisTurn || askedForDirectLink))
          ))
    );

    const suggested = opts.customSuggestedReply || await this.generateSuggestedReply(
      effectiveName,
      effectiveRole,
      opts.messageText,
      opts.personaKey,
      slots,
      priorHistory,
      setterProfile,
      opts.channel || "LINKEDIN",
      {
        alreadyBooked,
        chosenSlot,
        leadEmail: leadEmail || undefined,
        hasHumanName: nameInfo.hasHumanName,
        pilotAgentId: opts.pilotAgentId,
        inboundWasAudio: opts.inboundWasAudio,
        spokenEmailNeedsText,
        emailPendingConfirmation,
      }
    );

    const leadObservations = buildLeadObservationsSummary({
      messages: [...priorHistory, { sender: "lead", text: opts.messageText }],
    });

    const pending: PendingLeadReply = {
      id,
      leadName: effectiveName,
      leadRole: opts.leadRole,
      leadProfileUrl: opts.leadProfileUrl,
      messageText: opts.messageText,
      personaKey: opts.personaKey,
      suggestedReply: suggested,
      status: "pending",
      createdAt: Date.now(),
      chatId: opts.chatId,
      unipileChatId: opts.unipileChatId,
      accountId: opts.accountId,
      pilotAgentId: opts.pilotAgentId,
      inboundWasAudio: opts.inboundWasAudio,
      channel: opts.channel,
      proposedSlotStart: slots.primaryStart,
      proposedSlotLabel: slots.primaryLabel,
      secondarySlotStart: slots.secondaryStart,
      secondarySlotLabel: slots.secondaryLabel,
      selectedSlotStart: chosenSlot?.start,
      selectedSlotLabel: chosenSlot?.label,
      leadEmail: leadEmail || undefined,
      observaciones: leadObservations || undefined,
      readyToBook,
      isSilvaniaIdentity: isSilvania,
      bookedRecord: alreadyBooked,
    };

    pendingReplies.set(id, pending);
    return pending;
  },

  /**
   * Envía la alerta interactiva HITL a Telegram con botones de aprobación, envío por Unipile y agenda en Calendar
   */
  async sendApprovalAlert(bot: any, chatId: number, reply: PendingLeadReply, autoFailureReason?: string): Promise<void> {
    const hasUnipile = Boolean(reply.unipileChatId);
    const channelBadge = hasUnipile
      ? (unipileService.isConfigured() ? `Unipile · ${reply.channel || "LINKEDIN"}` : `Simulador Unipile · ${reply.channel || "LINKEDIN"}`)
      : "LinkedIn Manual";

    const isWa = (reply.channel || "").toUpperCase() === "WHATSAPP";
    const keyboard = new InlineKeyboard()
      .text(hasUnipile ? (isWa && reply.inboundWasAudio ? "✅ Aprobar (Texto + Voz)" : "✅ Aprobar y Enviar") : "✅ Aprobar Respuesta", `setter_app_${reply.id}`);
    if (!reply.bookedRecord?.ok) {
      keyboard.text("📅 Enviar + Agendar Cita", `setter_appmeet_${reply.id}`);
    }
    if (hasUnipile && isWa && reply.inboundWasAudio) {
      keyboard.row().text("📝 Enviar Solo Texto", `setter_app_txt_${reply.id}`);
    }
    if (
      hasUnipile &&
      isWa &&
      reply.unipileChatId &&
      !reply.unipileChatId.startsWith("sim_") &&
      !dbService.isAuthorizedWhatsAppOwner(chatId, reply.unipileChatId, undefined, [], {
        includeEnvPhones: agentProfilesService.isAdminUser(chatId),
      })
    ) {
      keyboard.row().text("⚡ Activar CoreAgent en este chat", `wa_promote_${reply.unipileChatId}`);
    }
    keyboard
      .row()
      .text("✏️ Modificar", `setter_edit_${reply.id}`)
      .text("❌ Descartar", `setter_disc_${reply.id}`);

    const autoWarning = autoFailureReason
      ? `⚠️ *Modo Autónomo activo, pero falló el envío/agenda automática:* \`${autoFailureReason}\`\n_(Te la dejo en espera HITL para reintentar.)_\n\n`
      : "";

    let slotPreview = "";
    if (reply.bookedRecord?.ok) {
      const ownerEmail = await dbService.getUserEmail(chatId).catch(() => null);
      const ownerEventLink = appendCalendarAuthUser(reply.bookedRecord.eventLink, ownerEmail);
      const mobileDayLink = buildCalendarDayUrl(reply.bookedRecord.fechaCita, ownerEmail);
      slotPreview =
        `📅 *Cita YA existente en Calendar:* ${reply.bookedRecord.slotLabel}${reply.bookedRecord.leadEmail ? ` (${reply.bookedRecord.leadEmail})` : ""}\n` +
        `🔗 [${reply.bookedRecord.eventTitle}](${ownerEventLink}) · 📱 [Agenda móvil](${mobileDayLink})` +
        (reply.bookedRecord.meetLink ? `\n📹 [Google Meet](${reply.bookedRecord.meetLink})` : "") +
        `\n🛡️ _Lead ya agendado: respuesta retenida en HITL para que apruebes o descartes sin re-agendar._`;
    } else if (reply.readyToBook && reply.selectedSlotLabel) {
      slotPreview = `📅 *Cita lista para confirmar al aprobar:* ${reply.selectedSlotLabel}${reply.leadEmail ? ` (${reply.leadEmail})` : ""}`;
    } else if (reply.proposedSlotLabel) {
      slotPreview = `📅 *Hueco Calendar listo:* ${reply.selectedSlotLabel || reply.proposedSlotLabel}`;
    }

    const msgLinePrefix = reply.inboundWasAudio ? `🎙️ *Nota de voz (transcrita):*` : `💬`;
    const message =
      `${autoWarning}` +
      `🔔 *Nuevo mensaje de ${reply.leadName}* (${reply.leadRole})\n` +
      `📡 *Canal:* ${channelBadge}\n` +
      `${msgLinePrefix} "${reply.messageText}"\n\n` +
      `🤖 *Respuesta sugerida por Setter IA:*\n` +
      `"${reply.suggestedReply}"\n\n` +
      slotPreview;

    await sendTelegramMarkdownSafe(bot.api, chatId, message, { reply_markup: keyboard });
  },

  /**
   * Procesa los callbacks de Telegram para aprobación HITL, envío Unipile y agendado en Google Calendar
   */
  async handleCallback(bot: any, ctx: any): Promise<boolean> {
    const data = ctx.callbackQuery?.data || "";
    if (!data.startsWith("setter_")) return false;

    await ctx.answerCallbackQuery().catch(() => {});

    const cbUserId = ctx.from?.id || 0;
    if (cbUserId && !agentProfilesService.isAdminUser(cbUserId)) {
      const caps = await resolveUserCapabilities(cbUserId);
      if (!caps.modules.setter && !hasExternalChannelsAccess(caps)) {
        await ctx.reply("🔒 Silvania Setter IA está disponible desde el Plan Pro Negocio. Consulta /plan.");
        return true;
      }
    }

    // Aprobar y Enviar (Texto + Voz WhatsApp, Solo Texto WhatsApp, o Enviar + Agendar Cita en 1 clic)
    if (data.startsWith("setter_app_") || data.startsWith("setter_appmeet_")) {
      const alsoSchedule = data.startsWith("setter_appmeet_");
      const forceTextOnly = data.startsWith("setter_app_txt_");
      const id = data
        .replace("setter_appmeet_", "")
        .replace("setter_app_txt_", "")
        .replace("setter_app_", "");
      const item = pendingReplies.get(id);

      if (!item) {
        await ctx.reply("⚠️ Este mensaje ya ha expirado o no se encuentra en memoria.");
        return true;
      }

      if (cbUserId && item.chatId && cbUserId !== item.chatId && !agentProfilesService.isAdminUser(cbUserId)) {
        await ctx.reply("⛔ No tienes permiso para aprobar mensajes de otra cuenta.");
        return true;
      }

      const uId = ctx.from?.id || item.chatId || 0;
      let bookingInfo: SetterBookingRecord | undefined = item.bookedRecord;
      let textToSend = item.suggestedReply;
      let calendarLine = `*(Si el prospecto acepta, pulsa abajo para agendar en Google Calendar)*`;

      if ((alsoSchedule || item.readyToBook) && !bookingInfo?.ok) {
        bookingInfo = await this.executeSetterBooking(bot, uId, item);
        if (bookingInfo.ok) {
          const first = item.leadName.split(" ")[0] || item.leadName;
          textToSend = buildBookedConfirmationReply(first === "Contacto" ? "qué tal" : first, bookingInfo);
          item.suggestedReply = textToSend;
        }
      }

      if (bookingInfo?.ok) {
        const meetLine = bookingInfo.meetLink ? `\n📹 *Google Meet:* [Google Meet](${bookingInfo.meetLink})` : "";
        const sheetLine = bookingInfo.sheetRecorded && bookingInfo.sheetLink
          ? `\n📊 *Sheet Leads:* [Leads y Citas Agendadas](${bookingInfo.sheetLink})`
          : `\n⚠️ _Cita OK en Calendar; revisa Sheet (${bookingInfo.sheetError || "no aplicable"})_`;
        calendarLine =
          `🎉 *¡CITA PROGRAMADA EN GOOGLE CALENDAR!* 🎥\n` +
          `🔗 [${bookingInfo.eventTitle}](${bookingInfo.eventLink})` +
          `${meetLine}${sheetLine}`;
      } else if (bookingInfo && !bookingInfo.ok) {
        calendarLine = `⚠️ *No se pudo crear la cita en Calendar:* ${bookingInfo.error || "Error"}`;
      }

      item.status = "approved";

      let crmSyncNote = "";
      let sendStatusLine = `💬 *Texto Listo:* (Copia y pega en LinkedIn):\n\`\`\`text\n${textToSend}\n\`\`\``;
      if (item.unipileChatId) {
        const isWa = (item.channel || "").toUpperCase() === "WHATSAPP";
        if (isWa) {
          const waRes = await whatsappVoiceService.sendReplyWithOptionalVoice({
            chatId: item.unipileChatId,
            text: textToSend,
            channel: item.channel,
            accountId: item.accountId,
            inboundWasAudio: item.inboundWasAudio,
            skipVoice: forceTextOnly,
            voiceName: "Lucia",
          });
          if (waRes.textSent && !waRes.simulatedText) {
            const voiceSuffix = waRes.voiceSent
              ? `\n🔊 _Nota de voz enviada (${waRes.simulatedVoice ? "simulada" : "Lucía"})._`
              : waRes.voiceAttempted
                ? `\n📝 _Solo texto enviado (sin audio: ${waRes.voiceError || "TTS no disponible"})._`
                : "";
            sendStatusLine = `🚀 *Enviado automáticamente vía Unipile (WHATSAPP)*\n_"${textToSend}"_${voiceSuffix}`;
            const crmStatus = bookingInfo?.ok ? "demo_agendada" : resolveSetterCrmStatus(item, textToSend);
            const crmSync = await syncSetterLeadToCrm(uId, item, {
              estado: crmStatus,
              proximoPaso: bookingInfo?.ok ? `Demo confirmada (${bookingInfo.fechaCita} ${bookingInfo.horaCita})` : "Seguimiento tras respuesta WhatsApp",
            });
            crmSyncNote = crmSync.line;
          } else if (waRes.textSent && waRes.simulatedText) {
            sendStatusLine = `🧪 *Simulador Unipile OK* (${waRes.voiceSent ? "Texto + Nota de voz simulada" : "Texto simulado"}):\n\`\`\`text\n${textToSend}\n\`\`\``;
          } else {
            sendStatusLine = `⚠️ *No se pudo enviar por Unipile (${waRes.textError}):*\n\`\`\`text\n${textToSend}\n\`\`\``;
          }
        } else {
          const sendRes = await unipileService.sendMessage(item.unipileChatId, textToSend, item.accountId);
          if (sendRes.ok && !sendRes.simulated) {
            sendStatusLine = `🚀 *Enviado automáticamente vía Unipile (${item.channel || "LINKEDIN"})*\n_"${textToSend}"_`;
            const crmStatus = bookingInfo?.ok ? "demo_agendada" : resolveSetterCrmStatus(item, textToSend);
            const crmSync = await syncSetterLeadToCrm(uId, item, {
              estado: crmStatus,
              proximoPaso: bookingInfo?.ok ? `Demo confirmada (${bookingInfo.fechaCita} ${bookingInfo.horaCita})` : "Seguimiento tras respuesta LinkedIn",
            });
            crmSyncNote = crmSync.line;
          } else if (sendRes.ok && sendRes.simulated) {
            sendStatusLine = `🧪 *Simulador Unipile OK* (conecta \`UNIPILE_DSN\` + \`UNIPILE_API_KEY\` en Railway para envío real):\n\`\`\`text\n${textToSend}\n\`\`\``;
          } else {
            sendStatusLine = `⚠️ *No se pudo enviar por Unipile (${sendRes.error}):*\n\`\`\`text\n${textToSend}\n\`\`\``;
          }
        }
      }

      const meetKeyboard = (alsoSchedule || bookingInfo?.ok)
        ? undefined
        : new InlineKeyboard().text("📅 Agendar Google Meet", `setter_meet_${id}`);

      const approvedMsg =
        `✅ *Respuesta APROBADA*\n` +
        `───────────────────────────\n\n` +
        `👤 *Destinatario:* ${item.leadName} (${item.leadRole})\n` +
        (item.leadProfileUrl ? `🔗 *Perfil:* [Ver Perfil](${item.leadProfileUrl})\n\n` : `\n`) +
        `${sendStatusLine}\n\n` +
        `${calendarLine}${crmSyncNote}`;

      try {
        await ctx.editMessageText(convertMarkdownToTelegramHtml(approvedMsg), {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(meetKeyboard ? { reply_markup: meetKeyboard } : {}),
        });
      } catch {
        await ctx.reply(stripTelegramMarkdownSafely(approvedMsg), {
          link_preview_options: { is_disabled: true },
          ...(meetKeyboard ? { reply_markup: meetKeyboard } : {}),
        });
      }
      return true;
    }

    // Modificar
    if (data.startsWith("setter_edit_")) {
      const id = data.replace("setter_edit_", "");
      const item = pendingReplies.get(id);
      if (!item) {
        await ctx.reply("⚠️ Registro no encontrado.");
        return true;
      }

      await ctx.reply(
        `✏️ *Modificar Respuesta para ${item.leadName}:*\n\n` +
        `Para personalizar el mensaje, escribe:\n` +
        `\`/setter responder ${item.leadName} | [tu nuevo texto]\`\n\n` +
        `O simplemente dicta una nota de voz con lo que deseas responderle.`,
        { parse_mode: "Markdown" }
      );
      return true;
    }

    // Descartar
    if (data.startsWith("setter_disc_")) {
      const id = data.replace("setter_disc_", "");
      const item = pendingReplies.get(id);
      if (item) item.status = "discarded";

      try {
        await ctx.editMessageText(`❌ Conversación con *${item?.leadName || "prospecto"}* descartada.`, {
          parse_mode: "Markdown"
        });
      } catch {
        await ctx.reply(`❌ Conversación descartada.`);
      }
      return true;
    }

    // Agendar Google Meet
    if (data.startsWith("setter_meet_")) {
      const id = data.replace("setter_meet_", "");
      const item = pendingReplies.get(id);
      const uId = ctx.from?.id || item?.chatId || 0;

      if (!item) {
        const tomorrow = new Date(Date.now() + 86400000);
        const dateStr = tomorrow.toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" });
        const slotTimes = computeMadridSlotIsoRange(`${dateStr}T11:00:00`, 30);
        const calRes = await calendarCreateStructured(
          uId,
          "Reunión Silvania AI - Prospecto Setter",
          slotTimes.startIso,
          slotTimes.endIso,
          "Reunión agendada desde Setter IA."
        );
        if (!calRes.ok) {
          await ctx.reply(`❌ No se pudo crear el evento en Calendar: ${calRes.error || "Error"}`);
          return true;
        }
        await ctx.reply(
          `🎉 **REUNIÓN CREADA EN GOOGLE CALENDAR**\n🔗 [${calRes.eventTitle}](${calRes.eventLink})` +
          (calRes.meetLink ? `\n📹 [Google Meet](${calRes.meetLink})` : ""),
          { parse_mode: "Markdown", link_preview_options: { is_disabled: true } }
        ).catch(async () => {
          await ctx.reply(`REUNIÓN CREADA: ${calRes.eventTitle} (${calRes.eventLink})`).catch(() => {});
        });
        return true;
      }

      const bookRes = await this.executeSetterBooking(bot, uId, item, {
        slotStart: item.selectedSlotStart || item.proposedSlotStart,
        slotLabel: item.selectedSlotLabel || item.proposedSlotLabel,
        sendLeadMeetButton: true,
      });
      if (!bookRes.ok) {
        if (bookRes.alternatives && bookRes.alternatives.length > 0) {
          pendingAlternativeSlots.set(item.id, bookRes.alternatives);
          const altKb = new InlineKeyboard();
          bookRes.alternatives.slice(0, 2).forEach((alt, idx) => {
            altKb.text(`📅 Agendar ${alt.label}`, `setter_altslot_${item.id}_${idx}`);
            if (idx === 0 && bookRes.alternatives!.length > 1) altKb.row();
          });
          await ctx.reply(
            `⚠️ ${bookRes.error || "Horario ocupado."}\n\nElige un hueco libre real para agendarlo en 1 clic:`,
            { reply_markup: altKb }
          );
          return true;
        }
        await ctx.reply(`❌ No se pudo crear el evento en Calendar: ${bookRes.error || "Error"}`);
      }
      return true;
    }

    // Seleccionar hueco alternativo libre cuando el slot inicial de la tarjeta estaba ocupado
    if (data.startsWith("setter_altslot_")) {
      const payload = data.replace("setter_altslot_", "");
      const lastUnderscore = payload.lastIndexOf("_");
      const id = lastUnderscore > 0 ? payload.slice(0, lastUnderscore) : "";
      const idx = lastUnderscore > 0 ? Number(payload.slice(lastUnderscore + 1)) : -1;
      const item = pendingReplies.get(id);
      const alts = pendingAlternativeSlots.get(id);
      const chosen = alts && idx >= 0 ? alts[idx] : undefined;
      if (!item || !chosen) {
        await ctx.reply("⚠️ Las opciones alternativas han expirado. Abre /calendario o vuelve a intentarlo.");
        return true;
      }
      const uId = ctx.from?.id || item.chatId || 0;
      item.selectedSlotStart = chosen.startIso;
      item.selectedSlotLabel = chosen.label;
      pendingAlternativeSlots.delete(id);
      const bookRes = await this.executeSetterBooking(bot, uId, item, {
        slotStart: chosen.startIso,
        slotLabel: chosen.label,
        sendLeadMeetButton: true,
      });
      if (!bookRes.ok) {
        await ctx.reply(`❌ No se pudo crear el evento en Calendar: ${bookRes.error || "Error"}`);
      }
      return true;
    }

    // Enviar confirmación + Google Meet real por LinkedIn/WhatsApp tras reservar manualmente desde Telegram
    if (data.startsWith("setter_sendmeet_")) {
      const id = data.replace("setter_sendmeet_", "");
      const item = pendingReplies.get(id);
      if (!item || !item.bookedRecord?.ok || !item.unipileChatId) {
        await ctx.reply("⚠️ No encontré los datos de esa reserva para enviárselos al lead.");
        return true;
      }
      if (item.bookedRecord.alreadySentToLead) {
        await ctx.reply(`ℹ️ Ya se envió la confirmación con Google Meet a ${item.leadName}.`);
        return true;
      }
      const first = item.leadName.split(" ")[0] || item.leadName;
      const confirmMsg = buildBookedConfirmationReply(first === "Contacto" ? "qué tal" : first, item.bookedRecord);
      const isWa = (item.channel || "").toUpperCase() === "WHATSAPP";
      const sendRes = isWa
        ? await whatsappVoiceService.sendReplyWithOptionalVoice({
            chatId: item.unipileChatId,
            text: confirmMsg,
            channel: item.channel,
            accountId: item.accountId,
            inboundWasAudio: false,
            skipVoice: true,
          }).then((r) => ({ ok: r.textSent, error: r.textError }))
        : await unipileService.sendMessage(item.unipileChatId, confirmMsg, item.accountId);

      if (sendRes.ok) {
        item.bookedRecord.alreadySentToLead = true;
        const cleanCid = item.unipileChatId && !item.unipileChatId.startsWith("sim_") ? item.unipileChatId : "";
        const cKey = buildSetterConversationKey(item.channel, cleanCid || item.unipileChatId, item.leadProfileUrl || item.leadName);
        dbService.upsertSetterBooking({
          conversationKey: cKey,
          userId: ctx.from?.id || item.chatId || 0,
          unipileChatId: cleanCid || undefined,
          channel: String(item.channel || "LINKEDIN").toUpperCase(),
          leadName: item.leadName,
          leadEmail: item.bookedRecord.leadEmail,
          eventId: item.bookedRecord.eventId,
          eventTitle: item.bookedRecord.eventTitle,
          eventLink: item.bookedRecord.eventLink,
          meetLink: item.bookedRecord.meetLink,
          fechaCita: item.bookedRecord.fechaCita,
          horaCita: item.bookedRecord.horaCita,
          slotLabel: item.bookedRecord.slotLabel,
          sheetRecorded: item.bookedRecord.sheetRecorded,
          sheetLink: item.bookedRecord.sheetLink,
          alreadySentToLead: true,
        });
        await ctx.reply(
          `✅ Mensaje de confirmación y enlace de Google Meet enviado a *${item.leadName}* (${item.channel || "LINKEDIN"}):\n_"${confirmMsg}"_`,
          { parse_mode: "Markdown" }
        );
      } else {
        await ctx.reply(`❌ Error enviando confirmación al lead: ${sendRes.error || "Error Unipile"}`);
      }
      return true;
    }

    // Enviar invitación de LinkedIn vía Unipile (HITL)
    if (data.startsWith("setter_inv_send_")) {
      const id = data.replace("setter_inv_send_", "");
      const item = pendingInvites.get(id);
      if (!item) {
        await ctx.reply("⚠️ Esta invitación ya ha expirado.");
        return true;
      }
      if (cbUserId && item.chatId && cbUserId !== item.chatId && !agentProfilesService.isAdminUser(cbUserId)) {
        await ctx.reply("⛔ No tienes permiso para enviar invitaciones de otra cuenta.");
        return true;
      }

      const limit = this.checkDailyLimit(item.chatId);
      if (!limit.allowed) {
        await ctx.reply("🛡️ Límite diario de seguridad alcanzado (10/10). Escribe `/setter more` para autorizar otro lote.", { parse_mode: "Markdown" });
        return true;
      }

      const res = await unipileService.sendLinkedInInvite(item.providerId, item.note, item.chatId);
      if (res.ok) {
        item.status = "sent";
        this.incrementDailyCount(item.chatId, 1);
        const badge = res.simulated ? "🧪 Simulado" : "📤 Enviada en vivo por Unipile";
        try {
          await ctx.editMessageText(
            `✅ *Invitación a conectar enviada* (${badge})\n\n` +
            `👤 *Prospecto:* ${item.name}\n` +
            `💼 ${item.headline}\n` +
            `💬 _"${item.note}"_`,
            { parse_mode: "Markdown" }
          );
        } catch {
          await ctx.reply(`✅ Invitación enviada a *${item.name}*.`, { parse_mode: "Markdown" });
        }
      } else {
        await ctx.reply(`❌ No se pudo enviar la invitación a *${item.name}*: ${res.error || "Error desconocido"}`, { parse_mode: "Markdown" });
      }
      return true;
    }

    // Descartar invitación de LinkedIn
    if (data.startsWith("setter_inv_disc_")) {
      const id = data.replace("setter_inv_disc_", "");
      const item = pendingInvites.get(id);
      if (item) item.status = "discarded";
      try {
        await ctx.editMessageText(`❌ Prospecto *${item?.name || "LinkedIn"}* descartado.`, { parse_mode: "Markdown" });
      } catch {}
      return true;
    }

    // Cambiar modo híbrido (Autónomo Total vs Asistido HITL)
    if (data === "setter_mode_auto" || data === "setter_mode_hitl") {
      const uId = ctx.from?.id || 1572946817;
      const newMode: SetterMode = data === "setter_mode_auto" ? "auto" : "hitl";
      this.setSetterMode(uId, newMode);
      const kb = new InlineKeyboard()
        .text(newMode === "auto" ? "🤖 Autónomo Total (Activo ✅)" : "🤖 Autónomo Total", "setter_mode_auto")
        .text(newMode === "hitl" ? "🛡️ Asistido HITL (Activo ✅)" : "🛡️ Asistido HITL", "setter_mode_hitl");
      const label = newMode === "auto"
        ? "🤖 *MODO AUTÓNOMO TOTAL ACTIVADO*\nEl Setter IA responderá automáticamente los mensajes entrantes por Unipile y enviará invitaciones directas (respetando el tope seguro de 10/día) enviándote solo el resumen a Telegram."
        : "🛡️ *MODO ASISTIDO HITL ACTIVADO*\nEl Setter IA preparará cada respuesta e invitación y esperará tu clic en Telegram antes de enviarla.";
      try {
        await ctx.editMessageText(label, { parse_mode: "Markdown", reply_markup: kb });
      } catch {
        await ctx.reply(label, { parse_mode: "Markdown", reply_markup: kb });
      }
      return true;
    }

    // Onboarding guiado del Setter IA o carga de preset admin Silvania
    if (data === "setter_onb_start") {
      const uId = ctx.from?.id || 0;
      const qMsg = agentProfilesService.startGuidedOnboarding(uId, "setter");
      await ctx.reply(qMsg, { parse_mode: "Markdown" });
      return true;
    }

    if (data === "setter_onb_preset_silvania") {
      const uId = ctx.from?.id || 0;
      if (!agentProfilesService.isAdminUser(uId)) {
        await ctx.reply("⛔ Preset disponible solo para administradores de Silvania.");
        return true;
      }
      await agentProfilesService.loadSilvaniaSetterPreset(uId);
      await ctx.reply(
        `✅ *Preset Silvania AI cargado en \`silvania/setter/\`*\n\n` +
        `Ya puedes usar \`/setter inmobiliaria Madrid\`, \`/setter buscar ...\` o responder con tu perfil de Silvania intacto.`,
        { parse_mode: "Markdown" }
      );
      return true;
    }

    if (data.startsWith("setter_resume_")) {
      const id = data.replace("setter_resume_", "");
      const item = pendingReplies.get(id);
      if (item && cbUserId && item.chatId && cbUserId !== item.chatId && !agentProfilesService.isAdminUser(cbUserId)) {
        await ctx.reply("⛔ No tienes permiso sobre esta conversación.");
        return true;
      }
      if (item) {
        const convKey = buildSetterConversationKey(item.channel, item.unipileChatId, item.leadProfileUrl || item.leadName);
        dbService.clearSetterHandoff(convKey);
        await ctx.reply(`▶️ Handoff finalizado: el Setter IA vuelve a quedar disponible para *${item.leadName}*.`, {
          parse_mode: "Markdown",
        });
      } else {
        await ctx.reply("ℹ️ Handoff no encontrado en memoria reciente.");
      }
      return true;
    }

    return false;
  },

  /**
   * Procesa un mensaje entrante de Unipile según el modo activo del usuario (HITL o Autónomo Total).
   */
  async processIncomingLeadMessage(bot: any, chatId: number, reply: PendingLeadReply): Promise<void> {
    const convKey = buildSetterConversationKey(reply.channel, reply.unipileChatId, reply.leadProfileUrl || reply.leadName);
    const handoffAdminId = getSetterHandoffAdminId(chatId);
    const resumeKb = new InlineKeyboard().text("▶️ Reanudar Setter IA", `setter_resume_${reply.id}`);

    const sendHandoffAlert = async (msgText: string) => {
      const isTenantAccount = !agentProfilesService.isAdminUser(chatId);
      const targets = isTenantAccount
        ? [chatId].filter((id) => id && id > 0)
        : Array.from(new Set([handoffAdminId, chatId].filter((id) => id && id > 0)));
      for (const target of targets) {
        if (bot?.api?.sendMessage) {
          await sendTelegramMarkdownSafe(bot.api, target, msgText, { reply_markup: resumeKb });
          continue;
        }
        if (target === handoffAdminId) {
          await notifyAdminTelegram(msgText);
        }
      }
    };

    // 0A. Si esta conversación ya está en `handoff_pending`, frenar totalmente el hilo automático (0 respuestas extras)
    const existingHandoff = dbService.getSetterHandoffState(convKey);
    if (existingHandoff && existingHandoff.status === "handoff_pending") {
      clearPendingLinkedInReplyTimer(convKey);
      const crmSync = await syncSetterLeadToCrm(chatId, reply, {
        estado: "follow_up",
        proximoPaso: "Responder personalmente (hilo en handoff_pending)",
        notas: `Nuevo mensaje tras handoff: ${reply.messageText.slice(0, 180)}`,
        observaciones: "",
      });
      await sendHandoffAlert(
        `🤫 *Handoff pendiente (Setter frenado — 0 envíos)*\n\n` +
        `👤 *Lead:* ${reply.leadName} (${reply.channel || "WHATSAPP"})\n` +
        `💬 *Nuevo mensaje:* "${reply.messageText}"\n` +
        `🛡️ No se ha enviado ninguna respuesta automática adicional.${crmSync.line}`
      );
      return;
    }

    // 0A-bis. Si el lead ya declinó educadamente antes (`declined_closed`) y solo envía cortesía o auto-pitch suyo, no reabrir el Setter
    if (existingHandoff && existingHandoff.status === "declined_closed") {
      if (hasExplicitSilvaniaInterest(reply.messageText)) {
        dbService.clearSetterHandoff(convKey);
      } else {
        clearPendingLinkedInReplyTimer(convKey);
        const crmSync = await syncSetterLeadToCrm(chatId, reply, {
          estado: "no_interesado",
          proximoPaso: "Cerrado cordial (lead ya declinó)",
          notas: `Mensaje tras cierre: ${reply.messageText.slice(0, 180)}`,
          observaciones: "",
        });
        await sendHandoffAlert(
          `🔕 *Hilo ya cerrado tras declinar (Setter en pausa — 0 envíos)*\n\n` +
          `👤 *Lead:* ${reply.leadName} (${reply.channel || "LINKEDIN"})\n` +
          `💬 *Nuevo mensaje:* "${reply.messageText}"\n` +
          `🛡️ Al haber declinado antes (y no pedir Silvania ahora), no se respondió automáticamente.${crmSync.line}`
        );
        return;
      }
    }

    // 0B. Detector anti-bot: máximo 1 mensaje humano de traspaso + handoff_pending + alerta admin
    const handoffDet = await detectBotDetectionHandoff(reply.messageText);
    if (handoffDet.triggered) {
      clearPendingLinkedInReplyTimer(convKey);
      let sentSingleHandoff = false;
      let sendInfo = "Sin canal Unipile de envío directo (solo alerta).";
      if (reply.unipileChatId) {
        const isWa = (reply.channel || "").toUpperCase() === "WHATSAPP";
        if (isWa) {
          const waRes = await whatsappVoiceService.sendReplyWithOptionalVoice({
            chatId: reply.unipileChatId,
            text: HANDOFF_TEMPLATE_MESSAGE,
            channel: reply.channel,
            accountId: reply.accountId,
            inboundWasAudio: false,
            skipVoice: true,
          });
          sentSingleHandoff = Boolean(waRes.textSent);
          sendInfo = waRes.textSent
            ? `Mensaje único de handoff enviado${waRes.simulatedText ? " (simulado)" : " en vivo"}.`
            : `Falló envío de mensaje handoff (${waRes.textError || "error Unipile"}).`;
        } else {
          const sendRes = await unipileService.sendMessage(reply.unipileChatId, HANDOFF_TEMPLATE_MESSAGE, reply.accountId);
          sentSingleHandoff = Boolean(sendRes.ok);
          sendInfo = sendRes.ok
            ? `Mensaje único de handoff enviado${sendRes.simulated ? " (simulado)" : " en vivo"}.`
            : `Falló envío de mensaje handoff (${sendRes.error || "error Unipile"}).`;
        }
      }

      dbService.setSetterHandoffPending({
        conversationKey: convKey,
        userId: chatId,
        channel: reply.channel || "WHATSAPP",
        leadName: reply.leadName,
        triggerReason: handoffDet.reason,
        handoffMessageSent: sentSingleHandoff,
      });
      reply.status = "discarded";

      const crmSync = await syncSetterLeadToCrm(chatId, reply, {
        estado: "follow_up",
        proximoPaso: "Atender personalmente (detectó asistente)",
        notas: `Handoff anti-bot (${handoffDet.reason}): ${reply.messageText.slice(0, 150)}`,
        observaciones: "",
      });

      await sendHandoffAlert(
        `🚨 *HANDOFF ANTI-BOT ACTIVADO* (\`handoff_pending\`)\n\n` +
        `👤 *Lead:* ${reply.leadName} (${reply.channel || "WHATSAPP"})\n` +
        `💬 *Mensaje:* "${reply.messageText}"\n` +
        `🔎 *Motivo:* ${handoffDet.reason}\n` +
        `📤 *Acción:* ${sendInfo}\n` +
        `🛡️ Hilo automático frenado (no se enviará ningún mensaje autónomo más).${crmSync.line}`
      );
      return;
    }

    // 0C. Protección para leads con cita YA reservada/confirmada:
    // No enviar respuestas repetitivas ni crear segundas citas autónomamente sin consultar al dueño en HITL.
    if (reply.bookedRecord?.ok) {
      clearPendingLinkedInReplyTimer(convKey);
      await this.sendApprovalAlert(bot, chatId, reply);
      return;
    }

    const mode = this.getSetterMode(chatId);
    let autoFailureReason = "";
    if (mode === "auto" && reply.unipileChatId) {
      const isWa = (reply.channel || "").toUpperCase() === "WHATSAPP";
      if (!isWa) {
        const dispatchLinkedInAuto = async () => {
          pendingLinkedInReplyTimers.delete(convKey);
          const freshHandoff = dbService.getSetterHandoffState(convKey);
          if (freshHandoff && freshHandoff.status === "handoff_pending") {
            console.log(`🛑 [Setter LinkedIn] Envío diferido cancelado por handoff_pending (${convKey})`);
            return;
          }
          if (this.getSetterMode(chatId) !== "auto") {
            await this.sendApprovalAlert(bot, chatId, reply, "Cambiado a modo HITL durante el delay humano");
            return;
          }

          let liFailureReason = "";
          if (reply.readyToBook && !reply.bookedRecord?.ok) {
            const bookRes = await this.executeSetterBooking(bot, chatId, reply);
            if (!bookRes.ok) {
              liFailureReason = bookRes.error || "Error al agendar cita en Calendar";
              await this.sendApprovalAlert(bot, chatId, reply, liFailureReason);
              return;
            }
            const first = reply.leadName.split(" ")[0] || reply.leadName;
            reply.suggestedReply = buildBookedConfirmationReply(first === "Contacto" ? "qué tal" : first, bookRes);
          }

          const sendRes = await unipileService.sendMessage(reply.unipileChatId!, reply.suggestedReply, reply.accountId);
          if (sendRes.ok) {
            reply.status = "approved";
            const crmStatus = reply.bookedRecord?.ok ? "demo_agendada" : resolveSetterCrmStatus(reply, reply.suggestedReply);
            if (!reply.bookedRecord?.ok && isPoliteDeclineMessage(reply.messageText || "")) {
              dbService.setSetterHandoffPending({
                conversationKey: convKey,
                userId: chatId,
                channel: reply.channel || "LINKEDIN",
                leadName: reply.leadName,
                triggerReason: "Lead declinó amablemente; cierre cordial único",
                handoffMessageSent: true,
                status: "declined_closed",
              });
            }
            const crmSync = await syncSetterLeadToCrm(chatId, reply, {
              estado: crmStatus,
              proximoPaso: reply.bookedRecord?.ok
                ? `Demo agendada (${reply.bookedRecord.fechaCita} ${reply.bookedRecord.horaCita})`
                : crmStatus === "no_interesado"
                  ? "Cerrado cordial (declinó por ahora)"
                  : "Esperar respuesta en LinkedIn",
            });
            const badge = sendRes.simulated ? "🧪 Simulado" : "📤 Enviado en vivo";
            const kb = reply.bookedRecord?.ok
              ? undefined
              : new InlineKeyboard().text("📅 Agendar Cita en Calendar", `setter_meet_${reply.id}`);
            const safeMsg =
              `🤖 *[MODO AUTÓNOMO] Respuesta enviada a ${reply.leadName}* (${reply.channel || "LINKEDIN"} · ${badge})\n\n` +
              `💬 *Mensaje del lead:* "${reply.messageText}"\n\n` +
              `✅ *Respuesta enviada:* "${reply.suggestedReply}"${crmSync.line}`;
            await sendTelegramMarkdownSafe(bot.api, chatId, safeMsg, kb ? { reply_markup: kb } : {});
            return;
          }
          liFailureReason = sendRes.error || "Error enviando por Unipile";
          await this.sendApprovalAlert(bot, chatId, reply, liFailureReason);
        };

        const delayMs = computeLinkedInReplyDelayMs();
        if (delayMs > 0) {
          clearPendingLinkedInReplyTimer(convKey);
          console.log(
            `⏳ [Setter LinkedIn] Delay humano anti-bot programado: ${Math.round(delayMs / 1000)}s para ${reply.leadName} (${convKey})`
          );
          const timer = setTimeout(() => {
            dispatchLinkedInAuto().catch((err) =>
              console.error("❌ [Setter LinkedIn] Error en envío diferido:", err?.message || err)
            );
          }, delayMs);
          pendingLinkedInReplyTimers.set(convKey, timer);
          return;
        }
        await dispatchLinkedInAuto();
        return;
      }

      if (reply.readyToBook && !reply.bookedRecord?.ok) {
        const bookRes = await this.executeSetterBooking(bot, chatId, reply);
        if (!bookRes.ok) {
          autoFailureReason = bookRes.error || "Error al agendar cita en Calendar";
          await this.sendApprovalAlert(bot, chatId, reply, autoFailureReason);
          return;
        }
        const first = reply.leadName.split(" ")[0] || reply.leadName;
        reply.suggestedReply = buildBookedConfirmationReply(first === "Contacto" ? "qué tal" : first, bookRes);
      }

      if (isWa) {
        const waRes = await whatsappVoiceService.sendReplyWithOptionalVoice({
          chatId: reply.unipileChatId,
          text: reply.suggestedReply,
          channel: reply.channel,
          accountId: reply.accountId,
          inboundWasAudio: reply.inboundWasAudio,
          voiceName: "Lucia",
        });
        if (waRes.textSent) {
          reply.status = "approved";
          const crmStatus = reply.bookedRecord?.ok ? "demo_agendada" : resolveSetterCrmStatus(reply, reply.suggestedReply);
          const crmSync = await syncSetterLeadToCrm(chatId, reply, {
            estado: crmStatus,
            proximoPaso: reply.bookedRecord?.ok
              ? `Demo agendada (${reply.bookedRecord.fechaCita} ${reply.bookedRecord.horaCita})`
              : "Esperar respuesta en WhatsApp",
          });
          const badge = waRes.simulatedText ? "🧪 Simulado" : "📤 Enviado en vivo";
          const audioStatus = waRes.voiceSent
            ? `\n🔊 *Audio:* Nota de voz Lucía enviada${waRes.simulatedVoice ? " (simulado)" : ""}`
            : waRes.voiceAttempted
              ? `\n📝 *Audio:* Solo texto enviado (falló audio: ${waRes.voiceError || "TTS"})`
              : "";
          const canPromoteOwner =
            reply.unipileChatId &&
            !reply.unipileChatId.startsWith("sim_") &&
            !dbService.isAuthorizedWhatsAppOwner(chatId, reply.unipileChatId, undefined, [], {
              includeEnvPhones: agentProfilesService.isAdminUser(chatId),
            });
          const kb = new InlineKeyboard();
          let hasButtons = false;
          if (!reply.bookedRecord?.ok) {
            kb.text("📅 Agendar Cita en Calendar", `setter_meet_${reply.id}`);
            hasButtons = true;
          }
          if (canPromoteOwner) {
            if (hasButtons) kb.row();
            kb.text("⚡ Activar CoreAgent en este chat", `wa_promote_${reply.unipileChatId}`);
            hasButtons = true;
          }
          const inboundPrefix = reply.inboundWasAudio ? "🎙️ *Audio del lead (transcrito):*" : "💬 *Mensaje del lead:*";
          const safeMsg =
            `🤖 *[MODO AUTÓNOMO] Respuesta enviada a ${reply.leadName}* (WHATSAPP · ${badge})\n\n` +
            `${inboundPrefix} "${reply.messageText}"\n\n` +
            `✅ *Respuesta enviada:* "${reply.suggestedReply}"` +
            `${audioStatus}${crmSync.line}`;
          await sendTelegramMarkdownSafe(bot.api, chatId, safeMsg, hasButtons ? { reply_markup: kb } : {});
          return;
        }
        autoFailureReason = waRes.textError || "Error enviando por Unipile";
      }
    }
    await this.sendApprovalAlert(bot, chatId, reply, autoFailureReason);
  },

  /**
   * Busca prospectos en LinkedIn vía Unipile y envía tarjetas HITL (o ejecuta envío autónomo si está en modo 'auto').
   */
  async searchAndPresentProspects(bot: any, chatId: number, keywords: string, limit: number = 5): Promise<void> {
    const checkCfg = await this.ensureConfiguredOrPromptOnboarding(bot, chatId);
    if (!checkCfg.ok) return;
    const setterProfile = checkCfg.profile;

    const limitCheck = this.checkDailyLimit(chatId);
    if (!limitCheck.allowed) {
      await bot.api.sendMessage(
        chatId,
        "🛡️ *LÍMITE DIARIO DE SEGURIDAD ALCANZADO (10/10)*\nPara proteger tu cuenta de LinkedIn, escribe `/setter more` si deseas desbloquear otro lote.",
        { parse_mode: "Markdown" }
      );
      return;
    }

    const mode = this.getSetterMode(chatId);
    const modeTag = mode === "auto" ? "🤖 Autónomo Total" : "🛡️ Asistido HITL";

    // Parseo de ciudad pedida e intención de autónomo / pequeño negocio
    const normKw = keywords.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const cityMatch = normKw.match(/\ben\s+([a-z\s]{3,25})$/i);
    const knownCities = ["valencia", "madrid", "barcelona", "sevilla", "malaga", "bilbao", "zaragoza", "alicante", "murcia", "palma", "vigo", "granada", "cordoba", "valladolid"];
    const requestedCity = (cityMatch ? cityMatch[1].trim() : knownCities.find((c) => normKw.includes(c))) || "";
    const wantsSmallBiz = /autonom|pequen|microempresa|negocio local|comercio|tienda|freelance|independiente/i.test(normKw);

    // Reforzar keywords de búsqueda (quitando conectores vacíos para mejorar precisión en LinkedIn)
    const searchQuery = keywords
      .replace(/\b(con negocio peque[ñn]o|negocio peque[ñn]o)\b/gi, "autónomo pequeño negocio")
      .replace(/\s+/g, " ")
      .trim();

    await bot.api.sendMessage(
      chatId,
      `🔎 Buscando prospectos reales en tu LinkedIn para: *"${keywords}"* (${modeTag})...`,
      { parse_mode: "Markdown" }
    );

    if (!seenProspectIdsByUser.has(chatId)) {
      seenProspectIdsByUser.set(chatId, new Set<string>());
    }
    const seenIds = seenProspectIdsByUser.get(chatId)!;
    const cursorKey = `${chatId}:${normKw}`;
    let cursor = searchCursorByUserQuery.get(cursorKey);

    const candidatePool: any[] = [];
    let lastError: string | undefined;

    // Hasta 2 páginas para garantizar suficientes perfiles nuevos no repetidos y bien filtrados
    for (let page = 0; page < 2; page++) {
      const searchRes = await unipileService.searchLinkedInPeople(searchQuery, 20, cursor, chatId);
      if (!searchRes.ok) {
        lastError = searchRes.error;
        break;
      }
      if (searchRes.nextCursor) {
        cursor = searchRes.nextCursor;
        searchCursorByUserQuery.set(cursorKey, cursor);
      } else {
        searchCursorByUserQuery.delete(cursorKey);
      }

      for (const p of searchRes.prospects) {
        if (!seenIds.has(p.id) && !candidatePool.some((c) => c.id === p.id)) {
          candidatePool.push(p);
        }
      }
      if (candidatePool.length >= 12 || !searchRes.nextCursor) break;
    }

    if (lastError && candidatePool.length === 0) {
      await bot.api.sendMessage(chatId, `❌ Error buscando en LinkedIn vía Unipile: ${lastError}`);
      return;
    }

    // Puntuación y filtrado por relevancia (ciudad + ICP y exclusiones personalizadas de silvania/setter/)
    const normExcludes = (setterProfile.excludeKeywords || []).map((k) =>
      k.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim()
    ).filter((k) => k.length >= 3);
    const normTargets = (setterProfile.targetRoles || []).map((k) =>
      k.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim()
    ).filter((k) => k.length >= 3);

    const scored = candidatePool.map((p) => {
      let score = 0;
      const locNorm = (p.location || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const headNorm = (p.headline || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

      if (requestedCity) {
        if (locNorm.includes(requestedCity) || headNorm.includes(requestedCity)) {
          score += 20;
        } else if (locNorm.length > 0) {
          score -= 25;
        }
      }

      if (normExcludes.some((ex) => headNorm.includes(ex))) {
        score -= 20;
      }
      if (normTargets.some((tg) => headNorm.includes(tg))) {
        score += 10;
      }

      if (wantsSmallBiz) {
        if (/\b(director|specification manager|multinacional|enterprise|head of|vp|vice president|corporate)\b/i.test(headNorm)) {
          score -= 15;
        }
        if (/\b(autonom|freelance|independiente|propietari|duen|fundador|tienda|comercio|clinica|despacho|consultor|pequen|pyme|gerente)\b/i.test(headNorm)) {
          score += 10;
        }
      }

      return { prospect: p, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const strictMatches = scored.filter((s) => s.score >= 0).map((s) => s.prospect);
    const selectedProspects = (strictMatches.length >= limit ? strictMatches : scored.map((s) => s.prospect)).slice(0, limit);

    if (selectedProspects.length === 0) {
      await bot.api.sendMessage(chatId, `⚠️ No encontré nuevos contactos (no vistos aún) para "${keywords}". Prueba con otras palabras clave.`);
      return;
    }

    // Marcar como vistos para que la siguiente búsqueda igual no repita estos perfiles
    for (const p of selectedProspects) {
      seenIds.add(p.id);
    }

    if (mode === "auto") {
      const remaining = Math.max(0, limitCheck.max - limitCheck.currentCount);
      const batch = selectedProspects.slice(0, remaining);
      const results: string[] = [];
      let sentCount = 0;

      for (const p of batch) {
        const firstName = p.name.split(" ")[0] || p.name;
        const note = this.buildConnectionNoteForProspect(firstName, p.headline || "", setterProfile);
        const sendRes = await unipileService.sendLinkedInInvite(p.id, note);
        if (sendRes.ok) {
          sentCount++;
          this.incrementDailyCount(chatId, 1);
          results.push(`✅ *${p.name}* — ${p.headline}`);
        } else {
          results.push(`⚠️ *${p.name}* — Error: ${sendRes.error || "no enviado"}`);
        }
        await new Promise((r) => setTimeout(r, 1200));
      }

      await bot.api.sendMessage(
        chatId,
        `🤖 *RESUMEN PROSPECCIÓN AUTÓNOMA (${sentCount}/${batch.length} invitaciones enviadas)*\n` +
        `───────────────────────────\n` +
        results.join("\n") +
        `\n\n🛡️ _Cupo diario restante protegido anti-baneo._`,
        { parse_mode: "Markdown" }
      );
      return;
    }

    for (const p of selectedProspects) {
      const firstName = p.name.split(" ")[0] || p.name;
      const note = this.buildConnectionNoteForProspect(firstName, p.headline || "", setterProfile);

      const id = `inv_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const inviteItem: PendingLinkedInInvite = {
        id,
        providerId: p.id,
        name: p.name,
        headline: p.headline,
        location: p.location,
        profileUrl: p.profileUrl,
        note,
        chatId,
        status: "pending",
      };
      pendingInvites.set(id, inviteItem);

      const kb = new InlineKeyboard()
        .text("📨 Enviar Invitación", `setter_inv_send_${id}`)
        .text("❌ Descartar", `setter_inv_disc_${id}`);

      const msg =
        `👤 *${p.name}*\n` +
        `💼 ${p.headline}\n` +
        (p.location ? `📍 ${p.location}\n` : "") +
        (p.profileUrl ? `🔗 [Ver Perfil](${p.profileUrl})\n\n` : "\n") +
        `📝 *Nota de invitación (${note.length}/200 car.):*\n_"${note}"_`;

      await bot.api.sendMessage(chatId, msg, {
        parse_mode: "Markdown",
        reply_markup: kb,
        link_preview_options: { is_disabled: true },
      });
    }
  },

  listPendingForUser(userId: number): PendingLeadReply[] {
    const out: PendingLeadReply[] = [];
    for (const item of pendingReplies.values()) {
      if (item.status === "pending" && item.chatId === userId) {
        out.push(item);
      }
    }
    return out;
  },

  listAllStalePending(olderThanMs: number, nowMs: number = Date.now()): PendingLeadReply[] {
    const out: PendingLeadReply[] = [];
    for (const item of pendingReplies.values()) {
      if (item.status === "pending" && nowMs - item.createdAt >= olderThanMs) {
        out.push(item);
      }
    }
    return out;
  }
};
