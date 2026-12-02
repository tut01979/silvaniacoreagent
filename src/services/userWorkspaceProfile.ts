import fs from "fs";
import path from "path";
import { dbService } from "../database/db.js";
import { configManager, OnboardingStage, UserConfig, UserRoleMode } from "./configManager.js";
import { folderCacheService } from "./folderCache.js";
import { driveMemoryService } from "./driveMemory.js";
import { runGog } from "../tools/gogWrapper.js";

const PENDING = "(pendiente)";
const DEFAULT_TONE = "profesional, claro y ejecutivo";

export interface UserBusinessWorkspaceProfile {
  userId: number;
  role: UserRoleMode;
  customRoleLabel: string;
  onboardingStage: OnboardingStage;
  language: string;
  timezone: string;
  nombreMarca: string;
  sectorActividad: string;
  queOfrece: string;
  clienteIdeal: string;
  canalWeb: string;
  ubicacionIdioma: string;
  tonoPreferido: string;
  objetivoPrincipal: string;
  tareasPrioritarias: string;
  retoCuelloBotella: string;
  reglasOperativas: string;
  dismissedCount: number;
  lastPromptAt?: string;
}

export interface UserProfilePatch {
  role?: string;
  customRoleLabel?: string;
  language?: string;
  timezone?: string;
  nombreMarca?: string;
  sectorActividad?: string;
  queOfrece?: string;
  clienteIdeal?: string;
  canalWeb?: string;
  ubicacionIdioma?: string;
  tonoPreferido?: string;
  objetivoPrincipal?: string;
  tareasPrioritarias?: string;
  retoCuelloBotella?: string;
  reglasOperativas?: string;
}

export interface BootstrapWorkspaceOptions {
  skipDrive?: boolean;
  driveOpsOverride?: {
    getFolderId: (userId: number, pathParts: string[]) => Promise<string>;
    listFilesInFolder: (userId: number, folderId: string) => Promise<Array<{ id: string; name: string }>>;
    downloadFile: (userId: number, fileId: string, outPath: string) => Promise<void>;
    uploadOrReplace: (userId: number, localPath: string, remoteName: string, folderId: string) => Promise<string>;
  };
}

const ROLE_DESCRIPTIONS: Record<UserRoleMode, string> = {
  ejecutivo: "Tono profesional, claro, orientado a agenda, tareas, decisiones y seguimiento.",
  marketing: "Tono estratégico de marca, contenidos, campañas, difusión y captación.",
  soporte: "Tono empático, resolutivo, orientado a incidencias, clientes y tiempos de respuesta.",
  investigador: "Tono analítico, riguroso, orientado a fuentes verificadas, informes y comparativas.",
  custom: "Rol personalizado adaptado a las indicaciones específicas del usuario.",
};

const PLACEHOLDER_REGEX = /^(\(pendiente\)|pendiente|sin definir|no definido|n\/a|none|-+)$/i;

function cleanFieldValue(raw?: string | null): string {
  const val = String(raw || "").trim();
  if (!val || PLACEHOLDER_REGEX.test(val)) return "";
  return val;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseBulletField(md: string, label: string): string {
  const re = new RegExp(`^-\\s*\\*\\*${escapeRegExp(label)}:\\*\\*\\s*(.*)$`, "im");
  const m = md.match(re);
  if (!m) return "";
  return cleanFieldValue(m[1]);
}

function getNegocioDir(userId: number): string {
  return path.join(process.cwd(), "data", `user_${userId}`, "negocio");
}

function ensureLocalDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function buildPerfilNegocioMarkdown(p: Partial<UserBusinessWorkspaceProfile>): string {
  const v = (val?: string, fallback: string = PENDING) => cleanFieldValue(val) || fallback;
  return (
    `# Perfil de Negocio\n\n` +
    `- **Nombre / Marca:** ${v(p.nombreMarca)}\n` +
    `- **Sector / Actividad:** ${v(p.sectorActividad)}\n` +
    `- **Qué ofrece (productos o servicios):** ${v(p.queOfrece)}\n` +
    `- **Cliente ideal / Público objetivo:** ${v(p.clienteIdeal)}\n` +
    `- **Canal principal / Web:** ${v(p.canalWeb)}\n` +
    `- **Ubicación / Idioma:** ${v(p.ubicacionIdioma, cleanFieldValue(p.language) || "es")}\n` +
    `- **Zona horaria:** ${v(p.timezone, "Europe/Madrid")}\n` +
    `- **Tono preferido:** ${v(p.tonoPreferido, DEFAULT_TONE)}\n`
  );
}

export function buildObjetivosMarkdown(p: Partial<UserBusinessWorkspaceProfile>): string {
  const v = (val?: string) => cleanFieldValue(val) || PENDING;
  return (
    `# Objetivos y Prioridades\n\n` +
    `- **Objetivo principal actual:** ${v(p.objetivoPrincipal)}\n` +
    `- **Tareas o procesos prioritarios:** ${v(p.tareasPrioritarias)}\n` +
    `- **Reto o cuello de botella actual:** ${v(p.retoCuelloBotella)}\n` +
    `- **Reglas o preferencias operativas:** ${v(p.reglasOperativas)}\n`
  );
}

export function buildRolesMarkdown(p: Partial<UserBusinessWorkspaceProfile>): string {
  const role = p.role || "ejecutivo";
  const customLabel = cleanFieldValue(p.customRoleLabel) || PENDING;
  return (
    `# Roles de Trabajo (Silvania CoreAgent)\n\n` +
    `- **rol_activo:** ${role}\n` +
    `- **rol_personalizado:** ${customLabel}\n\n` +
    `## Roles disponibles\n` +
    `- **ejecutivo**: ${ROLE_DESCRIPTIONS.ejecutivo}\n` +
    `- **marketing**: ${ROLE_DESCRIPTIONS.marketing}\n` +
    `- **soporte**: ${ROLE_DESCRIPTIONS.soporte}\n` +
    `- **investigador**: ${ROLE_DESCRIPTIONS.investigador}\n` +
    `- **custom**: ${ROLE_DESCRIPTIONS.custom}\n`
  );
}

export function parseRoleInput(rawRoleInput?: string): { role: UserRoleMode; customRoleLabel?: string } {
  const raw = String(rawRoleInput || "").trim();
  const norm = raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (!norm || /\b(ejecutivo|asistente|assistant|directivo|general|defecto|default)\b/.test(norm)) {
    return { role: "ejecutivo" };
  }
  if (/\b(marketing|contenidos?|redes|growth|campanas?|marca)\b/.test(norm)) {
    return { role: "marketing" };
  }
  if (/\b(soporte|atencion|cliente|incidencias?|helpdesk)\b/.test(norm)) {
    return { role: "soporte" };
  }
  if (/\b(investigador|investigacion|research|analisis|analista|inteligencia)\b/.test(norm)) {
    return { role: "investigador" };
  }
  if (norm === "custom" || norm === "personalizado") {
    return { role: "custom" };
  }
  return { role: "custom", customRoleLabel: raw };
}

export function computeOnboardingStage(p: Partial<UserBusinessWorkspaceProfile>): OnboardingStage {
  const hasBusinessCore = Boolean(
    cleanFieldValue(p.nombreMarca) ||
    cleanFieldValue(p.sectorActividad) ||
    cleanFieldValue(p.queOfrece)
  );
  const hasObjective = Boolean(
    cleanFieldValue(p.objetivoPrincipal) ||
    cleanFieldValue(p.tareasPrioritarias) ||
    cleanFieldValue(p.retoCuelloBotella)
  );
  const hasContext = Boolean(
    cleanFieldValue(p.clienteIdeal) ||
    cleanFieldValue(p.canalWeb) ||
    cleanFieldValue(p.reglasOperativas)
  );

  if (!hasBusinessCore && !hasObjective && !hasContext) {
    return "new";
  }
  if (hasBusinessCore && hasObjective) {
    return "ready";
  }
  return "partial";
}

function parseLocalProfileFiles(userId: number, cfg?: UserConfig): UserBusinessWorkspaceProfile {
  const dir = getNegocioDir(userId);
  const perfilPath = path.join(dir, "perfil_negocio.md");
  const objetivosPath = path.join(dir, "objetivos.md");
  const rolesPath = path.join(dir, "roles.md");

  const perfilMd = fs.existsSync(perfilPath) ? fs.readFileSync(perfilPath, "utf8") : "";
  const objetivosMd = fs.existsSync(objetivosPath) ? fs.readFileSync(objetivosPath, "utf8") : "";
  const rolesMd = fs.existsSync(rolesPath) ? fs.readFileSync(rolesPath, "utf8") : "";

  const mdRole = parseBulletField(rolesMd, "rol_activo").toLowerCase() as UserRoleMode;
  const resolvedRole: UserRoleMode =
    cfg?.role || (mdRole && mdRole in ROLE_DESCRIPTIONS ? mdRole : "ejecutivo");

  const customRoleLabel =
    cleanFieldValue(cfg?.custom_role_label) || parseBulletField(rolesMd, "rol_personalizado");

  const partial: UserBusinessWorkspaceProfile = {
    userId,
    role: resolvedRole,
    customRoleLabel,
    onboardingStage: cfg?.onboarding_stage || "new",
    language: cfg?.language || "es",
    timezone: parseBulletField(perfilMd, "Zona horaria") || cfg?.timezone || "Europe/Madrid",
    nombreMarca: parseBulletField(perfilMd, "Nombre / Marca"),
    sectorActividad: parseBulletField(perfilMd, "Sector / Actividad"),
    queOfrece: parseBulletField(perfilMd, "Qué ofrece (productos o servicios)"),
    clienteIdeal: parseBulletField(perfilMd, "Cliente ideal / Público objetivo"),
    canalWeb: parseBulletField(perfilMd, "Canal principal / Web"),
    ubicacionIdioma: parseBulletField(perfilMd, "Ubicación / Idioma") || cfg?.language || "es",
    tonoPreferido: parseBulletField(perfilMd, "Tono preferido"),
    objetivoPrincipal: parseBulletField(objetivosMd, "Objetivo principal actual"),
    tareasPrioritarias: parseBulletField(objetivosMd, "Tareas o procesos prioritarios"),
    retoCuelloBotella: parseBulletField(objetivosMd, "Reto o cuello de botella actual"),
    reglasOperativas: parseBulletField(objetivosMd, "Reglas o preferencias operativas"),
    dismissedCount: cfg?.profile_dismissed_count || 0,
    lastPromptAt: cfg?.last_profile_prompt_at,
  };

  partial.onboardingStage = computeOnboardingStage(partial);
  return partial;
}

function readLocalUserConfigSync(userId: number): UserConfig | undefined {
  try {
    const localConfigPath = path.join(process.cwd(), "data", `user_${userId}`, "config.json");
    if (fs.existsSync(localConfigPath)) {
      return configManager.migrateConfig(JSON.parse(fs.readFileSync(localConfigPath, "utf8")));
    }
  } catch {}
  return undefined;
}

export const userWorkspaceProfile = {
  getRoleDescription(role: UserRoleMode, customLabel?: string): string {
    if (role === "custom" && customLabel) {
      return `Personalizado (${customLabel}). ${ROLE_DESCRIPTIONS.custom}`;
    }
    return ROLE_DESCRIPTIONS[role] || ROLE_DESCRIPTIONS.ejecutivo;
  },

  /**
   * Lee el perfil unificado desde caché local aislada por usuario.
   * Si `ensureCleanTemplates=true` y no existen los `.md`, crea plantillas limpias sin inventar datos.
   */
  getLocalProfile(userId: number, ensureCleanTemplates: boolean = true): UserBusinessWorkspaceProfile {
    const dir = getNegocioDir(userId);
    const cfg = readLocalUserConfigSync(userId);
    if (ensureCleanTemplates) {
      ensureLocalDir(dir);
      const defaults: Partial<UserBusinessWorkspaceProfile> = {
        role: cfg?.role || "ejecutivo",
        customRoleLabel: cfg?.custom_role_label || "",
        language: cfg?.language || "es",
        timezone: cfg?.timezone || "Europe/Madrid",
      };
      const files: Array<[string, string]> = [
        ["perfil_negocio.md", buildPerfilNegocioMarkdown(defaults)],
        ["objetivos.md", buildObjetivosMarkdown(defaults)],
        ["roles.md", buildRolesMarkdown(defaults)],
      ];
      for (const [name, template] of files) {
        const fp = path.join(dir, name);
        if (!fs.existsSync(fp)) {
          fs.writeFileSync(fp, template, "utf8");
        }
      }
    }
    return parseLocalProfileFiles(userId, cfg);
  },

  /**
   * Bootstrap idempotente bajo `silvania/negocio/` y `silvania/config.json`.
   * Respeta siempre archivos existentes en Drive y caché local sin sobreescribir datos reales.
   */
  async bootstrapUserWorkspace(
    userId: number,
    opts?: BootstrapWorkspaceOptions
  ): Promise<UserBusinessWorkspaceProfile> {
    const cfg = opts?.skipDrive
      ? await configManager.updateConfigFields(userId, {}, { skipDrive: true })
      : await configManager.loadConfig(userId);

    const dir = getNegocioDir(userId);
    ensureLocalDir(dir);

    const defaults: Partial<UserBusinessWorkspaceProfile> = {
      role: cfg.role || "ejecutivo",
      customRoleLabel: cfg.custom_role_label || "",
      language: cfg.language || "es",
      timezone: cfg.timezone || "Europe/Madrid",
    };

    const templateMap: Record<string, string> = {
      "perfil_negocio.md": buildPerfilNegocioMarkdown(defaults),
      "objetivos.md": buildObjetivosMarkdown(defaults),
      "roles.md": buildRolesMarkdown(defaults),
    };

    const token = await dbService.getUserToken(userId);
    const canTouchDrive = !opts?.skipDrive && Boolean((token && token.refresh_token) || opts?.driveOpsOverride);

    if (canTouchDrive) {
      try {
        const ops = opts?.driveOpsOverride || {
          getFolderId: (uId: number, parts: string[]) => folderCacheService.getOrCreateFolderPath(uId, parts),
          listFilesInFolder: async (uId: number, folderId: string) => {
            const raw = await runGog(
              `drive search "'${folderId}' in parents and trashed = false" --raw-query --json`,
              uId
            );
            const parsed = JSON.parse(raw);
            return (parsed.files || (Array.isArray(parsed) ? parsed : [])) as Array<{ id: string; name: string }>;
          },
          downloadFile: async (uId: number, fileId: string, outPath: string) => {
            await runGog(`drive download ${fileId} --out="${outPath}"`, uId);
          },
          uploadOrReplace: (uId: number, localPath: string, remoteName: string, folderId: string) =>
            driveMemoryService.uploadOrReplace(uId, localPath, remoteName, folderId),
        };

        const negocioFolderId = await ops.getFolderId(userId, ["silvania", "negocio"]);
        const remoteFiles = await ops.listFilesInFolder(userId, negocioFolderId);
        const byName = new Map<string, { id: string; name: string }>();
        for (const f of remoteFiles) {
          if (f?.name && f?.id && !byName.has(f.name)) {
            byName.set(f.name, f);
          }
        }

        for (const [fileName, cleanTemplate] of Object.entries(templateMap)) {
          const localPath = path.join(dir, fileName);
          const remote = byName.get(fileName);
          const localExists = fs.existsSync(localPath);

          if (remote && !localExists) {
            // Preservar datos reales que ya estaban en Drive del usuario
            await ops.downloadFile(userId, remote.id, localPath);
          } else if (!remote && !localExists) {
            fs.writeFileSync(localPath, cleanTemplate, "utf8");
            await ops.uploadOrReplace(userId, localPath, fileName, negocioFolderId);
          } else if (!remote && localExists) {
            await ops.uploadOrReplace(userId, localPath, fileName, negocioFolderId);
          }
          // Si existen ambos (remote && localExists): NO sobreescribir idempotentemente.
        }
      } catch (driveErr: any) {
        console.warn(`⚠️ [UserWorkspaceProfile] Bootstrap Drive degradado a caché local (${userId}):`, driveErr.message);
      }
    }

    // Asegurar localmente cualquier archivo faltante con plantilla limpia
    for (const [fileName, cleanTemplate] of Object.entries(templateMap)) {
      const localPath = path.join(dir, fileName);
      if (!fs.existsSync(localPath)) {
        fs.writeFileSync(localPath, cleanTemplate, "utf8");
      }
    }

    const parsed = parseLocalProfileFiles(userId, cfg);
    if (parsed.onboardingStage !== cfg.onboarding_stage) {
      await configManager.updateConfigFields(
        userId,
        { onboarding_stage: parsed.onboardingStage },
        { skipDrive: opts?.skipDrive || !canTouchDrive }
      );
    }
    return parsed;
  },

  /**
   * Actualiza parcialmente perfil, objetivos o rol sin borrar campos ya rellenados ni inventar datos.
   */
  async updateProfile(
    userId: number,
    patch: UserProfilePatch,
    opts?: BootstrapWorkspaceOptions
  ): Promise<{ profile: UserBusinessWorkspaceProfile; updatedFields: string[]; roleChanged: boolean }> {
    const current = this.getLocalProfile(userId, true);
    const updatedFields: string[] = [];
    const next: UserBusinessWorkspaceProfile = { ...current, dismissedCount: 0 };

    let roleChanged = false;
    if (patch.role !== undefined && String(patch.role).trim()) {
      const parsedRole = parseRoleInput(patch.role);
      if (parsedRole.role !== current.role) {
        roleChanged = true;
        updatedFields.push("rol");
      }
      next.role = parsedRole.role;
      if (parsedRole.customRoleLabel) {
        next.customRoleLabel = parsedRole.customRoleLabel;
      } else if (parsedRole.role !== "custom") {
        next.customRoleLabel = "";
      }
    }
    if (patch.customRoleLabel !== undefined && cleanFieldValue(patch.customRoleLabel)) {
      next.role = "custom";
      next.customRoleLabel = cleanFieldValue(patch.customRoleLabel);
      roleChanged = true;
      if (!updatedFields.includes("rol")) updatedFields.push("rol");
    }

    const fieldMap: Array<[keyof UserProfilePatch, keyof UserBusinessWorkspaceProfile, string]> = [
      ["nombreMarca", "nombreMarca", "nombre/marca"],
      ["sectorActividad", "sectorActividad", "sector/actividad"],
      ["queOfrece", "queOfrece", "oferta"],
      ["clienteIdeal", "clienteIdeal", "público objetivo"],
      ["canalWeb", "canalWeb", "web/canal"],
      ["ubicacionIdioma", "ubicacionIdioma", "ubicación/idioma"],
      ["tonoPreferido", "tonoPreferido", "tono"],
      ["objetivoPrincipal", "objetivoPrincipal", "objetivo"],
      ["tareasPrioritarias", "tareasPrioritarias", "tareas prioritarias"],
      ["retoCuelloBotella", "retoCuelloBotella", "reto actual"],
      ["reglasOperativas", "reglasOperativas", "preferencias operativas"],
      ["language", "language", "idioma"],
      ["timezone", "timezone", "zona horaria"],
    ];

    let perfilDirty = false;
    let objetivosDirty = false;
    let rolesDirty = roleChanged;

    for (const [patchKey, targetKey, label] of fieldMap) {
      const rawVal = patch[patchKey];
      const cleaned = cleanFieldValue(typeof rawVal === "string" ? rawVal : "");
      if (!cleaned) continue;
      if (next[targetKey] !== cleaned) {
        (next as any)[targetKey] = cleaned;
        updatedFields.push(label);
        if (["objetivoPrincipal", "tareasPrioritarias", "retoCuelloBotella", "reglasOperativas"].includes(targetKey)) {
          objetivosDirty = true;
        } else {
          perfilDirty = true;
        }
      }
    }

    next.onboardingStage = computeOnboardingStage(next);

    const dir = getNegocioDir(userId);
    ensureLocalDir(dir);

    const filesToSync: Array<[string, string]> = [];
    if (perfilDirty || !fs.existsSync(path.join(dir, "perfil_negocio.md"))) {
      const content = buildPerfilNegocioMarkdown(next);
      const fp = path.join(dir, "perfil_negocio.md");
      fs.writeFileSync(fp, content, "utf8");
      filesToSync.push(["perfil_negocio.md", fp]);
    }
    if (objetivosDirty || !fs.existsSync(path.join(dir, "objetivos.md"))) {
      const content = buildObjetivosMarkdown(next);
      const fp = path.join(dir, "objetivos.md");
      fs.writeFileSync(fp, content, "utf8");
      filesToSync.push(["objetivos.md", fp]);
    }
    if (rolesDirty || !fs.existsSync(path.join(dir, "roles.md"))) {
      const content = buildRolesMarkdown(next);
      const fp = path.join(dir, "roles.md");
      fs.writeFileSync(fp, content, "utf8");
      filesToSync.push(["roles.md", fp]);
    }

    const token = await dbService.getUserToken(userId);
    const canTouchDrive = !opts?.skipDrive && Boolean((token && token.refresh_token) || opts?.driveOpsOverride);

    await configManager.updateConfigFields(
      userId,
      {
        role: next.role,
        custom_role_label: next.customRoleLabel || undefined,
        onboarding_stage: next.onboardingStage,
        language: next.language,
        timezone: next.timezone,
        profile_dismissed_count: 0,
      },
      { skipDrive: !canTouchDrive }
    );

    if (canTouchDrive && filesToSync.length > 0) {
      try {
        const ops = opts?.driveOpsOverride || {
          getFolderId: (uId: number, parts: string[]) => folderCacheService.getOrCreateFolderPath(uId, parts),
          uploadOrReplace: (uId: number, localPath: string, remoteName: string, folderId: string) =>
            driveMemoryService.uploadOrReplace(uId, localPath, remoteName, folderId),
        };
        const negocioFolderId = await ops.getFolderId(userId, ["silvania", "negocio"]);
        for (const [remoteName, localPath] of filesToSync) {
          await ops.uploadOrReplace(userId, localPath, remoteName, negocioFolderId);
        }
      } catch (err: any) {
        console.warn(`⚠️ [UserWorkspaceProfile] No se pudo sincronizar negocio a Drive (${userId}):`, err.message);
      }
    }

    return { profile: next, updatedFields, roleChanged };
  },

  /**
   * Detecta órdenes claras en lenguaje natural para cambiar de rol ("modo marketing", "rol investigador", etc.).
   */
  extractRoleSwitchIntent(userText: string): { role: UserRoleMode; customRoleLabel?: string } | null {
    const clean = String(userText || "").trim();
    if (!clean || clean.length > 160) return null;

    const match = clean.match(
      /(?:p[oó]nme\s+en|c[aá]mbi(?:a|ame)\s*(?:al?|el|tu)?|activa(?:r|me)?\s*(?:el)?|pasa(?:r|me)?\s*(?:a|al)?|act[uú]a\s*(?:en|como)?|usa(?:r)?\s*(?:el)?)\s*(?:modo|rol(?:\s+de)?|perfil(?:\s+de)?)\s+([a-zA-ZáéíóúñÁÉÍÓÚÑ0-9 _-]{3,35})/i
    ) || clean.match(
      /^(?:modo|rol)\s+(ejecutivo|marketing|soporte|investigador|investigaci[oó]n|atenci[oó]n al cliente|ventas|comercial)\b/i
    );

    if (!match) return null;
    const candidate = (match[1] || "").trim().replace(/[.,;!?]+$/, "");
    if (!candidate) return null;
    return parseRoleInput(candidate);
  },

  /**
   * Anti-spam: si el asistente hizo una pregunta contextual de perfil y el usuario no aportó datos en su siguiente mensaje,
   * incrementa suavemente `profile_dismissed_count` para evitar insistir demasiado.
   */
  async recordTurnForAntiSpam(
    userId: number,
    previousAssistantMessage: string | undefined,
    currentUserMessage: string,
    profileWasUpdatedThisTurn: boolean
  ): Promise<void> {
    if (profileWasUpdatedThisTurn || !previousAssistantMessage) return;
    const askedProfileQuestion =
      /a qu[eé] te dedicas|tu negocio|tu objetivo|tu prioridad|qu[eé] tono prefieres|tu sector|tu empresa/i.test(
        previousAssistantMessage
      );
    if (!askedProfileQuestion) return;

    const userProvidedBusinessInfo =
      /me dedico|mi negocio|mi empresa|trabajo en|soy aut[oó]nom|cl[ií]nica|taller|agencia|mi objetivo|prefiero tono/i.test(
        currentUserMessage
      );
    if (userProvidedBusinessInfo) return;

    const cfg = readLocalUserConfigSync(userId);
    const nextCount = (cfg?.profile_dismissed_count || 0) + 1;
    await configManager.updateConfigFields(
      userId,
      {
        profile_dismissed_count: nextCount,
        last_profile_prompt_at: new Date().toISOString(),
      },
      { skipDrive: true }
    );
  },

  /**
   * Bloque breve inyectado en el system prompt de CoreAgent en cada turno.
   */
  getPromptInjectionBlock(userId: number): string {
    const p = this.getLocalProfile(userId, false);
    const roleLabel =
      p.role === "custom" && p.customRoleLabel
        ? `Personalizado (${p.customRoleLabel})`
        : p.role.charAt(0).toUpperCase() + p.role.slice(1);
    const roleDesc = this.getRoleDescription(p.role, p.customRoleLabel);

    const businessLabel = [p.nombreMarca, p.sectorActividad].filter(Boolean).join(" · ");
    const offerLabel = [p.queOfrece, p.clienteIdeal ? `Público: ${p.clienteIdeal}` : ""].filter(Boolean).join(" · ");
    const objectiveLabel = [p.objetivoPrincipal, p.tareasPrioritarias, p.retoCuelloBotella].filter(Boolean).join(" · ");
    const effectiveTone = cleanFieldValue(p.tonoPreferido) || DEFAULT_TONE;

    const hasAnyBusiness = Boolean(businessLabel || offerLabel || objectiveLabel || cleanFieldValue(p.canalWeb));

    const lines: string[] = [
      ``,
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `## 👤 PERFIL DE TRABAJO DE ESTE USUARIO (\`silvania/negocio/\`)`,
      `━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `- **Rol activo:** ${roleLabel} — ${roleDesc}`,
    ];

    if (!hasAnyBusiness) {
      lines.push(`- **Estado:** Rol activo: ${roleLabel}. Perfil de negocio aún no configurado; no inventar datos.`);
    } else {
      if (businessLabel) lines.push(`- **Negocio / actividad:** ${businessLabel}`);
      if (offerLabel) lines.push(`- **Oferta / público:** ${offerLabel}`);
      if (p.canalWeb) lines.push(`- **Canal / Web:** ${p.canalWeb}`);
      if (objectiveLabel) lines.push(`- **Objetivo y prioridades:** ${objectiveLabel}`);
      if (p.reglasOperativas) lines.push(`- **Reglas operativas del usuario:** ${p.reglasOperativas}`);
      lines.push(`- **Tono / Idioma / Zona horaria:** ${effectiveTone} · ${p.language} · ${p.timezone}`);
    }

    lines.push(`- **Onboarding:** ${p.onboardingStage}`);

    if (p.dismissedCount >= 2 && p.onboardingStage !== "ready") {
      lines.push(
        `- **Preferencia de interacción:** El usuario prefirió avanzar directo con tareas. NO hagas preguntas de onboarding de negocio salvo que saque el tema.`
      );
    }

    lines.push(
      ``,
      `REGLA DE ORO DEL PERFIL DE TRABAJO:`,
      `1. Nunca inventes empresa, sector, servicios ni objetivos del usuario; si faltan, trabaja en modo ${roleLabel} general.`,
      `2. Prioriza siempre ejecutar la tarea solicitada (Calendar, Sheets, Drive, Gmail, web) sin bloquear al usuario ni imponer formularios.`,
      `3. Solo si encaja de forma natural (máximo UNA pregunta breve y contextual cuando \`Onboarding\` sea \`new\` o \`partial\`), consulta solo lo necesario (sector/actividad u objetivo/tono), nunca "Paso X de Y".`,
      `4. Cuando el usuario comparta datos reales de su negocio, objetivos, tono o pida cambiar de rol ("modo marketing", "modo soporte", "modo investigador", "modo ejecutivo"), llama INMEDIATAMENTE a \`user_profile_update\` para persistirlo en \`silvania/negocio/\` y confírmalo brevemente en 1 línea.`
    );

    return lines.join("\n");
  },

  /**
   * Construye campos para inicializar Setter cuando `silvania/setter/` aún está vacío para un cliente,
   * reutilizando lo aprendido en `silvania/negocio/` sin pedir lo mismo dos veces.
   */
  getSetterSeedFromNegocio(userId: number): {
    hasData: boolean;
    companyName: string;
    sector: string;
    offerSummary: string;
    targetAudience: string;
    tone: string;
  } {
    const p = this.getLocalProfile(userId, false);
    const hasData = Boolean(
      p.nombreMarca || p.sectorActividad || p.queOfrece || p.clienteIdeal || p.objetivoPrincipal
    );
    return {
      hasData,
      companyName: p.nombreMarca,
      sector: p.sectorActividad,
      offerSummary: p.queOfrece || p.objetivoPrincipal,
      targetAudience: p.clienteIdeal,
      tone: p.tonoPreferido || DEFAULT_TONE,
    };
  },

  /**
   * Resumen limpio para `/negocio` en Telegram.
   */
  formatTelegramSummary(userId: number): string {
    const p = this.getLocalProfile(userId, true);
    const roleLabel =
      p.role === "custom" && p.customRoleLabel
        ? `custom (${p.customRoleLabel})`
        : p.role;

    const dash = (v: string) => v || "_(pendiente)_";

    return (
      `🏢 **Perfil de Negocio y Rol Activo**\n` +
      `───────────────────────────\n` +
      `🎭 **Rol activo:** \`${roleLabel}\` (${p.onboardingStage})\n` +
      `🧭 **Enfoque:** ${this.getRoleDescription(p.role, p.customRoleLabel)}\n\n` +
      `• **Marca / Negocio:** ${dash(p.nombreMarca)}\n` +
      `• **Sector / Actividad:** ${dash(p.sectorActividad)}\n` +
      `• **Oferta:** ${dash(p.queOfrece)}\n` +
      `• **Público ideal:** ${dash(p.clienteIdeal)}\n` +
      `• **Canal / Web:** ${dash(p.canalWeb)}\n` +
      `• **Objetivo principal:** ${dash(p.objetivoPrincipal)}\n` +
      `• **Prioridades / Reto:** ${dash(p.tareasPrioritarias || p.retoCuelloBotella)}\n` +
      `• **Tono / Zona horaria:** ${p.tonoPreferido || DEFAULT_TONE} · ${p.timezone}\n\n` +
      `📁 Drive: \`silvania/negocio/\` (\`perfil_negocio.md\`, \`objetivos.md\`, \`roles.md\`)\n` +
      `💡 Puedes actualizarlo hablando normal (ej. *"nos dedicamos a..."*) o cambiar el rol con \`/negocio rol marketing\`, \`ejecutivo\`, \`soporte\` o \`investigador\`.`
    );
  },
};
