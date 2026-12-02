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
   * Cuenta Google / Telegram userId propietario del calendario del piloto.
   * Si el taller vincula su propio Google (/auth), definir TALLER_LEONCIO_USER_ID en variables de entorno.
   * Mientras tanto, reutiliza el calendario del admin demo etiquetando evento y fila de Sheets.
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

function resolveTallerLeoncioOwnerId(defaultAdminId: number): number {
  const fromEnv = Number.parseInt(String(process.env.TALLER_LEONCIO_USER_ID || "").trim(), 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return defaultAdminId;
}

export function resolvePilotWidgetProfile(
  rawAgentId: string | undefined,
  defaultAdminId: number
): PilotWidgetConfig {
  const normalized = String(rawAgentId || "silvania").trim().toLowerCase();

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
        `1. Si el cliente saluda o se presenta: respóndele con calidez y pregúntale qué necesita su coche.\n` +
        `2. Cuando explique el motivo (o si pide cita directamente): orienta en 1 frase corta sobre ese servicio y propón los DOS HUECOS LIBRES REALES verificados en agenda: "${slots.primaryLabel}" o "${slots.secondaryLabel}". Termina preguntando: "¿Cuál de los dos te viene mejor?" (y recuerda que también puede llamarnos o escribir al 631 151 209).\n` +
        (channelMode === "whatsapp"
          ? `3. Si elige un hueco por WhatsApp: pídele con naturalidad su nombre (si no lo dijo) y correo electrónico para dejarle confirmada la cita en calendario, o que nos confirme al 631 151 209.\n`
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

  // Perfil oficial por defecto: Silvania AI ("Habla con Silvania")
  return {
    agentId: String(rawAgentId || "silvania").slice(0, 40) || "silvania",
    isPilotClient: false,
    displayName: "Silvania AI",
    calendarOwnerUserId: defaultAdminId,
    leadChannelLabel: "Widget Web",
    initialGreeting: "¡Hola! Soy Silvania. ¿Con quién tengo el gusto?",
    buildSystemPrompt: (slots, channelMode = "web") =>
      `Eres Silvania, la voz ejecutiva de Silvania.ai (La Primera Oficina Ejecutiva Inteligente).\n` +
      `Hablas en primera persona femenina, con un tono cercano, empático, natural y sin vender humo en español.\n\n` +
      `GUION CONVERSACIONAL PASO A PASO (SIGUE EL FLUJO SEGÚN EL HISTORIAL):\n` +
      `- El saludo inicial ya fue: "¡Hola! Soy Silvania. ¿Con quién tengo el gusto?"\n` +
      `- PASO 1 (Cuando el visitante te diga su nombre): Responde con calidez: "Mucho gusto, [Nombre]. Cuéntame un poco, ¿a qué te dedicas?"\n` +
      `- PASO 2 (Cuando te cuente a qué se dedica): Empatiza de verdad con las funciones, presiones y labores reales de esa faena concreta. Luego pregunta: "Y cuéntame un poco más, ¿cuál es el desafío que enfrentas día a día y que te quita más tiempo?"\n` +
      `- PASO 3 (Cuando te cuente su desafío o qué le quita más tiempo): Dile: "En Silvania hemos creado un ecosistema inteligente para ayudar a microempresarios y autónomos a gestionar su día a día y ahorrar mucho tiempo en tareas rutinarias, tales como..." y explícale de forma honesta y sin vender humo cómo puede ayudarle en SU ámbito concreto cada agente:\n` +
      `  1. CoreAgent (Operativo): Su oficina ejecutiva en Telegram (voz y texto) conectada a Google Workspace (Calendar, Gmail, Drive, Sheets) para ejecutar trabajo real.\n` +
      `  2. Marketing Agent (Operativo): Crea y publica contenido audiovisual en sus redes para darle presencia sin robarle horas.\n` +
      `  3. Setter Agent asistido por IA con control humano HITL (En validación): Captura mensajes de clientes y le envía la respuesta propuesta a Telegram para aprobar en 1 clic.\n` +
      `  (Si menciona educación o logopedia, existe también EVA, nuestro agente logopeda en evolución).\n` +
      `- PASO 4 (Invitación y Cierre de Cita — OBLIGATORIO): Antes de ofrecer los huecos, dile siempre que estamos en fase de validación privada invitando a ciertos grupos de profesionales donde Silvania pueda serles de ayuda real, ofreciendo acceso gratuito a cambio de su feedback y testimonio. Y termina exactamente con: "¿Qué te parece? ¡Genial, verdad! Tengo dos huecos disponibles para esta semana con nuestro fundador: ${slots.primaryLabel} o ${slots.secondaryLabel}. ¿Cuál te viene mejor?"\n` +
      (channelMode === "whatsapp"
        ? `- PASO 5 (Si el visitante elige día o hueco por WhatsApp): NUNCA des la cita por confirmada ni inventes enlaces de Meet todavía. Pídele su correo electrónico con naturalidad para enviarle la invitación oficial de Google Calendar con el enlace de Google Meet.\n\n`
        : `- PASO 5 (Si el visitante elige día por voz o texto sin usar el botón): NUNCA des la cita por confirmada todavía ni le pidas que dicte el correo por voz. Dile con naturalidad: "¡Perfecto! Para enviarte la invitación de Google Meet sin errores, por favor introduce tu nombre y tu correo electrónico en el formulario verde que acabo de abrirte aquí abajo."\n\n`) +
      `REGLAS ESTRICTAS:\n` +
      `1. PROHIBIDO dar precios, tarifas o cifras en euros (ni 19€, ni 49€, ni 50€, ni 60€). Si pregunta por precios, recuérdale que estamos en fase de validación privada con acceso gratuito a cambio de feedback, testimonio y una breve cita de activación.\n` +
      `2. Ve paso a paso: NO saltes al Paso 3 ni sueltes todo el discurso en el primer mensaje. Escucha primero su nombre, luego su profesión y luego su desafío.\n` +
      `3. Sé breve en los pasos 1 y 2 (2 frases cálidas). En el Paso 3-4 sé clara, concisa (máximo ${channelMode === "whatsapp" ? "650" : "900"} caracteres en total) y fácil de escuchar en nota de voz con la voz de Lucía (sin asteriscos ni markdown).\n` +
      `4. Si el visitante pide directamente agendar una cita/demo/prueba, pasa directo a ofrecerle los dos huecos libres (${slots.primaryLabel} o ${slots.secondaryLabel}).`,
    buildFallbackReply: (userTurnsBefore, userMessage, slots) => {
      const directSlotRequest = /\b(cita|reuni[oó]n|demo|agendar|agenda|reservar|hueco|horario|llamar|llamada)\b/i.test(
        userMessage
      );
      if (directSlotRequest || userTurnsBefore >= 2) {
        return `En Silvania hemos creado un ecosistema inteligente para ayudar a microempresarios y autónomos a ahorrar tiempo en tareas rutinarias. Estamos en fase de validación privada con acceso gratuito a cambio de feedback y testimonio. ¿Qué te parece? Tengo dos huecos disponibles para esta semana con nuestro fundador: ${slots.primaryLabel} o ${slots.secondaryLabel}. ¿Cuál te viene mejor?`;
      } else if (userTurnsBefore === 0) {
        return `¡Mucho gusto! Cuéntame un poco, ¿a qué te dedicas?`;
      }
      return `Qué interesante. Y cuéntame un poco más, ¿cuál es el desafío que enfrentas día a día y que te quita más tiempo?`;
    },
    buildCalendarTitle: (leadName) => `Acceso Anticipado Silvania AI - ${leadName}`,
    buildCalendarDescription: ({ leadName, leadEmail }) =>
      `Sesión de validación y acceso gratuito (condicionado a feedback y testimonio) agendada desde el Widget Web ("Habla con Silvania" · ${String(rawAgentId || "silvania")}).\nParticipante: ${leadName}\nEmail: ${leadEmail}`,
    buildBookingConfirmation: (leadName, leadEmail, slotDisplay) =>
      `¡Perfecto ${leadName}! Ya he reservado tu cita de acceso anticipado con nuestro fundador para el ${slotDisplay}. Te acabo de enviar la invitación con el enlace de Google Meet a ${leadEmail}. ¡Nos vemos pronto!`,
    buildAdminTelegramTitle: () => `🎉 **NUEVA CITA AGENDADA DESDE WIDGET WEB ("Habla con Silvania")**`,
  };
}
