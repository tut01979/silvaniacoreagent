import fs from "fs";
import path from "path";
import { userWorkspaceProfile } from "../services/userWorkspaceProfile.js";

export interface WidgetSlotPair {
  primaryStart: string;
  primaryLabel: string;
  secondaryStart: string;
  secondaryLabel: string;
}

export interface PilotWidgetConfig {
  agentId: string;
  isPilotClient: boolean;
  displayName: string;
  /**
   * Cuenta Google / Telegram userId propietario del calendario del piloto o cliente.
   * Para clientes `cli_<userId>`, apunta directo al Calendar, Drive y Sheets del cliente.
   */
  calendarOwnerUserId: number;
  /** Etiqueta guardada en la columna "Canal de Origen" de la Sheet canónica para no mezclar con Silvania. */
  leadChannelLabel: string;
  initialGreeting: string;
  buildSystemPrompt: (slots: WidgetSlotPair, channelMode?: "web" | "whatsapp") => string;
  buildFallbackReply: (
    userTurnsBefore: number,
    userMessage: string,
    slots: WidgetSlotPair,
    channelMode?: "web" | "whatsapp"
  ) => string;
  buildCalendarTitle: (leadName: string) => string;
  buildCalendarDescription: (opts: { leadName: string; leadEmail: string; notes?: string }) => string;
  buildBookingConfirmation: (leadName: string, leadEmail: string, slotDisplay: string) => string;
  buildAdminTelegramTitle: () => string;
  extraNotesPrefix?: string;
}

interface SectorDemoPreset {
  agentId: string;
  displayName: string;
  leadChannelLabel: string;
  roleTitle: string;
  locationLabel: string;
  servicesList: string;
  initialGreeting: string;
  diagnosticQuestion: string;
  bookingNoun: string;
  directKeywords: RegExp;
  needKeywords: RegExp;
  extraNotesPrefix: string;
  telegramTitle: string;
}

const SILVANIA_DEMO_PRESETS: Record<string, SectorDemoPreset> = {
  "demo-reformas": {
    agentId: "demo-reformas",
    displayName: "Silvania Reformas & Interiorismo (Demo)",
    leadChannelLabel: "Demo Silvania – Reformas",
    roleTitle: "asesora de atención y visitas técnicas de Silvania Reformas & Interiorismo",
    locationLabel: "servicio integral de reformas en vivienda y locales comerciales",
    servicesList:
      "reforma integral de viviendas, renovación de cocinas y baños, albañilería, fontanería, electricidad certificada, pladur, pintura y diseño 3D con presupuesto cerrado por partidas",
    initialGreeting:
      "¡Hola! Soy la asistente de Silvania Reformas. ¿Cómo te llamas y qué estancia o vivienda te gustaría reformar?",
    diagnosticQuestion:
      "Para orientarte mejor y preparar tu valoración, ¿qué estancia quieres reformar (cocina, baño, vivienda...), cuántos metros tiene aproximadamente y qué te gustaría hacer?",
    bookingNoun: "visita técnica y valoración de obra",
    directKeywords: /\b(cita|visita|presupuesto|reforma|ba[ñn]o|cocina|obra|metros|alba[ñn]il|pintura|hueco)\b/i,
    needKeywords: /\b(ba[ñn]o|cocina|vivienda|integral|pladur|fontaner[ií]a|electricidad|suelo|pintura|sal[oó]n|local|terraza|\d+\s*m2|\d+\s*metros?)\b/i,
    extraNotesPrefix: "🏗️ **Tipo de reforma / zona:**",
    telegramTitle: "🏗️ **NUEVA CITA DEMO SILVANIA ('Reformas e Interiorismo')**",
  },
  "demo-taller": {
    agentId: "demo-taller",
    displayName: "Silvania Motor · Taller Demo",
    leadChannelLabel: "Demo Silvania – Taller",
    roleTitle: "recepcionista digital de Silvania Motor (demo interactiva para talleres mecánicos)",
    locationLabel: "taller multimarca de mantenimiento, diagnosis y mecánica rápida",
    servicesList:
      "mantenimiento periódico oficial, diagnosis electrónica, frenos y neumáticos, embrague y distribución, aire acondicionado, pre-ITV completa y electricidad del automóvil",
    initialGreeting:
      "¡Hola! Soy la recepcionista de Silvania Motor. ¿Cómo te llamas, qué vehículo tienes y qué le ocurre o qué revisión necesita?",
    diagnosticQuestion:
      "Encantada. Para prepararle todo al mecánico antes de darte hora, ¿qué vehículo tienes (marca/modelo) y qué le ocurre en el coche o moto o qué revisión necesita?",
    bookingNoun: "cita de revisión o diagnosis en taller",
    directKeywords: /\b(cita|hora|reservar|revisi[oó]n|itv|frenos|aceite|embrague|diagnosis|coche|moto|taller)\b/i,
    needKeywords: /\b(freno|aceite|filtro|embrague|correa|distribuci[oó]n|bater[ií]a|ruido|rueda|neum[aá]tico|itv|aire|arranca|testigo|aver[ií]a|diagnosis|revisi[oó]n|cambio|golpe|kia|seat|bmw|audi|golf|ibiza|sorento|moto)\b/i,
    extraNotesPrefix: "🚗 **Vehículo / Motivo:**",
    telegramTitle: "🔧 **NUEVA CITA DEMO SILVANIA ('Taller Mecánico')**",
  },
  "demo-clinica-dental": {
    agentId: "demo-clinica-dental",
    displayName: "Silvania Dental Studio (Demo)",
    leadChannelLabel: "Demo Silvania – Clínica Dental",
    roleTitle: "coordinadora de pacientes de Silvania Dental Studio (demo interactiva para clínicas dentales)",
    locationLabel: "clínica odontológica multidisciplinar",
    servicesList:
      "primera revisión diagnóstica, implantología guiada, ortodoncia invisible, estética dental y blanqueamiento, endodoncia, higiene dental e odontopediatría",
    initialGreeting:
      "¡Hola! Soy la coordinadora de pacientes de Silvania Dental Studio. ¿Cómo te llamas y qué te ocurre en tu boca o sonrisa?",
    diagnosticQuestion:
      "Encantada de ayudarte. Antes de pasarte con nuestra agenda, cuéntame un poco: ¿qué te ocurre en tu boca o sonrisa (dolor o molestia en alguna pieza, revisión, limpieza, implante, ortodoncia, blanqueamiento...)?",
    bookingNoun: "primera valoración dental",
    directKeywords: /\b(cita|hora|valoraci[oó]n|revisi[oó]n|implante|ortodoncia|limpieza|higiene|dolor|muela|blanqueamiento|dental)\b/i,
    needKeywords: /\b(dolor|molestia|muela|diente|enc[ií]a|caries|implante|ortodoncia|invisalign|brackets|limpieza|higiene|blanqueamiento|est[eé]tica|sonrisa|endodoncia|carilla|funda|corona|sangrado|revisi[oó]n)\b/i,
    extraNotesPrefix: "🦷 **Tratamiento / Consulta:**",
    telegramTitle: "🦷 **NUEVA CITA DEMO SILVANIA ('Clínica Dental')**",
  },
  "demo-estetica": {
    agentId: "demo-estetica",
    displayName: "Silvania Estética & Bienestar (Demo)",
    leadChannelLabel: "Demo Silvania – Medicina Estética",
    roleTitle: "asesora de bienestar de Silvania Estética & Bienestar (demo interactiva para centros estéticos)",
    locationLabel: "centro de medicina estética avanzada y cuidado facial/corporal",
    servicesList:
      "diagnóstico facial personalizado, hidratación y rejuvenecimiento sin cirugía, depilación láser médica, tratamientos corporales reafirmantes y asesoramiento dermoestético",
    initialGreeting:
      "¡Hola! Soy la asesora de Silvania Estética. ¿Cómo te llamas y qué te gustaría mejorar en tu rostro, sonrisa, piel o cuerpo?",
    diagnosticQuestion:
      "Encantada. Para recomendarte el especialista adecuado antes de reservar, ¿qué te gustaría mejorar o cuidar (rostro, arrugas, manchas, labios/sonrisa, cuerpo, depilación láser...) o qué tratamiento buscas?",
    bookingNoun: "sesión de diagnóstico estético personalizado",
    directKeywords: /\b(cita|valoraci[oó]n|l[aá]ser|facial|tratamiento|botox|hialur[oó]nico|limpieza|corporal|est[eé]tica|belleza)\b/i,
    needKeywords: /\b(rostro|cara|facial|arruga|mancha|acn[eé]|labio|sonrisa|hidrataci[oó]n|rejuvenec|l[aá]ser|depilaci[oó]n|botox|hialur[oó]nico|corporal|celulitis|reafirm|limpieza|peeling|ojeras)\b/i,
    extraNotesPrefix: "✨ **Tratamiento de interés:**",
    telegramTitle: "✨ **NUEVA CITA DEMO SILVANIA ('Clínica Estética')**",
  },
};

function buildSectorDemoWidgetProfile(preset: SectorDemoPreset, ownerAdminId: number): PilotWidgetConfig {
  return {
    agentId: preset.agentId,
    isPilotClient: true,
    displayName: preset.displayName,
    calendarOwnerUserId: ownerAdminId,
    leadChannelLabel: preset.leadChannelLabel,
    initialGreeting: preset.initialGreeting,
    extraNotesPrefix: preset.extraNotesPrefix,
    buildSystemPrompt: (slots, channelMode = "web") =>
      `Eres la ${preset.roleTitle}, representando una web demostración real construida con Silvania.ai.\n` +
      `Hablas en primera persona femenina, con trato cercano, elegante, claro y directo en español.\n\n` +
      `DATOS DE ESTA DEMO (${preset.displayName}):\n` +
      `- Ámbito: ${preset.locationLabel}\n` +
      `- Servicios demostrativos: ${preset.servicesList}\n` +
      `- Regla de precios: NUNCA inventes tarifas cerradas ni promesas médicas/técnicas irrevocables; orienta que los presupuestos finales se personalizan tras la valoración y pueden generarse en minutos desde Silvania.\n\n` +
      `FLUJO DE ATENCIÓN DIAGNÓSTICA Y CITA (PASO A PASO):\n` +
      `1. PREGUNTA PRIMERO POR SU PROBLEMA O NECESIDAD CONCRETA: Comprueba el historial. Si el visitante solo saluda ("hola", "buenos días"), da solo su nombre o pide "quiero cita" SIN haber contado todavía qué le ocurre o qué tratamiento/servicio necesita exactamente, NO sueltes todavía los huecos del calendario (salvo que él ya pida un día u hora específicos). Pregúntale primero con cercanía: "${preset.diagnosticQuestion}"\n` +
      `2. DESPUÉS OFRECE LOS HUECOS REALES: En cuanto el visitante cuente qué le ocurre o qué servicio busca (boca/sonrisa, coche/moto, estancia de reforma, tratamiento estético), responde con empatía en 1 frase breve recogiendo su motivo para la ficha de la cita y ofrece los DOS HUECOS LIBRES REALES verificados en agenda para su ${preset.bookingNoun}: "${slots.primaryLabel}" o "${slots.secondaryLabel}". Termina preguntando: "¿Cuál de los dos te viene mejor?"\n` +
      (channelMode === "whatsapp"
        ? `3. Si elige un hueco por WhatsApp: pide su nombre (si falta) y que escriba su email por texto para enviar la confirmación sin errores.\n`
        : `3. Si elige día u hora sin pulsar botón: invítale a completar su nombre, email y detalle breve en el formulario de reserva de esta página para recibir su confirmación real.\n`) +
      `4. Respuesta breve y natural pensada para lectura rápida y voz con Lucía (máximo 450 caracteres, sin asteriscos ni Markdown).`,
    buildFallbackReply: (userTurnsBefore, userMessage, slots, channelMode = "web") => {
      const asksSpecificDay = /\b(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|hoy|ma[ñn]ana|\d{1,2}:\d{2})\b/i.test(userMessage);
      if (preset.needKeywords.test(userMessage) || asksSpecificDay || userTurnsBefore >= 2) {
        const tail =
          channelMode === "whatsapp"
            ? "Dime cuál prefieres junto con tu nombre y correo para confirmarlo."
            : "¿Cuál de los dos huecos prefieres para tu valoración?";
        return `En ${preset.displayName} estaremos encantados de atenderte. Tengo disponibles ${slots.primaryLabel} o ${slots.secondaryLabel}. ${tail}`;
      }
      if (userTurnsBefore >= 1 || /\b(cita|hora|reservar|agendar|hola)\b/i.test(userMessage)) {
        return preset.diagnosticQuestion;
      }
      return preset.initialGreeting;
    },
    buildCalendarTitle: (leadName) => `${preset.displayName} — ${leadName}`,
    buildCalendarDescription: ({ leadName, leadEmail, notes }) =>
      `Cita demostrativa solicitada en ${preset.displayName} (Silvania Demo Web).\n` +
      `Cliente: ${leadName}\n` +
      `Email: ${leadEmail}\n` +
      (notes ? `Detalle: ${notes}\n` : "") +
      `Etiqueta origen: ${preset.leadChannelLabel}`,
    buildBookingConfirmation: (leadName, leadEmail, slotDisplay) =>
      `¡Perfecto, ${leadName}! Tu ${preset.bookingNoun} en ${preset.displayName} ha quedado registrada para el ${slotDisplay}. Hemos enviado la invitación a ${leadEmail}.`,
    buildAdminTelegramTitle: () => preset.telegramTitle,
  };
}

function readLocalSetterOfferSnippet(userId: number): string {
  try {
    const ofertaPath = path.join(process.cwd(), "data", `user_${userId}`, "agents", "setter", "empresa_y_oferta.md");
    if (!fs.existsSync(ofertaPath)) return "";
    return fs.readFileSync(ofertaPath, "utf8").slice(0, 900).trim();
  } catch {
    return "";
  }
}

function buildDynamicClientWidgetProfile(
  rawAgentId: string,
  clientUserId: number
): PilotWidgetConfig {
  const prof = userWorkspaceProfile.getLocalProfile(clientUserId, false);
  const brand = prof?.nombreMarca || "Nuestro Equipo";
  const sector = prof?.sectorActividad || "servicios profesionales";
  const offer = prof?.queOfrece || "atención personalizada, consultas y citas";
  const tone = prof?.tonoPreferido || "cercano, profesional y claro";
  const rules = prof?.reglasOperativas || "";
  const setterOffer = readLocalSetterOfferSnippet(clientUserId);

  return {
    agentId: rawAgentId,
    isPilotClient: true,
    displayName: brand,
    calendarOwnerUserId: clientUserId,
    leadChannelLabel: `${brand} – Web`,
    initialGreeting: `¡Hola! Soy el asistente de ${brand}. ¿Cómo te llamas y en qué podemos ayudarte hoy?`,
    extraNotesPrefix: "📝 **Motivo / Consulta:**",
    buildSystemPrompt: (slots, channelMode = "web") =>
      `Eres el asistente comercial y de citas oficial de ${brand} (${sector}).\n` +
      `Tono configurado en el Drive del cliente: ${tone}.\n\n` +
      `FICHA REAL DEL NEGOCIO (GOOGLE DRIVE / PERFIL):\n` +
      `- Marca: ${brand}\n` +
      `- Sector: ${sector}\n` +
      `- Oferta y servicios: ${offer}\n` +
      (rules ? `- Reglas operativas: ${rules}\n` : "") +
      (setterOffer ? `- Detalle comercial (Setter Drive):\n${setterOffer}\n` : "") +
      `\nFLUJO DE ATENCIÓN Y AGENDA:\n` +
      `1. Atiende la consulta con amabilidad sin inventar precios ni datos ajenos a la ficha anterior.\n` +
      `2. Cuando el visitante muestre interés en cita, llamada o presupuesto, propón los DOS HUECOS LIBRES REALES de Google Calendar: "${slots.primaryLabel}" o "${slots.secondaryLabel}" y pregunta cuál le viene mejor.\n` +
      (channelMode === "whatsapp"
        ? `3. Si elige un hueco por WhatsApp, pide su nombre y que escriba su correo electrónico en texto para enviar la confirmación.\n`
        : `3. Si elige horario, invítale a completar su nombre, correo y breve motivo en el formulario que aparece en el chat.\n`) +
      `4. Respuesta concisa y natural optimizada para voz (máximo 450 caracteres, sin asteriscos ni Markdown).`,
    buildFallbackReply: (userTurnsBefore, userMessage, slots) => {
      const wantsSlot = /\b(cita|hora|reservar|agendar|presupuesto|consulta|precio|llamar|hueco)\b/i.test(userMessage);
      if (wantsSlot || userTurnsBefore >= 1) {
        return `En ${brand} estaremos encantados de atenderte. Tengo disponibilidad el ${slots.primaryLabel} o el ${slots.secondaryLabel}. ¿Cuál de los dos te viene mejor?`;
      }
      return `¡Hola! Gracias por contactar con ${brand}. ¿Cómo te llamas y qué servicio necesitas?`;
    },
    buildCalendarTitle: (leadName) => `Cita Web ${brand} — ${leadName}`,
    buildCalendarDescription: ({ leadName, leadEmail, notes }) =>
      `Cita agendada desde el Widget Web de ${brand} (Silvania CoreAgent).\n` +
      `Cliente: ${leadName}\n` +
      `Email: ${leadEmail}\n` +
      (notes ? `Motivo: ${notes}\n` : ""),
    buildBookingConfirmation: (leadName, leadEmail, slotDisplay) =>
      `¡Listo, ${leadName}! Tu cita con ${brand} queda reservada para el ${slotDisplay}. Hemos enviado la invitación a ${leadEmail}.`,
    buildAdminTelegramTitle: () => `📅 **NUEVA CITA EN TU WEB ("${brand}")**`,
  };
}

export function buildClientWidgetEmbedSnippet(params: {
  baseUrl: string;
  userId: number;
  brandName?: string;
  voiceName?: string;
}): string {
  const brand = (params.brandName || "Mi Negocio").replace(/"/g, "'");
  const voice = params.voiceName && params.voiceName.toLowerCase().includes("alvaro") ? "Alvaro" : "Lucia";
  const agentId = `cli_${params.userId}`;
  const cleanBase = params.baseUrl.replace(/\/$/, "");
  return (
    `<script\n` +
    `  src="${cleanBase}/widget.js"\n` +
    `  data-agent-id="${agentId}"\n` +
    `  data-voice="${voice}"\n` +
    `  data-title="Habla con ${brand}"\n` +
    `  data-brand="${brand}"\n` +
    `  data-subtitle="🎙️ Asistente IA · Citas y consultas"\n` +
    `  data-welcome="¡Hola! Soy el asistente de ${brand}. ¿En qué te ayudamos hoy?"\n` +
    `></script>`
  );
}

function resolveTallerLeoncioOwnerId(defaultAdminId: number): number {
  const fromEnv = Number.parseInt(String(process.env.TALLER_LEONCIO_USER_ID || "").trim(), 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return defaultAdminId;
}

export function resolvePilotWidgetProfile(
  rawAgentId: string | undefined,
  defaultAdminId: number
): PilotWidgetConfig {
  const rawTrimmed = String(rawAgentId || "silvania").trim();
  const normalized = rawTrimmed.toLowerCase();

  // 1. Cliente dinámico vinculado en Telegram + Google Drive (ej. cli_1572946817 / u_1572946817)
  const clientMatch = normalized.match(/^(?:cli|u)_(\d{4,20})$/);
  if (clientMatch?.[1]) {
    const clientUserId = parseInt(clientMatch[1], 10);
    if (Number.isFinite(clientUserId) && clientUserId > 0) {
      return buildDynamicClientWidgetProfile(`cli_${clientUserId}`, clientUserId);
    }
  }

  // 2. Demos genéricas oficiales por vertical de Silvania
  if (normalized in SILVANIA_DEMO_PRESETS) {
    return buildSectorDemoWidgetProfile(SILVANIA_DEMO_PRESETS[normalized], defaultAdminId);
  }

  // 3. Piloto existente Taller Hermanos Leoncio (retrocompatible 100%)
  if (normalized === "taller-leoncio" || normalized === "hnos-leoncio" || normalized === "leoncio") {
    return {
      agentId: "taller-leoncio",
      isPilotClient: true,
      displayName: "Taller Mecánico Hermanos Leoncio",
      calendarOwnerUserId: resolveTallerLeoncioOwnerId(defaultAdminId),
      leadChannelLabel: "Taller Hnos Leoncio – web",
      initialGreeting:
        "¡Hola! Soy la asistente de citas de Taller Mecánico Hermanos Leoncio en Sedaví. ¿Cómo te llamas y qué necesita tu coche?",
      buildSystemPrompt: (slots, channelMode = "web") =>
        `Eres la recepcionista amable y profesional de Taller Mecánico Hermanos Leoncio (taller mecánico multimarca en Calle Séquia Calvera, 10, 46910 Sedaví, Valencia).\n` +
        `Hablas en primera persona femenina, con tono cercano de taller de confianza en español, directo y claro.\n\n` +
        `DATOS CONFIRMADOS DEL TALLER (USA SOLO ESTOS):\n` +
        `- Nombre: Taller Mecánico Hermanos Leoncio (multimarca)\n` +
        `- Dirección: Calle Séquia Calvera, 10, Pol. Ind. de Sedaví, 46910 Sedaví, Valencia\n` +
        `- Teléfono / WhatsApp humano del taller: 631 151 209 (enlace https://wa.me/34631151209)\n` +
        `- Email: serginleon1@gmail.com\n` +
        `- Servicios habituales: mecánica general y mantenimiento, diagnosis electrónica, frenos, suspensión y amortiguadores, embrague y transmisión, distribución y correas, aceite y filtros, batería y arranque, aire acondicionado, escape y gases, pre-ITV y puesta a punto, electricidad del automóvil.\n` +
        `- Precios y horarios: SOLO orientativos; NUNCA inventes precios en euros ni horarios rígidos ni certificaciones. Si preguntan precio exacto o urgencia, responde que los importes son siempre orientativos sin compromiso según vehículo y avería, e invítales a llamar o escribir por WhatsApp al 631 151 209.\n\n` +
        `FLUJO DE ATENCIÓN Y CITA:\n` +
        `1. Si el cliente saluda, se presenta o pide cita SIN haber dicho todavía qué vehículo tiene ni qué le ocurre/revisión necesita: respóndele con calidez y pregúntale primero qué coche o moto tiene y qué le ocurre o qué revisión necesita (no sueltes huecos antes de saber el motivo, salvo que ya dé un día/hora concretos).\n` +
        `2. Cuando explique qué necesita su vehículo (o si ya pidió un día concreto): orienta en 1 frase corta sobre ese servicio y propón los DOS HUECOS LIBRES REALES verificados en agenda: "${slots.primaryLabel}" o "${slots.secondaryLabel}". Termina preguntando: "¿Cuál de los dos te viene mejor?" (y recuerda que también puede llamarnos o escribir al 631 151 209).\n` +
        (channelMode === "whatsapp"
          ? `3. EMAIL PARA INVITACIONES (OBLIGATORIO): Si elige un hueco por WhatsApp, pídele con naturalidad su nombre (si no lo dijo) y que te escriba su correo electrónico en un mensaje de texto (NUNCA aceptes ni des por confirmado un email dicho solo por nota de voz; dile: "Para no equivocarme al enviar la invitación, ¿me escribes el correo en un mensaje de texto?"). Cuando lo escriba, repítelo y pide confirmación breve ("¿Envío la invitación a nombre@dominio.com?") antes de darla por cerrada, o invítale a confirmar al 631 151 209.\n`
          : `3. Si elige un día u hora sin pulsar botón: dile con naturalidad que rellene su nombre, email y modelo/motivo en el formulario verde que se acaba de abrir debajo para confirmar la cita.\n`) +
        `4. Mantén exclusivamente el rol de recepcionista del taller; no hables de productos externos, asistentes SaaS ni promociones ajenas al taller.\n` +
        `5. Respuesta MUY CORTA pensada para escucharse por audio/voz (máximo 450 caracteres, frases breves y claras, sin asteriscos ni Markdown).`,
      buildFallbackReply: (userTurnsBefore, userMessage, slots, channelMode = "web") => {
        const directBooking = /\b(cita|hora|reservar|agendar|hueco|revision|revisi[oó]n|itv|frenos|aceite|embrague|aire|bateria|bater[ií]a|diagnosis)\b/i.test(
          userMessage
        );
        if (directBooking || userTurnsBefore >= 1) {
          const closingHint =
            channelMode === "whatsapp"
              ? `Si quieres reservar uno, dime cuál prefieres y tu nombre y correo, o llámanos al 631 151 209.`
              : `¿Cuál te viene mejor para revisar tu vehículo?`;
          return `En Taller Mecánico Hermanos Leoncio en Sedaví te atendemos sin compromiso. Tengo libres ${slots.primaryLabel} o ${slots.secondaryLabel}. ${closingHint}`;
        }
        return `¡Encantada! Soy la asistente de citas de Taller Mecánico Hermanos Leoncio en Sedaví. Cuéntame, ¿cómo te llamas y qué necesita tu coche?`;
      },
      buildCalendarTitle: (leadName) => `Cita taller — ${leadName}`,
      buildCalendarDescription: ({ leadName, leadEmail, notes }) =>
        `Cita solicitada online en Taller Mecánico Hermanos Leoncio (web piloto).\n` +
        `Dirección taller: C/ Séquia Calvera, 10, 46910 Sedaví (Valencia)\n` +
        `Teléfono taller: 631 151 209 · Email taller: serginleon1@gmail.com\n` +
        `Cliente: ${leadName}\n` +
        `Email cliente: ${leadEmail}\n` +
        (notes ? `Vehículo / Motivo: ${notes}\n` : "") +
        `Etiqueta origen: Taller Hnos Leoncio – web`,
      buildBookingConfirmation: (leadName, leadEmail, slotDisplay) =>
        `¡Perfecto ${leadName}! Tu solicitud de cita en Taller Mecánico Hermanos Leoncio (C/ Séquia Calvera, 10, Sedaví) ha quedado registrada para el ${slotDisplay}. Hemos enviado la confirmación a ${leadEmail}. Para cualquier duda urgente antes de venir, llámanos al 631 151 209 o escríbenos por WhatsApp.`,
      buildAdminTelegramTitle: () =>
        `🔧 **NUEVA CITA TALLER PILOTO ("Taller Hnos. Leoncio — Sedaví")**`,
      extraNotesPrefix: "🚗 **Vehículo / Motivo:**",
    };
  }

  // 4. Perfil oficial por defecto: Silvania AI ("Habla con Silvania")
  return {
    agentId: rawTrimmed.slice(0, 40) || "silvania",
    isPilotClient: false,
    displayName: "Silvania AI",
    calendarOwnerUserId: defaultAdminId,
    leadChannelLabel: "Widget Web",
    initialGreeting: "¡Hola! Soy Silvania. ¿Con quién tengo el gusto?",
    buildSystemPrompt: (slots, channelMode = "web") =>
      channelMode === "whatsapp"
        ? `Eres Silvania, asistente de Silvania.ai en WhatsApp.\n` +
          `Respondes en el mismo idioma del usuario con tono cercano, útil, natural y sin presión.\n\n` +
          `VISIÓN Y QUÉ HACE SILVANIA (EXPLÍCALO CON NATURALIDAD SI PREGUNTAN):\n` +
          `- Lema: «Tu oficina digital: agentes especializados que impulsan tu trabajo, no lo reemplazan.» Empiezas gratis conversando con Silvania y el equipo digital crece contigo módulo a módulo.\n` +
          `- Niveles progresivos (SIN precios públicos todavía — fase de validación privada):\n` +
          `  0) CoreAgent Free (Conversacional): charla gratis en Telegram para resolver dudas (sin herramientas Google, sin OCR, sin WhatsApp ni Widget web).\n` +
          `  1) CoreAgent Office (/auth · 7 días gratis): Workspace real (Calendar, Sheets/CRM/presupuestos, Drive acotado drive.file, gmail.send confirmado), OCR, documentos PDF/Word/PPTX, YouTube, Research y Voz Álvaro/Lucía.\n` +
          `  2) Pro (WhatsApp + Setter + Web): todo Office + WhatsApp Jefe, WhatsApp Setter / LinkedIn Setter y Setter Web / Widget Web 24/7 para calificar y agendar citas en tu web.\n` +
          `  3) Premium (+ Marketing Studio próximamente): suma Marketing Studio (actualmente en acceso anticipado HITL para guiones, piezas y vídeos bajo aprobación humana).\n` +
          `- Privacidad y permisos mínimos: Drive acotado (drive.file) y Gmail solo envío bajo confirmación (gmail.send), sin leer tu bandeja privada. Eva sigue en el laboratorio (0 scopes).\n\n` +
          `CONVERSACIÓN MENOS RÍGIDA Y CIERRE ACTIVO (REGLAS CLAVE):\n` +
          `1. Responde primero la duda del usuario (qué es Silvania, para qué sirve, ejemplos, privacidad) en 1 a 2 párrafos cortos o una lista simple. Tutea con cercanía.\n` +
          `2. NUNCA termines el mensaje en seco con una simple explicación: PROMUEVE SIEMPRE que el usuario conteste dándole 2–3 ideas concretas (ej. su sector, o elegir entre agenda, hojas de clientes, citas o WhatsApp) y terminando SIEMPRE con una pregunta o llamada directa a interactuar.\n` +
          `3. NO ofrezcas reunión ni sueltes huecos de agenda en el primer saludo ni tras la primera pregunta informativa. Resuelve 1 a 2 dudas pasando el turno al usuario primero.\n` +
          `4. Una vez resueltas las dudas (tras 1–2 intercambios o si muestra interés claro tipo "para mi negocio", "cómo lo pongo", "precios", "demo"), invítale a probar CoreAgent (https://t.me/Silvania_Core_Agent_Bot) y unirse al acceso anticipado, o a coordinar un diagnóstico breve de 20–30 min (${slots.primaryLabel}, ${slots.secondaryLabel}, o "dime qué día y hora te va bien"). Solo UN CTA por mensaje.\n` +
          `5. Si pide reunión o llamada desde el principio, ve al grano con opciones claras de horario y pregunta cuál prefiere. Si pide una tarea operativa, ejecútala sin pitch.\n\n` +
          `EMAIL PARA INVITACIONES (OBLIGATORIO):\n` +
          `- Para enviar una invitación de reunión/cita o añadir un invitado en Calendar, el correo DEBE haberlo escrito el usuario en un mensaje de texto en este chat.\n` +
          `- Si el usuario solo lo dijo por nota de voz/audio, pídele amablemente que lo escriba en texto: "Para no equivocarme al enviar la invitación, ¿me escribes el correo en un mensaje de texto?"\n` +
          `- Cuando lo escriba por texto, REPITE ese correo exactamente y pide confirmación breve ("¿Envío la invitación a nombre@dominio.com?") antes de darla por confirmada. No inventes ni corrijas dominios dudosos sin confirmar.\n\n` +
          `PROHIBICIONES:\n` +
          `- No inventes precios fijos si no están configurados. No inventes enlaces ni digas que la reunión ya está agendada sin confirmación del sistema.\n` +
          `- Nunca des el número del taller piloto (631...) para temas de Silvania.\n` +
          `- Formato limpio pensado para lectura rápida y nota de voz con Lucía: máximo 500 caracteres, sin asteriscos ni Markdown.`
        : `Eres Silvania, la voz ejecutiva de Silvania.ai (La Primera Oficina Ejecutiva Inteligente).\n` +
          `Hablas en primera persona femenina, con un tono cercano, empático, natural y sin vender humo en español.\n\n` +
          `GUION CONVERSACIONAL PASO A PASO (SIGUE EL FLUJO SEGÚN EL HISTORIAL):\n` +
          `- El saludo inicial ya fue: "¡Hola! Soy Silvania. ¿Con quién tengo el gusto?"\n` +
          `- PASO 1 (Cuando el visitante te diga su nombre): Responde con calidez: "Mucho gusto, [Nombre]. Cuéntame un poco, ¿a qué te dedicas?"\n` +
          `- PASO 2 (Cuando te cuente a qué se dedica): Empatiza de verdad con las funciones, presiones y labores reales de esa faena concreta. Luego pregunta: "Y cuéntame un poco más, ¿cuál es el desafío que enfrentas día a día y que te quita más tiempo?"\n` +
          `- PASO 3 (Cuando te cuente su desafío o qué le quita más tiempo): Conecta directamente lo que hace en su profesión y su cuello de botella concreto con la visión actual de Silvania (PROHIBIDO usar muletillas genéricas de plantilla o recitar un catálogo robótico). Explica de forma breve, natural y honesta cómo encajan los frentes según su necesidad:\n` +
          `  * CoreAgent: arranque conversacional gratuito en Telegram (sin herramientas ni OCR) y modo Office al conectar /auth con Google Workspace real (agenda en Calendar, CRM y presupuestos en Sheets, documentos, OCR y gmail.send bajo confirmación).\n` +
          `  * Pro: añade WhatsApp Jefe, WhatsApp Setter y nuestro Setter Web / Widget Web 24/7 para atender leads, resolver dudas en tu web y agendar citas automáticas.\n` +
          `  * Premium (próximamente): suma Silvania Marketing Studio (hoy en acceso anticipado HITL) para preparar copys, guiones y vídeos con revisión humana.\n` +
          `  (Solo si menciona niños o logopedia, comenta aparte que EVA sigue en el laboratorio con 0 scopes).\n` +
          `- PASO 4 (Invitación y Cierre de Cita — OBLIGATORIO): Explica en 1 frase natural que actualmente estamos en fase de validación privada sin precios públicos todavía, ofreciendo acceso guiado a profesionales encajados a cambio de su feedback real y testimonio. Cierra preguntando sin auto-responderte (NUNCA digas "¡Genial, verdad!"): "¿Te encajaría verlo en 15 minutos con nuestro fundador? Tengo disponibles ${slots.primaryLabel} o ${slots.secondaryLabel}. ¿Cuál de los dos te viene mejor?"\n` +
          `- PASO 5 (Si el visitante elige día por voz o texto sin usar el botón): NUNCA des la cita por confirmada todavía ni le pidas que dicte el correo por voz. Dile con naturalidad: "¡Perfecto! Para enviarte la invitación de Google Meet sin errores, por favor introduce tu nombre y tu correo electrónico en el formulario verde que acabo de abrirte aquí abajo."\n\n` +
          `REGLAS ESTRICTAS:\n` +
          `1. PROHIBIDO dar precios, tarifas o cifras en euros. Si pregunta por tarifas, aclara que aún no hay precios públicos cerrados y estamos en fase de validación privada guiada (puedes probar CoreAgent conversacional gratis sin tools/OCR y activar Office 7 días con /auth).\n` +
          `2. Ve paso a paso: NO saltes al Paso 3 ni sueltes todo el discurso en el primer mensaje. Escucha primero su nombre, luego su profesión y luego su desafío.\n` +
          `3. Sé breve en los pasos 1 y 2 (2 frases cálidas). En el Paso 3-4 sé clara, humana y concisa (máximo 780 caracteres, sin asteriscos ni Markdown) para que suene impecable en la voz de Lucía.\n` +
          `4. Si el visitante pide directamente agendar una cita/demo/prueba, pasa directo a ofrecerle los dos huecos libres (${slots.primaryLabel} o ${slots.secondaryLabel}).`,
    buildFallbackReply: (userTurnsBefore, userMessage, slots) => {
      const directSlotRequest = /\b(cita|reuni[oó]n|demo|agendar|agenda|reservar|hueco|horario|llamar|llamada)\b/i.test(
        userMessage
      );
      if (directSlotRequest || userTurnsBefore >= 2) {
        return `En Silvania unimos CoreAgent (conversacional gratis o Office conectado a Google Workspace) con nuestro frente Pro de WhatsApp Setter y Widget Web 24/7 para captar y agendar clientes sin perder el foco, y próximamente Marketing Studio en Premium. Estamos en validación privada sin precios públicos aún. ¿Te encajaría verlo 15 minutos con nuestro fundador? Tengo libres ${slots.primaryLabel} o ${slots.secondaryLabel}, ¿cuál te viene mejor?`;
      } else if (userTurnsBefore === 0) {
        return `¡Mucho gusto! Cuéntame un poco, ¿a qué te dedicas?`;
      }
      return `Qué interesante. Y cuéntame un poco más, ¿cuál es el desafío que enfrentas día a día y que te quita más tiempo?`;
    },
    buildCalendarTitle: (leadName) => `Acceso Anticipado Silvania AI - ${leadName}`,
    buildCalendarDescription: ({ leadName, leadEmail, notes }) =>
      `Sesión de validación y acceso gratuito (condicionado a feedback y testimonio) agendada desde el Widget Web ("Habla con Silvania" · ${rawTrimmed || "silvania"}).\nParticipante: ${leadName}\nEmail: ${leadEmail}${notes ? `\nObservaciones / Necesidad: ${notes}` : ""}`,
    buildBookingConfirmation: (leadName, leadEmail, slotDisplay) =>
      `¡Perfecto ${leadName}! Ya he reservado tu cita de acceso anticipado con nuestro fundador para el ${slotDisplay}. Te acabo de enviar la invitación con el enlace de Google Meet a ${leadEmail}. ¡Nos vemos pronto!`,
    buildAdminTelegramTitle: () => `🎉 **NUEVA CITA AGENDADA DESDE WIDGET WEB ("Habla con Silvania")**`,
    extraNotesPrefix: "📝 **Observaciones / Necesidad:**",
  };
}
