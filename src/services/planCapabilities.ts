import fs from "fs";
import path from "path";
import { config } from "../config/config.js";
import { dbService } from "../database/db.js";
import { isBetaUser } from "./authHelper.js";

export type NormalizedPlanKey =
  | "admin"
  | "trial"
  | "coreagent"
  | "pro_setter"
  | "marketing"
  | "suite"
  | "expired";

export interface UserPlanCapabilities {
  userId: number;
  isAdmin: boolean;
  isBlocked: boolean;
  planKey: NormalizedPlanKey;
  planLabel: string;
  billingStatus: string;
  trialEndsAt?: string;
  oauthTier: "prod" | "beta";
  modules: {
    coreagent: boolean;
    setter: boolean;
    marketing: boolean;
  };
}

export interface ResolveCapabilitiesOptions {
  billingOverride?: {
    isBlocked: boolean;
    status: string;
    trialEndsAt?: string;
    plan?: string | null;
  };
  isAdminOverride?: boolean;
  isBetaOverride?: boolean;
  setterAllowlistOverride?: Set<number>;
  marketingAllowlistOverride?: Set<number>;
  hasOwnLinkedInOverride?: boolean;
  hasConfiguredSetterOverride?: boolean;
}

function parseUserIdList(raw?: string): Set<number> {
  const out = new Set<number>();
  for (const part of String(raw || "").split(/[,\s]+/)) {
    const n = parseInt(part.trim(), 10);
    if (!isNaN(n) && n > 0) out.add(n);
  }
  return out;
}

function hasLocalConfiguredSetter(userId: number): boolean {
  try {
    const empPath = path.join(process.cwd(), "data", `user_${userId}`, "agents", "setter", "empresa_y_oferta.md");
    if (!fs.existsSync(empPath)) return false;
    const raw = fs.readFileSync(empPath, "utf8");
    return raw.split(/\r?\n/).some((line) => {
      const m = line.match(/^\s*-\s*[^:]+:\s*(.+)$/);
      return Boolean(m && m[1].trim().length > 0 && !/^(pendiente|\(pendiente\)|n\/a|-+)$/i.test(m[1].trim()));
    });
  } catch {
    return false;
  }
}

export function normalizePlanKey(rawPlan?: string | null, status?: string): NormalizedPlanKey {
  const norm = String(rawPlan || "")
    .toLowerCase()
    .trim();

  if (norm === "admin") return "admin";
  if (["suite", "enterprise", "all", "pro_suite", "full"].includes(norm)) return "suite";
  if (["marketing", "pro_marketing", "marketing_studio", "growth"].includes(norm)) return "marketing";
  if (["pro_setter", "pro_setter_49", "setter", "setter_ia"].includes(norm)) return "pro_setter";
  if (["coreagent", "coreagent_19", "premium"].includes(norm)) return "coreagent";
  if (["trial", "coreagent_trial"].includes(norm)) {
    return status === "active" ? "coreagent" : "trial";
  }
  return status === "active" ? "coreagent" : "trial";
}

function formatPlanLabel(planKey: NormalizedPlanKey): string {
  switch (planKey) {
    case "admin":
      return "Suite Completa (Administrador)";
    case "suite":
      return "Suite Silvania Completa (CoreAgent + Setter IA + Marketing Studio)";
    case "marketing":
      return "CoreAgent + Marketing Studio";
    case "pro_setter":
      return "CoreAgent Pro + Setter IA (€49/mes)";
    case "coreagent":
      return "Silvania CoreAgent Premium (€19/mes)";
    case "expired":
      return "Cuenta pendiente de activación";
    case "trial":
    default:
      return "Prueba Gratuita CoreAgent (7 días)";
  }
}

/**
 * Resuelve en un único punto qué plan y módulos (CoreAgent, Setter, Marketing) tiene contratados
 * o habilitados el usuario, sin depender de presuposiciones ni mostrar opciones fuera de su plan.
 */
export async function resolveUserCapabilities(
  userId: number,
  opts?: ResolveCapabilitiesOptions
): Promise<UserPlanCapabilities> {
  const adminIds = config.marketing?.adminIds || [1572946817];
  const isAdmin =
    opts?.isAdminOverride ?? (userId === 1572946817 || adminIds.includes(userId));
  const oauthTier: "prod" | "beta" =
    (opts?.isBetaOverride ?? isBetaUser(userId)) ? "beta" : "prod";

  if (isAdmin) {
    return {
      userId,
      isAdmin: true,
      isBlocked: false,
      planKey: "admin",
      planLabel: formatPlanLabel("admin"),
      billingStatus: "active",
      oauthTier,
      modules: { coreagent: true, setter: true, marketing: true },
    };
  }

  const billing = opts?.billingOverride ?? (await dbService.checkUserBillingStatus(userId));
  if (billing.isBlocked) {
    return {
      userId,
      isAdmin: false,
      isBlocked: true,
      planKey: "expired",
      planLabel: formatPlanLabel("expired"),
      billingStatus: billing.status,
      trialEndsAt: billing.trialEndsAt,
      oauthTier,
      modules: { coreagent: false, setter: false, marketing: false },
    };
  }

  const setterAllowlist = opts?.setterAllowlistOverride ?? parseUserIdList(process.env.SETTER_USER_IDS);
  const marketingAllowlist = opts?.marketingAllowlistOverride ?? parseUserIdList(process.env.MARKETING_USER_IDS);

  const hasOwnLinkedIn =
    opts?.hasOwnLinkedInOverride ??
    dbService
      .getUserUnipileAccounts(userId)
      .some((a) => a.status === "active" && a.provider.toUpperCase() === "LINKEDIN");

  const hasConfiguredSetter =
    opts?.hasConfiguredSetterOverride ?? hasLocalConfiguredSetter(userId);

  const basePlanKey = normalizePlanKey(billing.plan, billing.status);

  const setterEnabled =
    basePlanKey === "pro_setter" ||
    basePlanKey === "suite" ||
    setterAllowlist.has(userId) ||
    hasOwnLinkedIn ||
    hasConfiguredSetter;

  const marketingEnabled =
    basePlanKey === "marketing" ||
    basePlanKey === "suite" ||
    marketingAllowlist.has(userId);

  let effectivePlanKey: NormalizedPlanKey = basePlanKey;
  if (setterEnabled && marketingEnabled) {
    effectivePlanKey = "suite";
  } else if (marketingEnabled && basePlanKey !== "marketing") {
    effectivePlanKey = "marketing";
  } else if (setterEnabled && basePlanKey !== "pro_setter") {
    effectivePlanKey = "pro_setter";
  }

  return {
    userId,
    isAdmin: false,
    isBlocked: false,
    planKey: effectivePlanKey,
    planLabel: formatPlanLabel(effectivePlanKey),
    billingStatus: billing.status,
    trialEndsAt: billing.trialEndsAt,
    oauthTier,
    modules: {
      coreagent: true,
      setter: setterEnabled,
      marketing: marketingEnabled,
    },
  };
}

/**
 * Determina si el usuario tiene acceso habilitado a canales externos productivos
 * (WhatsApp QR vía Unipile y Script Web `/widget`), restringiéndolo a suscriptores
 * activos/Premium, pilotos habilitados o admins para proteger los slots de Unipile.
 */
export function hasExternalChannelsAccess(
  caps?: Pick<UserPlanCapabilities, "isAdmin" | "isBlocked" | "billingStatus" | "planKey" | "modules"> | null
): boolean {
  if (!caps || caps.isBlocked) return false;
  if (caps.isAdmin) return true;
  if (caps.billingStatus === "active") return true;
  return Boolean(caps.modules?.setter && caps.planKey !== "trial" && caps.planKey !== "expired");
}

/**
 * Construye la guía personalizada tras completar `/auth`, explicando qué carpetas se han
 * preparado en Drive y todas las opciones de personalización disponibles según su plan real.
 */
export function buildAuthOnboardingGuide(params: {
  email: string;
  isAlreadyLinked: boolean;
  caps: UserPlanCapabilities;
  checkoutUrl?: string;
}): string {
  const { email, isAlreadyLinked, caps, checkoutUrl } = params;

  const header = isAlreadyLinked
    ? `✅ **¡Tu cuenta de Google (${email}) ya estaba vinculada!**\nSi necesitas renovar permisos, puedes revocar el acceso en Google y volver a usar \`/auth\`.`
    : `✅ **¡Tu cuenta de Google (${email}) ha sido vinculada correctamente!**`;

  if (caps.isBlocked || !caps.modules.coreagent) {
    const payLine = checkoutUrl ? `\n👉 Reactiva tu suscripción aquí: ${checkoutUrl}` : "";
    return (
      `${header}\n\n` +
      `⚠️ **Estado de cuenta:** Tu periodo de prueba o suscripción está inactivo actualmente.${payLine}`
    );
  }

  const folderList = ["`silvania/` (`negocio/`, `coreagent/`, `prompts/`, `skills/`, `documentos/`, `historial/`)"];
  if (caps.modules.setter) folderList.push("`silvania/setter/`");
  if (caps.modules.marketing) folderList.push("`silvania/marketing/`");

  const scopeDesc =
    caps.oauthTier === "beta"
      ? "Beta (Google Workspace completo)"
      : "Producción verificado (`Calendar`, `Sheets`, Drive `silvania/` y envío `gmail.send`)";

  const sections: string[] = [
    `${header}\n\n` +
      `📦 **Plan activo:** ${caps.planLabel}\n` +
      `🔐 **Permisos Google:** ${scopeDesc}\n` +
      `📁 **Carpetas inicializadas en Drive:** ${folderList.join(" · ")}`,
    `🤖 **1. CoreAgent (\`silvania/negocio/\`, \`silvania/coreagent/\` y \`silvania/prompts/\`)**\n` +
      `• Personaliza tu **negocio y objetivos**, **rol** (\`ejecutivo\`, \`marketing\`, \`soporte\`, \`investigador\` o propio con \`/negocio rol ...\`), **idioma**, **firma de correos** y **voz** (\`/voz\` **Álvaro/Lucía**, o pídeme _"lee esto"_).\n` +
      `• **Relleno orgánico sin formularios:** para poder prestarte un mejor servicio, te iré haciendo unas breves preguntas para conocerte mejor y entender tus necesidades según hablemos (\`/perfil\` si prefieres pasos).`,
  ];

  const channelsUnlocked = hasExternalChannelsAccess(caps);

  if (caps.modules.setter && channelsUnlocked) {
    sections.push(
      `🎯 **2. Setter IA y Canales (\`silvania/setter/\`)**\n` +
        `• Configura remitente, oferta/precios, CTA, ICP/exclusiones, nota de invitación (<190 car.), respuestas a objeciones y modo \`HITL\`/\`Autónomo\` (\`/setter\`).\n` +
        `• **WhatsApp directo en Telegram:** usa \`/whatsapp\` para generar aquí mismo tu enlace QR y conectar tu WhatsApp en 30 segundos.\n` +
        `• **Agente en tu Web (\`/widget\`):** genera el código \`<script>\` listo para pegar en tu web conectado a tu perfil de Drive, tu Calendar y tus Leads.\n` +
        `• Cuéntame con tus palabras o por nota de voz qué vendes y a quién buscas y lo iré guardando en tus fichas (\`/setter config\` para 3 pasos).`
    );
  } else if (channelsUnlocked) {
    sections.push(
      `🌐 **Canales Web y WhatsApp (\`/whatsapp\` · \`/widget\`):**\n` +
        `• Conecta tu WhatsApp por código QR con \`/whatsapp\` directamente desde aquí.\n` +
        `• Genera tu script web \`<script>\` con \`/widget\` conectado a tu perfil de Drive y tu Google Calendar.`
    );
  }

  if (caps.modules.marketing) {
    sections.push(
      `🎨 **3. Marketing Studio (\`silvania/marketing/\`)**\n` +
        `• Carpetas listas en Drive: \`marca_y_reglas.md\`, \`imagenes_intrinsecas/\` (\`01_inicio\`, \`02_medio\`, \`03_cierre\`), \`banco_visual/\`, \`clips_cortos/\`, \`proyectos/\` y \`videos/\`.\n` +
        `• Pídeme posts o vídeos o dime tu marca, slogan o CTA hablando normal y completaré \`marca_y_reglas.md\` de forma orgánica (\`/marketing config\` para 3 pasos).`
    );
  }

  sections.push(
    `⚙️ **Prompts e instrucciones personalizadas:** si guardas o modificas un prompt o configuración en Drive (\`silvania/prompts/\` o tus fichas), ejecuta \`/start\` de nuevo para recargarlo al instante. Escribe \`/\` o \`/help\` para ver el menú completo por categorías.\n\n` +
      `👉 _Para conocer tus necesidades y adaptar tus fichas desde ya: ¿con quién tengo el gusto, a qué te dedicas y cuál es tu trabajo en sí?_`
  );

  const lockedNotes: string[] = [];
  if (!channelsUnlocked) {
    lockedNotes.push("WhatsApp QR (`/whatsapp`) y Script Web (`/widget`) (disponibles al activar tu Plan Premium)");
  }
  if (!caps.modules.setter) {
    lockedNotes.push("Setter IA (disponible en plan Pro + Setter)");
  }
  if (!caps.modules.marketing) {
    lockedNotes.push("Marketing Studio (acceso anticipado bajo habilitación)");
  }
  if (lockedNotes.length > 0) {
    const ctaSuffix = !channelsUnlocked && checkoutUrl ? ` — 👉 Activa tu plan: ${checkoutUrl}` : "";
    sections.push(`🔒 **Funciones Premium no activas en prueba gratuita:** ${lockedNotes.join(" · ")}.${ctaSuffix}`);
  }

  return sections.join("\n\n");
}

export interface TelegramMenuCommandItem {
  command: string;
  description: string;
}

/**
 * Menú de comandos `/` categorizado para Telegram (`setMyCommands`) filtrado según el plan del usuario.
 */
export function buildTelegramCommandsForCapabilities(
  caps?: Pick<UserPlanCapabilities, "isAdmin" | "isBlocked" | "billingStatus" | "planKey" | "modules"> | null
): TelegramMenuCommandItem[] {
  const cmds: TelegramMenuCommandItem[] = [
    { command: "start", description: "[Inicio] Presentación y recargar config/prompts de Drive" },
    { command: "auth", description: "[Cuenta] Vincular Google y crear carpetas Drive" },
    { command: "perfil", description: "[Config] Perfil personal, firma y objetivos" },
    { command: "negocio", description: "[Config] Ficha de empresa, objetivos y rol activo" },
    { command: "voz", description: "[Voz] Cambiar voz Álvaro/Lucía (y lectura 'lee')" },
  ];

  if (!caps || hasExternalChannelsAccess(caps)) {
    cmds.push(
      { command: "whatsapp", description: "[Canales] Conectar o revisar tu WhatsApp (QR)" },
      { command: "widget", description: "[Canales] Script del asistente web conectado a tu Drive" }
    );
  }

  if (!caps || caps.modules.setter) {
    cmds.push({ command: "setter", description: "[Setter IA] Oferta, ICP, objeciones y leads" });
  }
  if (!caps || caps.modules.marketing) {
    cmds.push({ command: "marketing", description: "[Marketing] Marca, vídeos, posts y proyectos" });
  }

  cmds.push(
    { command: "eva", description: "[Ecosistema] Info Eva (logopedia web sin scopes)" },
    { command: "canal", description: "[Ayuda] Canal oficial de novedades y demos" },
    { command: "help", description: "[Ayuda] Menú completo por categorías y ejemplos" },
    { command: "clear", description: "[Sistema] Limpiar historial de conversación" }
  );

  if (caps?.isAdmin) {
    cmds.push({ command: "metricas", description: "[Admin] Métricas de uso y crecimiento" });
  }

  return cmds;
}
