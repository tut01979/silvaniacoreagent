/**
 * Servicio autónomo de LinkedIn P0 (vía Unipile):
 * - Lista invitaciones recibidas
 * - Clasifica perfiles A (pyme operativa con citas) / B (partner IA) / C (spam / resto / inmobiliario masivo)
 * - Acepta solo A (o B si includeB=true) respetando topes diarios y retardos anti-ban
 * - Envía primer mensaje sin precios (máx. 520 caracteres) solo tras aceptar o si ya es contacto
 * - Registra métricas diarias en SQLite (`linkedin_daily_actions`) y notifica resumen al admin en Telegram
 */
import { config } from "../config/config.js";
import { dbService } from "../database/db.js";
import { llmService } from "./llm.js";
import { notifyAdminTelegram } from "./security.js";
import { unipileService, type UnipileLinkedInInvitation } from "./unipileService.js";
import { leadsCrmService, type UpsertLeadCrmResult } from "./leadsCrm.js";

export type LinkedInProfileClass = "A" | "B" | "C";

export interface LinkedInProfileInput {
  invitationId?: string;
  providerId?: string;
  name: string;
  headline: string;
  profileUrl?: string;
  invitationText?: string;
}

export interface LinkedInClassificationResult {
  profileClass: LinkedInProfileClass;
  decision: "ACEPTAR" | "IGNORAR" | "SOLO_AGRADECER";
  reason: string;
  sectorHint: string;
  classifiedBy: "heuristic" | "llm";
}

export interface LinkedInAutoConfigView {
  enabled: boolean;
  maxAcceptPerDay: number;
  maxMessagePerDay: number;
  includeBDefault: boolean;
  minDelaySec: number;
  maxDelaySec: number;
  timezone: string;
  adminIds: number[];
}

export interface LinkedInUnipileAdapter {
  listLinkedInReceivedInvitations: typeof unipileService.listLinkedInReceivedInvitations;
  acceptLinkedInInvitation: typeof unipileService.acceptLinkedInInvitation;
  sendLinkedInDirectMessage: typeof unipileService.sendLinkedInDirectMessage;
  checkLinkedInRelationship: typeof unipileService.checkLinkedInRelationship;
}

export interface LinkedInAutoDeps {
  unipile?: LinkedInUnipileAdapter;
  db?: Pick<
    typeof dbService,
    "getLinkedInDailyCounts" | "incrementLinkedInDailyAction" | "logLinkedInAction"
  >;
  getConfig?: () => LinkedInAutoConfigView;
  notifier?: (msg: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  classifyWithLlm?: (profile: LinkedInProfileInput) => Promise<LinkedInClassificationResult | null>;
  leadsCrm?: Pick<typeof leadsCrmService, "upsertLeadRow">;
}

interface CachedInvitationMeta {
  invitationId: string;
  providerId: string;
  sharedSecret?: string;
  name: string;
  headline: string;
  profileUrl?: string;
  cachedAt: number;
}

const invitationCacheByUser = new Map<number, Map<string, CachedInvitationMeta>>();
const acceptedProvidersByUser = new Map<number, Set<string>>();

function getDefaultConfig(): LinkedInAutoConfigView {
  return {
    enabled: config.linkedinAuto.enabled,
    maxAcceptPerDay: config.linkedinAuto.maxAcceptPerDay,
    maxMessagePerDay: config.linkedinAuto.maxMessagePerDay,
    includeBDefault: config.linkedinAuto.includeBDefault,
    minDelaySec: config.linkedinAuto.minDelaySec,
    maxDelaySec: config.linkedinAuto.maxDelaySec,
    timezone: config.linkedinAuto.timezone,
    adminIds: config.marketing?.adminIds || [1572946817],
  };
}

export function getLinkedInDateKey(timezone: string = "Europe/Madrid", dateObj: Date = new Date()): string {
  try {
    return dateObj.toLocaleDateString("en-CA", { timeZone: timezone });
  } catch {
    return dateObj.toISOString().slice(0, 10);
  }
}

function normalizeForMatch(raw: string): string {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function detectPriceLeak(text: string): boolean {
  return /\b\d+(?:[.,]\d+)?\s*(?:€|eur|euros|usd|\$)\b/i.test(text) || /(?:€|\$)\s*\d+/i.test(text);
}

/**
 * Clasificación heurística determinista en clases A / B / C según reglas de negocio de Silvania.
 */
export function classifyLinkedInProfileHeuristic(
  profile: LinkedInProfileInput
): LinkedInClassificationResult & { ambiguous: boolean } {
  const combined = normalizeForMatch(`${profile.name} ${profile.headline} ${profile.invitationText || ""}`);

  // 1. Señales claras de C (spam, crypto, MLM, frío genérico o inmobiliario individual masivo)
  const hardSpamRegex =
    /\b(crypto|cripto|forex|trading|nft|onlyfans|network marketing|mlm|multinivel|bitcoin|cold email|lead gen agency|seguidores|crecimiento en instagram|appointment setter junior|estudiante|student|looking for a job|open to work|buscando empleo)\b/i;
  if (hardSpamRegex.test(combined)) {
    return {
      profileClass: "C",
      decision: "IGNORAR",
      reason: "Perfil fuera de ICP o prospección genérica/empleo/cripto.",
      sectorHint: "descartado",
      classifiedBy: "heuristic",
      ambiguous: false,
    };
  }

  // Regla inmobiliaria explícita: priorizar solo agencias con equipo/oficina y dirección; excluir agentes individuales masivos
  const isRealEstate =
    /\b(inmobiliari[oa]|real estate|realtor|propiedades|bienes raices|finca|hipoteca|iad|remax|century ?21|tecnocasa|keller williams|engel)\b/i.test(
      combined
    );
  const ownerRoleRegex =
    /\b(duen[oa]|gerente|ceo|fundador[a]?|co-?founder|founder|director[a]?|propietari[oa]|administrador[a]?|jefe de taller|responsable|soci[oa]|managing)\b/i;
  const hasRealEstateAgencyTeam =
    (/\b(agencia inmobiliaria|equipo inmobiliario|oficina|equipo|sucursales|grupo inmobiliario)\b/i.test(combined) ||
      (/\binmobiliari[oa]\b/i.test(combined) && /\b(agencia|equipo|oficina|sucursal)\b/i.test(combined))) &&
    ownerRoleRegex.test(combined);

  if (isRealEstate && !hasRealEstateAgencyTeam) {
    return {
      profileClass: "C",
      decision: "IGNORAR",
      reason: "Inmobiliario individual o red masiva sin estructura de agencia con equipo/oficina.",
      sectorHint: "inmobiliario_masivo",
      classifiedBy: "heuristic",
      ambiguous: false,
    };
  }

  // 2. Clase A: PyME operativa con citas o agencia con equipo
  const sectorMatchers: Array<{ hint: string; re: RegExp }> = [
    { hint: "taller", re: /\b(taller|mecanico|mecanica|automocion|carroceria|chapa y pintura|neumaticos|concesionario)\b/i },
    { hint: "clinica_dental", re: /\b(clinica dental|odontolog|dentista|implantolog|ortodoncia)\b/i },
    { hint: "estetica", re: /\b(estetica|medicina estetica|belleza|depilacion|peluqueria|spa|salon de belleza|unas|cosmetolog)\b/i },
    { hint: "reformas", re: /\b(reforma|reformas|construccion|interiorismo|arquitect|fontaner|electricista|climatizacion|carpinter)\b/i },
    { hint: "salud_psicologia", re: /\b(psicolog|fisioterap|clinica|podolog|nutricion|veterinar|centro medico|salud|terapia)\b/i },
    { hint: "asesoria", re: /\b(asesoria|gestoria|abogad|despacho|consultor fiscal|contable|notaria)\b/i },
    { hint: "agencia_equipo", re: /\b(agencia|estudio|empresa de servicios)\b/i },
  ];

  for (const s of sectorMatchers) {
    if (s.re.test(combined)) {
      if (s.hint === "agencia_equipo") {
        const hasTeamOrLeader = /\b(equipo|oficina|empleados|personas)\b/i.test(combined) || ownerRoleRegex.test(combined);
        if (!hasTeamOrLeader) continue;
      }
      return {
        profileClass: "A",
        decision: "ACEPTAR",
        reason: `PyME operativa o dirección con agenda/citas (${s.hint.replace("_", " ")}).`,
        sectorHint: s.hint,
        classifiedBy: "heuristic",
        ambiguous: false,
      };
    }
  }

  if (hasRealEstateAgencyTeam) {
    return {
      profileClass: "A",
      decision: "ACEPTAR",
      reason: "Dirección de agencia inmobiliaria con equipo/oficina operativa.",
      sectorHint: "agencia_inmobiliaria",
      classifiedBy: "heuristic",
      ambiguous: false,
    };
  }

  // 3. Clase B: Partner IA / automatización / productividad B2B
  const partnerAiRegex =
    /\b(inteligencia artificial|ai|ia|automatizacion|automation|n8n|make|zapier|productividad|transformacion digital|no-code|nocode|agencia ia|integrador crm|saas b2b|consultor tecnologico|llm|agentes ia)\b/i;
  if (partnerAiRegex.test(combined)) {
    return {
      profileClass: "B",
      decision: "SOLO_AGRADECER",
      reason: "Perfil partner de IA, automatización o productividad B2B.",
      sectorHint: "partner_ia",
      classifiedBy: "heuristic",
      ambiguous: false,
    };
  }

  // Pymes generales con cargo directivo pero sin sector explícito -> candidato ambiguo para LLM corto o C conservador
  if (ownerRoleRegex.test(combined) && /\b(servicios|comercio|local|negocio|pyme|empresa|academia|hosteleria|hotel|restaurante)\b/i.test(combined)) {
    return {
      profileClass: "A",
      decision: "ACEPTAR",
      reason: "Gerencia de pyme o negocio de servicios operativo.",
      sectorHint: "pyme_servicios",
      classifiedBy: "heuristic",
      ambiguous: false,
    };
  }

  const isShortOrUnclear = combined.length > 5 && /\b(ceo|director|founder|consultor|manager)\b/i.test(combined);
  return {
    profileClass: "C",
    decision: "IGNORAR",
    reason: "No encaja claramente en pyme operativa con citas (A) ni partner IA (B).",
    sectorHint: "otros",
    classifiedBy: "heuristic",
    ambiguous: isShortOrUnclear,
  };
}

/**
 * Redacta el primer mensaje sin precios (máx. 520 caracteres), en tono fundador.
 */
export function buildLinkedInFirstMessage(
  profile: { name?: string; headline?: string },
  classification: { profileClass: LinkedInProfileClass; sectorHint?: string }
): string {
  const firstNameRaw = String(profile.name || "").trim().split(/\s+/)[0] || "";
  const firstName = firstNameRaw && !/profesional/i.test(firstNameRaw) ? firstNameRaw : "";
  const greet = firstName ? `¡Hola ${firstName}!` : "¡Hola!";

  let msg = "";
  if (classification.profileClass === "B") {
    msg =
      `${greet} Gracias por conectar. Estoy desarrollando Silvania: una oficina digital para pymes con Google Calendar, Sheets, Drive acotado y recepción por WhatsApp. ` +
      `Siempre suma intercambiar visión con perfiles de IA y automatización. Estamos en acceso anticipado sin tarifas cerradas aún; si te apetece ver la demo o comentar sinergias en 10 min, encantado de charlar.`;
  } else {
    const demoMap: Record<string, string> = {
      taller: "https://silvania.ai/demo/taller",
      clinica_dental: "https://silvania.ai/demo/clinica-dental",
      estetica: "https://silvania.ai/demo/estetica",
      reformas: "https://silvania.ai/demo/reformas",
    };
    const demoUrl = (classification.sectorHint && demoMap[classification.sectorHint]) || "https://silvania.ai/demos";
    const sectorPhrase =
      classification.sectorHint === "taller"
        ? "talleres"
        : classification.sectorHint === "clinica_dental"
          ? "clínicas dentales"
          : classification.sectorHint === "estetica"
            ? "centros de estética"
            : classification.sectorHint === "reformas"
              ? "empresas de reformas"
              : "negocios con citas y clientes";

    msg =
      `${greet} Gracias por conectar. Lidero Silvania: una oficina digital para ${sectorPhrase} que atiende por WhatsApp/Web, agenda en tu Google Calendar y ordena leads en Sheets con permisos mínimos. ` +
      `Estamos en acceso anticipado (sin compromiso ni cuotas cerradas aún): puedes ver la demo en ${demoUrl} o probarlo 7 días. Si te cuadra una demo rápida de 10 min, dime.`;
  }

  return msg.length <= 520 ? msg : msg.slice(0, 517).trimEnd() + "...";
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultLlmClassify(profile: LinkedInProfileInput): Promise<LinkedInClassificationResult | null> {
  if (!config.llm.openRouterKey && !config.llm.groqKey) return null;
  try {
    const prompt =
      `Clasifica este perfil de LinkedIn en exactamente UNA clase: A, B o C.\n` +
      `Reglas:\n` +
      `- A: dueño/gerente/director de pyme operativa con citas (taller, clínica dental/estética, reformas, psicología, asesoría, agencia con equipo).\n` +
      `- B: partner/consultor/agencia de IA, automatización o productividad B2B.\n` +
      `- C: resto, spam, crypto, estudiante, empleo o agente inmobiliario individual sin equipo.\n` +
      `Perfil: "${profile.name}" | Headline: "${profile.headline}" | Nota: "${profile.invitationText || ""}"\n` +
      `Responde SOLO JSON válido: {"class":"A"|"B"|"C","reason":"1 frase corta","sectorHint":"texto_corto"}`;
    const msg = await llmService.chatSimple([{ role: "user", content: prompt }]);
    const raw = String(msg?.content || "")
      .replace(/^```json\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    const parsed = JSON.parse(raw);
    const cls = String(parsed?.class || "").toUpperCase();
    if (cls === "A" || cls === "B" || cls === "C") {
      return {
        profileClass: cls,
        decision: cls === "A" ? "ACEPTAR" : cls === "B" ? "SOLO_AGRADECER" : "IGNORAR",
        reason: String(parsed?.reason || "Clasificado por modelo."),
        sectorHint: String(parsed?.sectorHint || "general"),
        classifiedBy: "llm",
      };
    }
  } catch {}
  return null;
}

export function createLinkedInAutoService(deps: LinkedInAutoDeps = {}) {
  const unipile: LinkedInUnipileAdapter = deps.unipile || unipileService;
  const db = deps.db || dbService;
  const getCfg = deps.getConfig || getDefaultConfig;
  const notifier = deps.notifier || notifyAdminTelegram;
  const sleep = deps.sleep || defaultSleep;
  const llmClassify = deps.classifyWithLlm || defaultLlmClassify;
  const leadsCrm = deps.leadsCrm || leadsCrmService;

  function checkAccess(userId?: number): { ok: true; cfg: LinkedInAutoConfigView; uid: number } | { ok: false; error: string } {
    const cfg = getCfg();
    const uid = Number(userId || 0);
    if (!uid || !cfg.adminIds.includes(uid)) {
      return {
        ok: false,
        error: "⛔ Acceso denegado: la gestión autónoma de LinkedIn está restringida exclusivamente a MARKETING_ADMIN_IDS.",
      };
    }
    if (!cfg.enabled) {
      return {
        ok: false,
        error:
          "⏸️ LinkedIn autónomo está desactivado (`LINKEDIN_AUTO_ENABLED=false`). Para activarlo, configura `LINKEDIN_AUTO_ENABLED=true` en las variables de entorno.",
      };
    }
    return { ok: true, cfg, uid };
  }

  function cacheInvitations(uid: number, list: UnipileLinkedInInvitation[]): void {
    let userMap = invitationCacheByUser.get(uid);
    if (!userMap) {
      userMap = new Map();
      invitationCacheByUser.set(uid, userMap);
    }
    for (const inv of list) {
      userMap.set(inv.invitationId, {
        invitationId: inv.invitationId,
        providerId: inv.providerId,
        sharedSecret: inv.sharedSecret,
        name: inv.name,
        headline: inv.headline,
        profileUrl: inv.profileUrl,
        cachedAt: Date.now(),
      });
    }
  }

  function recordAcceptedProvider(uid: number, providerId: string): void {
    if (!providerId) return;
    let set = acceptedProvidersByUser.get(uid);
    if (!set) {
      set = new Set();
      acceptedProvidersByUser.set(uid, set);
    }
    set.add(providerId);
  }

  async function listInvitations(opts: { userId?: number; limit?: number; cursor?: string }) {
    const gate = checkAccess(opts.userId);
    if (!gate.ok) {
      return { ok: false, invitations: [] as UnipileLinkedInInvitation[], error: gate.error };
    }
    const res = await unipile.listLinkedInReceivedInvitations({
      userId: gate.uid,
      limit: opts.limit || 20,
      cursor: opts.cursor,
    });
    if (!res.ok) {
      db.logLinkedInAction({
        date: getLinkedInDateKey(gate.cfg.timezone),
        userId: gate.uid,
        targetId: "list_invitations",
        actionType: "list",
        result: res.stopped ? "stopped" : "error",
        detail: res.error,
      });
      return res;
    }
    cacheInvitations(gate.uid, res.invitations);
    db.logLinkedInAction({
      date: getLinkedInDateKey(gate.cfg.timezone),
      userId: gate.uid,
      targetId: "list_invitations",
      actionType: "list",
      result: "ok",
      detail: `${res.invitations.length} invitaciones recibidas`,
    });
    return res;
  }

  async function classifyProfile(
    profile: LinkedInProfileInput,
    opts?: { useLlm?: boolean }
  ): Promise<LinkedInClassificationResult> {
    const h = classifyLinkedInProfileHeuristic(profile);
    if (h.ambiguous && opts?.useLlm !== false) {
      const llmRes = await llmClassify(profile);
      if (llmRes) return llmRes;
    }
    return {
      profileClass: h.profileClass,
      decision: h.decision,
      reason: h.reason,
      sectorHint: h.sectorHint,
      classifiedBy: h.classifiedBy,
    };
  }

  async function acceptInvitation(opts: {
    userId?: number;
    invitationId: string;
    includeB?: boolean;
    name?: string;
    headline?: string;
    sharedSecret?: string;
    providerId?: string;
    invitationText?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    stopped?: boolean;
    profileClass?: LinkedInProfileClass;
    providerId?: string;
    dailyCounts?: { date: string; accepts: number; messages: number };
  }> {
    const gate = checkAccess(opts.userId);
    if (!gate.ok) return { ok: false, error: gate.error };

    const dayKey = getLinkedInDateKey(gate.cfg.timezone);
    const counts = db.getLinkedInDailyCounts(dayKey);
    if (counts.accepts >= gate.cfg.maxAcceptPerDay) {
      return {
        ok: false,
        error: `🛡️ Tope diario de aceptaciones alcanzado (${counts.accepts}/${gate.cfg.maxAcceptPerDay}) para ${dayKey}.`,
        dailyCounts: counts,
      };
    }

    let cached = invitationCacheByUser.get(gate.uid)?.get(opts.invitationId);
    if (!cached && (!opts.headline || !opts.sharedSecret || !opts.providerId)) {
      const listed = await unipile.listLinkedInReceivedInvitations({ userId: gate.uid, limit: 50 });
      if (!listed.ok) {
        return { ok: false, stopped: listed.stopped, error: listed.error };
      }
      cacheInvitations(gate.uid, listed.invitations);
      cached = invitationCacheByUser.get(gate.uid)?.get(opts.invitationId);
    }

    const name = opts.name || cached?.name || "Profesional LinkedIn";
    const headline = opts.headline || cached?.headline || "";
    const providerId = opts.providerId || cached?.providerId || "";
    const sharedSecret = opts.sharedSecret || cached?.sharedSecret;
    const includeB = opts.includeB ?? gate.cfg.includeBDefault;

    const classification = await classifyProfile({
      invitationId: opts.invitationId,
      providerId,
      name,
      headline,
      invitationText: opts.invitationText,
    });

    if (classification.profileClass === "C") {
      db.logLinkedInAction({
        date: dayKey,
        userId: gate.uid,
        targetId: opts.invitationId,
        actionType: "accept",
        profileClass: "C",
        result: "rejected_class_c",
        detail: `${name} | ${classification.reason}`,
      });
      return {
        ok: false,
        profileClass: "C",
        error: `⛔ Invitación ${opts.invitationId} (${name}) rechazada por regla de negocio: perfil clase C (${classification.reason}). Nunca se aceptan perfiles C.`,
      };
    }

    if (classification.profileClass === "B" && !includeB) {
      db.logLinkedInAction({
        date: dayKey,
        userId: gate.uid,
        targetId: opts.invitationId,
        actionType: "accept",
        profileClass: "B",
        result: "skipped_class_b",
        detail: `${name} (includeB=false)`,
      });
      return {
        ok: false,
        profileClass: "B",
        error: `ℹ️ Invitación ${opts.invitationId} (${name}) es clase B (partner IA) y includeB=false.`,
      };
    }

    const accRes = await unipile.acceptLinkedInInvitation({
      invitationId: opts.invitationId,
      sharedSecret,
      userId: gate.uid,
    });

    if (!accRes.ok) {
      db.logLinkedInAction({
        date: dayKey,
        userId: gate.uid,
        targetId: opts.invitationId,
        actionType: "accept",
        profileClass: classification.profileClass,
        result: accRes.stopped ? "stopped" : "error",
        detail: accRes.error,
      });
      return {
        ok: false,
        stopped: accRes.stopped,
        profileClass: classification.profileClass,
        error: accRes.error || "Error aceptando invitación en Unipile.",
      };
    }

    const updated = db.incrementLinkedInDailyAction(dayKey, "accept", 1);
    if (providerId) recordAcceptedProvider(gate.uid, providerId);
    db.logLinkedInAction({
      date: dayKey,
      userId: gate.uid,
      targetId: opts.invitationId,
      actionType: "accept",
      profileClass: classification.profileClass,
      result: "ok",
      detail: `${name} (${providerId || "sin_provider_id"})`,
    });

    return {
      ok: true,
      profileClass: classification.profileClass,
      providerId,
      dailyCounts: updated,
    };
  }

  async function sendMessage(opts: {
    userId?: number;
    profileId: string;
    text?: string;
    name?: string;
    headline?: string;
    profileClass?: LinkedInProfileClass;
    sectorHint?: string;
    acceptedInSameBatch?: boolean;
  }): Promise<{
    ok: boolean;
    error?: string;
    stopped?: boolean;
    chatId?: string;
    sentText?: string;
    dailyCounts?: { date: string; accepts: number; messages: number };
  }> {
    const gate = checkAccess(opts.userId);
    if (!gate.ok) return { ok: false, error: gate.error };

    const cleanProfileId = String(opts.profileId || "").trim();
    if (!cleanProfileId) {
      return { ok: false, error: "Falta profileId para enviar el mensaje en LinkedIn." };
    }

    const dayKey = getLinkedInDateKey(gate.cfg.timezone);
    const counts = db.getLinkedInDailyCounts(dayKey);
    if (counts.messages >= gate.cfg.maxMessagePerDay) {
      return {
        ok: false,
        error: `🛡️ Tope diario de mensajes alcanzado (${counts.messages}/${gate.cfg.maxMessagePerDay}) para ${dayKey}.`,
        dailyCounts: counts,
      };
    }

    const wasAcceptedHere =
      opts.acceptedInSameBatch === true ||
      Boolean(acceptedProvidersByUser.get(gate.uid)?.has(cleanProfileId));

    if (!wasAcceptedHere) {
      const rel = await unipile.checkLinkedInRelationship({
        profileId: cleanProfileId,
        userId: gate.uid,
      });
      if (!rel.ok) {
        return {
          ok: false,
          stopped: rel.stopped,
          error: rel.error || `❌ No se pudo comprobar si ${cleanProfileId} ya es contacto antes de escribir.`,
        };
      }
      if (!rel.isContact) {
        db.logLinkedInAction({
          date: dayKey,
          userId: gate.uid,
          targetId: cleanProfileId,
          actionType: "message",
          result: "blocked_not_contact",
          detail: `network=${rel.networkDistance || "desconocido"}`,
        });
        return {
          ok: false,
          error: `⛔ Mensaje bloqueado: ${cleanProfileId} aún no es contacto de 1er grado ni fue aceptado en esta tanda.`,
        };
      }
    }

    let messageText = String(opts.text || "").trim();
    if (!messageText) {
      const cls =
        opts.profileClass ||
        (opts.headline ? (await classifyProfile({ name: opts.name || "", headline: opts.headline })).profileClass : "A");
      messageText = buildLinkedInFirstMessage(
        { name: opts.name, headline: opts.headline },
        { profileClass: cls, sectorHint: opts.sectorHint }
      );
    }

    if (detectPriceLeak(messageText)) {
      return {
        ok: false,
        error: "⛔ Mensaje bloqueado por regla 'sin precios': elimina cifras en €/$ antes de enviarlo por LinkedIn.",
      };
    }

    if (messageText.length > 520) {
      messageText = messageText.slice(0, 517).trimEnd() + "...";
    }

    const sendRes = await unipile.sendLinkedInDirectMessage({
      providerId: cleanProfileId,
      text: messageText,
      userId: gate.uid,
    });

    if (!sendRes.ok) {
      db.logLinkedInAction({
        date: dayKey,
        userId: gate.uid,
        targetId: cleanProfileId,
        actionType: "message",
        profileClass: opts.profileClass,
        result: sendRes.stopped ? "stopped" : "error",
        detail: sendRes.error,
      });
      return {
        ok: false,
        stopped: sendRes.stopped,
        error: sendRes.error || "Error enviando mensaje en Unipile.",
      };
    }

    const updated = db.incrementLinkedInDailyAction(dayKey, "message", 1);
    db.logLinkedInAction({
      date: dayKey,
      userId: gate.uid,
      targetId: cleanProfileId,
      actionType: "message",
      profileClass: opts.profileClass,
      result: "ok",
      detail: `chat=${sendRes.chatId || "-"}`,
    });

    const crmRes: UpsertLeadCrmResult = await leadsCrm.upsertLeadRow(gate.uid, {
      nombre: opts.name || cleanProfileId,
      canal: "LinkedIn",
      tipo: opts.profileClass || "A",
      empresaHeadline: opts.headline || "",
      estado: opts.profileClass === "B" ? "partner" : "demo_propuesta",
      proximoPaso: "Esperar respuesta primer mensaje LinkedIn",
      notas: "Primer mensaje LinkedIn enviado",
      linkOrContact: cleanProfileId,
    }).catch((err: any) => ({ ok: false, error: err?.message || String(err) }));

    return {
      ok: true,
      chatId: sendRes.chatId,
      sentText: messageText,
      dailyCounts: updated,
      ...(crmRes.ok ? { crmRowNumber: crmRes.rowNumber, crmLink: crmRes.sheetLink } : { crmError: crmRes.error }),
    };
  }

  async function runInviteBatch(opts: {
    userId?: number;
    maxAccept?: number;
    maxMessage?: number;
    includeB?: boolean;
    notifyAdmin?: boolean;
  }): Promise<{
    ok: boolean;
    stopped?: boolean;
    error?: string;
    date: string;
    accepted: Array<{ invitationId: string; name: string; profileClass: LinkedInProfileClass; providerId: string }>;
    messaged: Array<{ providerId: string; name: string; chatId?: string }>;
    ignoredC: Array<{ invitationId: string; name: string; reason: string }>;
    skippedB: Array<{ invitationId: string; name: string }>;
    errors: string[];
    dailyCounts: { date: string; accepts: number; messages: number };
    capReached: boolean;
    summaryText: string;
  }> {
    const gate = checkAccess(opts.userId);
    const cfg = getCfg();
    const dayKey = getLinkedInDateKey(cfg.timezone);
    const currentCounts = db.getLinkedInDailyCounts(dayKey);

    if (!gate.ok) {
      return {
        ok: false,
        error: gate.error,
        date: dayKey,
        accepted: [],
        messaged: [],
        ignoredC: [],
        skippedB: [],
        errors: [gate.error],
        dailyCounts: currentCounts,
        capReached: false,
        summaryText: gate.error,
      };
    }

    const includeB = opts.includeB ?? cfg.includeBDefault;
    const hardAcceptCap = Math.min(Math.max(0, opts.maxAccept ?? cfg.maxAcceptPerDay), cfg.maxAcceptPerDay);
    const hardMessageCap = Math.min(Math.max(0, opts.maxMessage ?? cfg.maxMessagePerDay), cfg.maxMessagePerDay);

    // Topes totales del día: nunca superar ni lo pendiente del día ni el máximo pedido en esta tanda
    let remainingAcceptBudget = Math.max(0, Math.min(hardAcceptCap, cfg.maxAcceptPerDay - currentCounts.accepts));
    let remainingMessageBudget = Math.max(0, Math.min(hardMessageCap, cfg.maxMessagePerDay - currentCounts.messages));

    if (remainingAcceptBudget === 0 && remainingMessageBudget === 0) {
      const msg = `🛡️ **Tope diario LinkedIn ya alcanzado (${dayKey})**\n• Aceptaciones hoy: ${currentCounts.accepts}/${cfg.maxAcceptPerDay}\n• Mensajes hoy: ${currentCounts.messages}/${cfg.maxMessagePerDay}\nSe detiene la tanda para proteger la cuenta.`;
      if (opts.notifyAdmin !== false) await notifier(msg);
      return {
        ok: true,
        date: dayKey,
        accepted: [],
        messaged: [],
        ignoredC: [],
        skippedB: [],
        errors: [],
        dailyCounts: currentCounts,
        capReached: true,
        summaryText: msg,
      };
    }

    const listRes = await listInvitations({ userId: gate.uid, limit: 30 });
    if (!listRes.ok) {
      const errSummary =
        `⚠️ **Error ejecutando lote LinkedIn (${dayKey})**\n` +
        `${listRes.error || "Fallo consultando Unipile"}\n` +
        `• Contadores actuales: Aceptadas ${currentCounts.accepts}/${cfg.maxAcceptPerDay} · Mensajes ${currentCounts.messages}/${cfg.maxMessagePerDay}`;
      if (opts.notifyAdmin !== false) await notifier(errSummary);
      return {
        ok: false,
        stopped: listRes.stopped,
        error: listRes.error,
        date: dayKey,
        accepted: [],
        messaged: [],
        ignoredC: [],
        skippedB: [],
        errors: [listRes.error || "Error Unipile"],
        dailyCounts: currentCounts,
        capReached: false,
        summaryText: errSummary,
      };
    }

    const accepted: Array<{ invitationId: string; name: string; profileClass: LinkedInProfileClass; providerId: string }> = [];
    const messaged: Array<{ providerId: string; name: string; chatId?: string }> = [];
    const ignoredC: Array<{ invitationId: string; name: string; reason: string }> = [];
    const skippedB: Array<{ invitationId: string; name: string }> = [];
    const errors: string[] = [];
    let crmUpdatedCount = 0;
    let crmLastLink: string | undefined;
    const crmErrors: string[] = [];
    let stopped = false;
    let capReached = false;
    let actionsDoneCount = 0;

    const waitAntiBan = async () => {
      if (actionsDoneCount === 0) return;
      const minMs = Math.max(0, cfg.minDelaySec) * 1000;
      const maxMs = Math.max(minMs, cfg.maxDelaySec * 1000);
      if (maxMs <= 0) return;
      const waitMs = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
      await sleep(waitMs);
    };

    for (const inv of listRes.invitations) {
      const cls = await classifyProfile({
        invitationId: inv.invitationId,
        providerId: inv.providerId,
        name: inv.name,
        headline: inv.headline,
        profileUrl: inv.profileUrl,
        invitationText: inv.invitationText,
      });

      if (cls.profileClass === "C") {
        ignoredC.push({ invitationId: inv.invitationId, name: inv.name, reason: cls.reason });
        db.logLinkedInAction({
          date: dayKey,
          userId: gate.uid,
          targetId: inv.invitationId,
          actionType: "classify",
          profileClass: "C",
          result: "ignored",
          detail: `${inv.name} | ${cls.reason}`,
        });
        continue;
      }

      if (cls.profileClass === "B" && !includeB) {
        skippedB.push({ invitationId: inv.invitationId, name: inv.name });
        db.logLinkedInAction({
          date: dayKey,
          userId: gate.uid,
          targetId: inv.invitationId,
          actionType: "classify",
          profileClass: "B",
          result: "skipped_include_b_false",
          detail: inv.name,
        });
        continue;
      }

      if (remainingAcceptBudget <= 0) {
        capReached = true;
        break;
      }

      await waitAntiBan();
      actionsDoneCount++;

      const accRes = await unipile.acceptLinkedInInvitation({
        invitationId: inv.invitationId,
        sharedSecret: inv.sharedSecret,
        userId: gate.uid,
      });

      if (!accRes.ok) {
        const msgErr = accRes.error || `Error aceptando ${inv.invitationId}`;
        errors.push(msgErr);
        db.logLinkedInAction({
          date: dayKey,
          userId: gate.uid,
          targetId: inv.invitationId,
          actionType: "accept",
          profileClass: cls.profileClass,
          result: accRes.stopped ? "stopped" : "error",
          detail: msgErr,
        });
        if (accRes.stopped) {
          stopped = true;
          break;
        }
        continue;
      }

      db.incrementLinkedInDailyAction(dayKey, "accept", 1);
      remainingAcceptBudget--;
      if (inv.providerId) recordAcceptedProvider(gate.uid, inv.providerId);
      accepted.push({
        invitationId: inv.invitationId,
        name: inv.name,
        profileClass: cls.profileClass,
        providerId: inv.providerId,
      });
      db.logLinkedInAction({
        date: dayKey,
        userId: gate.uid,
        targetId: inv.invitationId,
        actionType: "accept",
        profileClass: cls.profileClass,
        result: "ok",
        detail: `${inv.name} (${inv.providerId})`,
      });

      if (remainingMessageBudget > 0 && inv.providerId) {
        await waitAntiBan();
        actionsDoneCount++;

        const firstMsg = buildLinkedInFirstMessage(
          { name: inv.name, headline: inv.headline },
          cls
        );
        const msgRes = await unipile.sendLinkedInDirectMessage({
          providerId: inv.providerId,
          text: firstMsg,
          userId: gate.uid,
        });

        if (msgRes.ok) {
          db.incrementLinkedInDailyAction(dayKey, "message", 1);
          remainingMessageBudget--;
          messaged.push({ providerId: inv.providerId, name: inv.name, chatId: msgRes.chatId });
          db.logLinkedInAction({
            date: dayKey,
            userId: gate.uid,
            targetId: inv.providerId,
            actionType: "message",
            profileClass: cls.profileClass,
            result: "ok",
            detail: `${inv.name} | chat=${msgRes.chatId || "-"}`,
          });

          const crmRes = await leadsCrm.upsertLeadRow(gate.uid, {
            nombre: inv.name,
            canal: "LinkedIn",
            tipo: cls.profileClass,
            empresaHeadline: inv.headline,
            estado: cls.profileClass === "B" ? "partner" : "demo_propuesta",
            proximoPaso: "Esperar respuesta primer mensaje",
            notas: "Invitación aceptada y primer mensaje enviado sin precios",
            linkOrContact: inv.profileUrl || inv.providerId,
          }).catch((err: any): UpsertLeadCrmResult => ({ ok: false, error: err?.message || String(err) }));
          if (crmRes.ok) {
            crmUpdatedCount++;
            if (crmRes.sheetLink) crmLastLink = crmRes.sheetLink;
          } else if (crmRes.error) {
            crmErrors.push(`${inv.name}: ${crmRes.error}`);
          }
        } else {
          const msgErr = msgRes.error || `Error enviando mensaje a ${inv.name}`;
          errors.push(msgErr);
          db.logLinkedInAction({
            date: dayKey,
            userId: gate.uid,
            targetId: inv.providerId,
            actionType: "message",
            profileClass: cls.profileClass,
            result: msgRes.stopped ? "stopped" : "error",
            detail: msgErr,
          });
          if (msgRes.stopped) {
            stopped = true;
            break;
          }
        }
      }
    }

    const finalCounts = db.getLinkedInDailyCounts(dayKey);
    if (finalCounts.accepts >= cfg.maxAcceptPerDay && listRes.invitations.length > accepted.length + ignoredC.length + skippedB.length) {
      capReached = true;
    }

    const lines = [
      `💼 **Resumen Lote LinkedIn (${dayKey})**${stopped ? " · ⚠️ DETENIDO (LinkedIn STOPPED)" : ""}`,
      `• Invitaciones revisadas: ${listRes.invitations.length}`,
      `• ✅ Aceptadas (A${includeB ? "/B" : ""}): ${accepted.length}${accepted.length > 0 ? ` (${accepted.map(a => `${a.name} [${a.profileClass}]`).join(", ")})` : ""}`,
      `• 💬 Primer mensaje enviado (sin precios): ${messaged.length}`,
      `• 🚫 Ignoradas clase C: ${ignoredC.length}`,
      ...(skippedB.length > 0 ? [`• ⏭️ Omitidas clase B (includeB=false): ${skippedB.length}`] : []),
      `• 📊 Cupo diario usado: Aceptaciones ${finalCounts.accepts}/${cfg.maxAcceptPerDay} · Mensajes ${finalCounts.messages}/${cfg.maxMessagePerDay}`,
      ...(crmUpdatedCount > 0 ? [`• 🗂️ CRM Sheets actualizado: ${crmUpdatedCount} fila(s)${crmLastLink ? ` ([Abrir CRM](${crmLastLink}))` : ""}`] : []),
      ...(crmErrors.length > 0 ? [`• ⚠️ CRM Sheets error (no guardado): ${crmErrors[0]}`] : []),
      ...(capReached ? [`• 🛡️ Tope diario alcanzado: no se procesaron más perfiles para evitar restricciones.`] : []),
      ...(errors.length > 0 ? [`• ❌ Errores Unipile (${errors.length}): ${errors.slice(0, 3).join(" | ")}`] : []),
    ];
    const summaryText = lines.join("\n");

    if (opts.notifyAdmin !== false) {
      await notifier(summaryText);
    }

    return {
      ok: !stopped && (errors.length === 0 || accepted.length > 0),
      stopped,
      error: stopped ? errors[errors.length - 1] : undefined,
      date: dayKey,
      accepted,
      messaged,
      ignoredC,
      skippedB,
      errors,
      dailyCounts: finalCounts,
      capReached,
      summaryText,
    };
  }

  return {
    listInvitations,
    classifyProfile,
    acceptInvitation,
    sendMessage,
    runInviteBatch,
  };
}

export const linkedinAutoService = createLinkedInAutoService();
