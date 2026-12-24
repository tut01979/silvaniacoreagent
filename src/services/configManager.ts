import { dbService } from "../database/db.js";
import { runGog } from "../tools/gogWrapper.js";
import { criticalLogService } from "./criticalLog.js";
import { folderCacheService, isNotFoundError, isZombieFolder } from "./folderCache.js";
import { driveMemoryService } from "./driveMemory.js";
import { formatSafeErrorForLog, formatSafeUserAlias } from "./security.js";
import fs from "fs";
import path from "path";

const CURRENT_VERSION = 3;

export type UserRoleMode = "ejecutivo" | "marketing" | "soporte" | "investigador" | "custom";
export type OnboardingStage = "new" | "partial" | "ready";

export interface ProactivePreferencesConfig {
  noticesPaused?: boolean;
  timezone?: string;
  briefingEnabled?: boolean;
  briefingHour?: number;
  briefingMinute?: number;
  morningEnabled?: boolean;
  morningHour?: number;
  morningMinute?: number;
  eveningEnabled?: boolean;
  eveningHour?: number;
  eveningMinute?: number;
  quietStartHour?: number;
  quietEndHour?: number;
  quietHoursCustom?: boolean;
  eventLeadNoReplyMinutes?: number;
  eventBudgetFollowupDays?: number;
  enabledEvents?: Record<string, boolean>;
  rulesSummary?: string;
}

export interface UserConfig {
  version: number;
  customPrompt: string;
  muteVoice: boolean;
  installedSkills: string[];
  memory?: {
    topicsEnabled: boolean;
    topicsPath: string;
    dailyHistoryPath: string;
    summaryFile: string;
  };
  skillsPath?: string;
  promptsPath?: string;
  language?: string;
  locale?: string;
  role?: UserRoleMode;
  custom_role_label?: string;
  onboarding_stage?: OnboardingStage;
  timezone?: string;
  profile_dismissed_count?: number;
  last_profile_prompt_at?: string;
  proactive?: ProactivePreferencesConfig;
}

const VALID_ROLES = new Set<UserRoleMode>(["ejecutivo", "marketing", "soporte", "investigador", "custom"]);
const VALID_STAGES = new Set<OnboardingStage>(["new", "partial", "ready"]);

export function buildDefaultUserConfig(customPrompt: string = "", muteVoice: boolean = false): UserConfig {
  return {
    version: CURRENT_VERSION,
    customPrompt,
    muteVoice,
    installedSkills: [],
    memory: {
      topicsEnabled: true,
      topicsPath: "silvania/temas",
      dailyHistoryPath: "silvania/historial",
      summaryFile: "silvania/memoria_conversacion.json",
    },
    skillsPath: "silvania/skills",
    promptsPath: "silvania/prompts",
    language: "es",
    locale: "es",
    role: "ejecutivo",
    onboarding_stage: "new",
    timezone: "Europe/Madrid",
    profile_dismissed_count: 0,
  };
}

export function isValidUserConfigShape(raw: any): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return (
    "customPrompt" in raw ||
    "agentInstructions" in raw ||
    "version" in raw ||
    "muteVoice" in raw ||
    "installedSkills" in raw ||
    "memory" in raw ||
    "role" in raw
  );
}

export function hasMeaningfulConfigData(cfg?: Partial<UserConfig> | null): boolean {
  if (!cfg || typeof cfg !== "object") return false;
  return Boolean(
    String(cfg.customPrompt || "").trim().length > 0 ||
    (Array.isArray(cfg.installedSkills) && cfg.installedSkills.length > 0) ||
    cfg.muteVoice === true ||
    (cfg.role && cfg.role !== "ejecutivo") ||
    (cfg.onboarding_stage && cfg.onboarding_stage !== "new") ||
    Boolean(String(cfg.custom_role_label || "").trim()) ||
    (cfg.language && cfg.language !== "es") ||
    (cfg.profile_dismissed_count || 0) > 0 ||
    Boolean(cfg.last_profile_prompt_at) ||
    Boolean(cfg.proactive && Object.keys(cfg.proactive).length > 0)
  );
}

export const MAX_CONFIG_BACKUP_SNAPSHOTS = 4;
export const MAX_CORRUPT_CONFIG_SNAPSHOTS = 4;
let snapshotSeq = 0;

function readValidLocalConfigFile(filePath: string): UserConfig | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!isValidUserConfigShape(parsed)) return null;
    return configManager.migrateConfig(parsed);
  } catch {
    return null;
  }
}

function preserveConfigSnapshot(
  userFolder: string,
  sourcePath: string,
  prefix: "config.bak" | "config.corrupt",
  opts: { move?: boolean; maxKeep?: number; saveLatest?: boolean } = {}
): string | null {
  try {
    if (!fs.existsSync(sourcePath)) return null;
    if (!fs.existsSync(userFolder)) fs.mkdirSync(userFolder, { recursive: true });
    snapshotSeq = (snapshotSeq + 1) % 10000;
    const stamp = `${Date.now()}_${String(snapshotSeq).padStart(4, "0")}`;
    const targetPath = path.join(userFolder, `${prefix}.${stamp}.json`);
    if (opts.move) {
      fs.renameSync(sourcePath, targetPath);
    } else {
      fs.copyFileSync(sourcePath, targetPath);
      if (prefix === "config.bak" && opts.saveLatest) {
        fs.copyFileSync(sourcePath, path.join(userFolder, "config.bak.latest.json"));
      }
    }
    const defaultMaxKeep = prefix === "config.corrupt" ? MAX_CORRUPT_CONFIG_SNAPSHOTS : MAX_CONFIG_BACKUP_SNAPSHOTS;
    const maxKeep = Math.max(1, opts.maxKeep ?? defaultMaxKeep);
    const files = fs
      .readdirSync(userFolder)
      .filter((f) => f.startsWith(`${prefix}.`) && f.endsWith(".json") && f !== "config.bak.latest.json")
      .sort()
      .reverse();
    for (const stale of files.slice(maxKeep)) {
      try { fs.unlinkSync(path.join(userFolder, stale)); } catch {}
    }
    return targetPath;
  } catch {
    return null;
  }
}

function writeLatestBackupSnapshot(userFolder: string, configJson: string): void {
  try {
    if (!fs.existsSync(userFolder)) fs.mkdirSync(userFolder, { recursive: true });
    fs.writeFileSync(path.join(userFolder, "config.bak.latest.json"), configJson, "utf8");
  } catch {}
}

function loadLatestValidLocalBackup(userFolder: string): UserConfig | null {
  try {
    if (!fs.existsSync(userFolder)) return null;
    const candidates: string[] = [];
    if (fs.existsSync(path.join(userFolder, "config.bak.latest.json"))) {
      candidates.push("config.bak.latest.json");
    }
    const stamped = fs
      .readdirSync(userFolder)
      .filter((f) => f.startsWith("config.bak.") && f.endsWith(".json") && f !== "config.bak.latest.json")
      .sort()
      .reverse();
    candidates.push(...stamped);
    for (const fname of candidates) {
      try {
        const rawText = fs.readFileSync(path.join(userFolder, fname), "utf8");
        const parsed = JSON.parse(rawText);
        if (isValidUserConfigShape(parsed)) {
          return configManager.migrateConfig(parsed);
        }
      } catch {}
    }
  } catch {}
  return null;
}

export const configManager = {
  /**
   * Resuelve una ruta de carpetas en Drive para el usuario específico.
   */
  async getOrCreateFolderPath(userId: number, pathParts: string[]): Promise<string> {
    return await folderCacheService.getOrCreateFolderPath(userId, pathParts);
  },

  /**
   * Carga la configuración del usuario desde Google Drive, aplicando control de cambios por metadatos (modifiedTime y size).
   */
  async loadConfig(userId: number): Promise<UserConfig> {
    const userFolder = path.join(process.cwd(), "data", `user_${userId}`);
    const localConfigPath = path.join(userFolder, "config.json");
    
    let configObj: UserConfig = buildDefaultUserConfig();

    // Helper interno para resolver fallback local rápido con respaldo y recuperación desde backup/SQLite
    const getLocalFallback = async (): Promise<UserConfig> => {
      try {
        if (fs.existsSync(localConfigPath)) {
          const cachedContent = fs.readFileSync(localConfigPath, "utf8");
          const parsedLocal = JSON.parse(cachedContent);
          if (!isValidUserConfigShape(parsedLocal)) {
            throw new Error("Estructura inválida de config.json local");
          }
          return this.migrateConfig(parsedLocal);
        }
      } catch {
        preserveConfigSnapshot(userFolder, localConfigPath, "config.corrupt", { move: true });
      }

      const bak = loadLatestValidLocalBackup(userFolder);
      if (bak) return bak;

      try {
        const cp = await dbService.getCustomPrompt(userId) || "";
        const mv = await dbService.getMuteVoice(userId) || false;
        return buildDefaultUserConfig(cp, mv);
      } catch {
        return buildDefaultUserConfig();
      }
    };

    // 0. Si el usuario no tiene token vinculado, usar directamente el fallback local sin tocar Drive
    const userToken = await dbService.getUserToken(userId);
    if (!userToken || !userToken.refresh_token) {
      return await getLocalFallback();
    }

    try {
      let silvaniaFolderId = await folderCacheService.getOrCreateFolderPath(userId, "silvania");
      if (isZombieFolder(silvaniaFolderId)) {
        silvaniaFolderId = await folderCacheService.rebootstrapSilvania(userId, silvaniaFolderId);
      }
      const fileName = "config.json";
      
      let searchRes = "";
      try {
        searchRes = await runGog(
          `drive search "name = '${fileName}' and '${silvaniaFolderId}' in parents and trashed = false" --raw-query --json`,
          userId
        );
      } catch (firstSearchErr: any) {
        if (isNotFoundError(firstSearchErr)) {
          silvaniaFolderId = await folderCacheService.rebootstrapSilvania(userId, silvaniaFolderId);
          try {
            searchRes = await runGog(
              `drive search "name = '${fileName}' and '${silvaniaFolderId}' in parents and trashed = false" --raw-query --json`,
              userId
            );
          } catch (secondSearchErr: any) {
            console.warn(`⚠️ [Config Manager] Reintento de búsqueda de config.json falló. Modo offline local:`, secondSearchErr.message);
            return await getLocalFallback();
          }
        } else {
          throw firstSearchErr;
        }
      }
      let parsed: any;
      try {
        parsed = JSON.parse(searchRes);
      } catch (searchParseErr: any) {
        throw new Error(`Respuesta JSON inválida de Drive al buscar config.json: ${searchParseErr?.message || searchParseErr}`);
      }
      if (!parsed || (!Array.isArray(parsed) && !Array.isArray(parsed.files))) {
        throw new Error("Estructura inesperada de Drive al buscar config.json.");
      }
      const files = parsed.files || (Array.isArray(parsed) ? parsed : []);

      if (files.length === 0) {
        const recoveredLocal = readValidLocalConfigFile(localConfigPath) || loadLatestValidLocalBackup(userFolder);
        if (recoveredLocal) {
          console.warn(`📦 [Config Manager] Restaurando config.json hacia Drive desde copia local válida para actor=${formatSafeUserAlias(userId)}...`);
          configObj = recoveredLocal;
          await this.saveConfig(userId, configObj);
        } else {
          console.log(`📦 [Config Manager] Creando config.json por defecto en Drive para actor=${formatSafeUserAlias(userId)}...`);
          try {
            const cp = await dbService.getCustomPrompt(userId) || "";
            const mv = await dbService.getMuteVoice(userId) || false;
            configObj.customPrompt = cp;
            configObj.muteVoice = mv;
          } catch {}
          // Nunca usar allowReset en flujos automáticos; si el usuario no tenía estado previo, saveConfig permite inicializar.
          await this.saveConfig(userId, configObj);
        }
      } else {
        const driveFile = files[0];
        const driveModifiedTime = driveFile.modifiedTime || "";
        const driveSize = driveFile.size !== undefined ? Number(driveFile.size) : 0;

        // 1. Control de cambios: verificar metadatos guardados en la DB
        let isCacheValid = false;
        try {
          const syncInfo = await dbService.getConfigSyncInfo(userId);
          const isFilePresentLocally = fs.existsSync(localConfigPath);
          
          if (isFilePresentLocally && syncInfo.lastSyncTime === driveModifiedTime && syncInfo.lastSyncSize === driveSize) {
            console.log(`⚡ [Config Manager] Evitando descarga de config.json para actor=${formatSafeUserAlias(userId)}: los metadatos coinciden (sin cambios).`);
            isCacheValid = true;
          }
        } catch (syncErr: any) {
          console.warn("⚠️ Error leyendo metadatos de sincronización de DB:", syncErr.message);
        }

        if (isCacheValid) {
          // Leer de la caché local aislada
          try {
            const cachedContent = fs.readFileSync(localConfigPath, "utf8");
            const parsedCached = JSON.parse(cachedContent);
            if (!isValidUserConfigShape(parsedCached)) {
              throw new Error("Caché local con estructura inválida");
            }
            configObj = parsedCached;
            if (!configObj.version || configObj.version < CURRENT_VERSION || !configObj.role || !configObj.onboarding_stage) {
              configObj = this.migrateConfig(configObj);
              await this.saveConfig(userId, configObj);
            }
          } catch (readErr: any) {
            console.warn("⚠️ Caché local corrupta o inválida, respaldando y descargando de Drive:", readErr.message);
            preserveConfigSnapshot(userFolder, localConfigPath, "config.corrupt", { move: true });
            isCacheValid = false;
          }
        }

        if (!isCacheValid) {
          // 2. Descargar el archivo desde Google Drive
          if (!fs.existsSync(userFolder)) {
            fs.mkdirSync(userFolder, { recursive: true });
          }

          const tempName = `download_config_${userId}.json`;
          const tempPath = path.join(process.cwd(), "temp", tempName);
          if (!fs.existsSync(path.dirname(tempPath))) {
            fs.mkdirSync(path.dirname(tempPath), { recursive: true });
          }
          
          await runGog(`drive download ${driveFile.id} --out="${tempPath}"`, userId);
          const downloadedPath = tempPath;
          
          if (fs.existsSync(downloadedPath)) {
            const content = fs.readFileSync(downloadedPath, "utf8");
            try {
              const parsedRemote = JSON.parse(content);
              if (!isValidUserConfigShape(parsedRemote)) {
                throw new Error("config.json descargado no tiene estructura válida");
              }
              configObj = parsedRemote;

              if (fs.existsSync(localConfigPath)) {
                preserveConfigSnapshot(userFolder, localConfigPath, "config.bak");
              }
              // Guardar en la caché local aislada y mantener copia .bak.latest validada
              fs.writeFileSync(localConfigPath, content, "utf8");
              writeLatestBackupSnapshot(userFolder, content);
              
              // Registrar metadatos de sincronización
              await dbService.setConfigSyncInfo(userId, driveModifiedTime, driveSize);

              // Migrar esquema si es necesario
              if (!configObj.version || configObj.version < CURRENT_VERSION) {
                console.log(`📦 [Config Manager] Migrando configuración de versión ${configObj.version || 0} a ${CURRENT_VERSION}`);
                configObj = this.migrateConfig(configObj);
                await this.saveConfig(userId, configObj);
              }
            } catch (e: any) {
              console.error("❌ [Config Manager] Error de parseo/validación en config.json descargado:", e.message);
              throw e;
            } finally {
              try { fs.unlinkSync(downloadedPath); } catch {}
            }
          } else {
            throw new Error("El archivo descargado no se encontró en la ruta temporal.");
          }
        }
      }

      // Sincronizar a caché local de DB
      await dbService.setCustomPrompt(userId, configObj.customPrompt || "");
      await dbService.setMuteVoice(userId, !!configObj.muteVoice);

      return configObj;
    } catch (err: any) {
      const errMsg = err.message || "";
      const isAuthError =
        errMsg.includes("Tu sesión de Google expiró") ||
        errMsg.includes("invalid_grant") ||
        errMsg.includes("unauthorized_client") ||
        errMsg.includes("expiró") ||
        errMsg.includes("revocada");

      // Solo registrar alerta crítica si NO es un error ordinario de autenticación / token expirado
      if (!isAuthError) {
        await criticalLogService.logCritical(
          "Fallo Carga Configuración",
          `No se pudo cargar la configuración de Drive para actor=${formatSafeUserAlias(userId)}. Se utilizó fallback seguro. Error: ${formatSafeErrorForLog(errMsg)}`
        );
      } else {
        console.warn(`⚠️ [Config Manager] Sesión de Google expirada o no válida para actor=${formatSafeUserAlias(userId)}, usando fallback seguro.`);
      }

      return await getLocalFallback();
    }
  },

  /**
   * Guarda la configuración del usuario en caché local aislada y en Google Drive de forma persistente,
   * conservando respaldo previo y bloqueando escrituras destructivas por defecto.
   */
  async saveConfig(userId: number, config: UserConfig, opts?: { allowReset?: boolean }): Promise<void> {
    const normalized = this.migrateConfig(config);
    const userFolder = path.join(process.cwd(), "data", `user_${userId}`);
    const localConfigPath = path.join(userFolder, "config.json");
    const configStr = JSON.stringify(normalized, null, 2);

    // Verificar que no estemos sobrescribiendo con una configuración por defecto vacía un estado previo real
    let prevValid: UserConfig | null = null;
    try {
      if (fs.existsSync(localConfigPath)) {
        const parsedPrev = JSON.parse(fs.readFileSync(localConfigPath, "utf8"));
        if (isValidUserConfigShape(parsedPrev)) {
          prevValid = this.migrateConfig(parsedPrev);
        }
      }
    } catch {}
    if (!prevValid) {
      prevValid = loadLatestValidLocalBackup(userFolder);
    }
    const prevSqlitePrompt = await dbService.getCustomPrompt(userId).catch(() => "");
    const hadRichPreviousState = Boolean(
      (prevValid && hasMeaningfulConfigData(prevValid)) ||
      String(prevSqlitePrompt || "").trim().length > 0
    );

    if (hadRichPreviousState && !hasMeaningfulConfigData(normalized) && !opts?.allowReset) {
      await criticalLogService.logCritical(
        "Escritura Destructiva Bloqueada",
        `Bloqueado guardado de config por defecto vacía para actor=${formatSafeUserAlias(userId)} (se conserva versión anterior).`
      ).catch(() => {});
      throw new Error("Escritura destructiva bloqueada: se conserva la configuración anterior válida.");
    }

    try {
      if (!fs.existsSync(userFolder)) {
        fs.mkdirSync(userFolder, { recursive: true });
      }
      if (fs.existsSync(localConfigPath) && prevValid) {
        const currentDisk = fs.readFileSync(localConfigPath, "utf8");
        if (currentDisk !== configStr) {
          preserveConfigSnapshot(userFolder, localConfigPath, "config.bak");
        }
      }
      fs.writeFileSync(localConfigPath, configStr, "utf8");
      writeLatestBackupSnapshot(userFolder, configStr);
      await dbService.setCustomPrompt(userId, normalized.customPrompt || "");
      await dbService.setMuteVoice(userId, !!normalized.muteVoice);
    } catch (localErr: any) {
      console.warn(`⚠️ [Config Manager] Error guardando caché local config.json para actor=${formatSafeUserAlias(userId)}:`, formatSafeErrorForLog(localErr));
    }

    const userToken = await dbService.getUserToken(userId);
    if (!userToken || !userToken.refresh_token) {
      return;
    }

    try {
      let silvaniaFolderId = await folderCacheService.getOrCreateFolderPath(userId, "silvania");
      if (isZombieFolder(silvaniaFolderId)) {
        silvaniaFolderId = await folderCacheService.rebootstrapSilvania(userId, silvaniaFolderId);
      }
      const fileName = "config.json";
      
      const tempName = `config_${userId}.json`;
      const tempPath = path.join(process.cwd(), "temp", tempName);
      if (!fs.existsSync(path.dirname(tempPath))) {
        fs.mkdirSync(path.dirname(tempPath), { recursive: true });
      }
      fs.writeFileSync(tempPath, configStr, "utf8");
      
      // Subir o reemplazar configuración con recovery 404 de 1 solo reintento
      let uploadRes = "";
      try {
        uploadRes = await driveMemoryService.uploadOrReplace(userId, tempPath, fileName, silvaniaFolderId);
      } catch (firstUploadErr: any) {
        if (isNotFoundError(firstUploadErr)) {
          silvaniaFolderId = await folderCacheService.rebootstrapSilvania(userId, silvaniaFolderId);
          try {
            uploadRes = await driveMemoryService.uploadOrReplace(userId, tempPath, fileName, silvaniaFolderId);
          } catch (retryUploadErr: any) {
            console.warn(`⚠️ [Config Manager] Reintento de subida de config.json falló. Modo offline local:`, retryUploadErr.message);
            // Degradar a caché local SIN más uploads a ese parent en el mismo proceso
          }
        } else {
          throw firstUploadErr;
        }
      }
      try { fs.unlinkSync(tempPath); } catch {}

      if (uploadRes) {
        // Consultar y actualizar metadatos locales de sincronización tras la subida exitosa (solo si no es zombi)
        if (!isZombieFolder(silvaniaFolderId)) {
          try {
            const checkRes = await runGog(
              `drive search "name = '${fileName}' and '${silvaniaFolderId}' in parents and trashed = false" --raw-query --json`,
              userId
            );
            const checkParsed = JSON.parse(checkRes);
            const checkFiles = checkParsed?.files || [];
            if (checkFiles.length > 0) {
              const f = checkFiles[0];
              await dbService.setConfigSyncInfo(userId, f.modifiedTime || "", f.size !== undefined ? Number(f.size) : 0);
            }
          } catch (syncErr: any) {
            console.warn("⚠️ Error registrando metadatos de sincronización tras guardar:", syncErr?.message || syncErr);
          }
        }
        console.log(`✅ [Config Manager] Configuración guardada en Drive y caché local para actor=${formatSafeUserAlias(userId)}.`);
      } else {
        console.log(`ℹ️ [Config Manager] Configuración guardada en caché local para actor=${formatSafeUserAlias(userId)} (Drive en modo offline/degradado).`);
      }
    } catch (err: any) {
      const errMsg = err.message || "";
      const isAuthError =
        errMsg.includes("Tu sesión de Google expiró") ||
        errMsg.includes("invalid_grant") ||
        errMsg.includes("unauthorized_client") ||
        errMsg.includes("expiró") ||
        errMsg.includes("revocada");

      if (!isAuthError) {
        await criticalLogService.logCritical(
          "Fallo Guardado Configuración",
          `No se pudo guardar la configuración de Drive para actor=${formatSafeUserAlias(userId)}. Error: ${formatSafeErrorForLog(errMsg)}`
        );
      } else {
        console.warn(`⚠️ [Config Manager] No se pudo guardar config en Drive para actor=${formatSafeUserAlias(userId)} (sesión expirada). Guardado en caché local.`);
      }
    }
  },

  /**
   * Actualiza parcialmente campos de config.json sin sobreescribir propiedades existentes
   * ni perder datos si el archivo local está corrupto.
   */
  async updateConfigFields(
    userId: number,
    patch: Partial<UserConfig>,
    opts?: { skipDrive?: boolean; allowReset?: boolean }
  ): Promise<UserConfig> {
    const userFolder = path.join(process.cwd(), "data", `user_${userId}`);
    const localConfigPath = path.join(userFolder, "config.json");
    let current: UserConfig | null = null;
    let localWasCorrupt = false;

    if (fs.existsSync(localConfigPath)) {
      try {
        const parsedLocal = JSON.parse(fs.readFileSync(localConfigPath, "utf8"));
        if (!isValidUserConfigShape(parsedLocal)) {
          throw new Error("Estructura inválida de config.json local");
        }
        current = this.migrateConfig(parsedLocal);
      } catch (err: any) {
        localWasCorrupt = true;
        preserveConfigSnapshot(userFolder, localConfigPath, "config.corrupt", { move: true });
        await criticalLogService.logCritical(
          "Configuración Local Corrupta",
          `config.json local corrupto para usuario ${userId}; archivo movido a respaldo (${err?.message || "parse_error"}).`
        ).catch(() => {});
      }
    }

    if (!current) {
      // 1. Intentar recuperación validada desde copia local (.bak)
      const bak = loadLatestValidLocalBackup(userFolder);
      if (bak) {
        current = bak;
      } else if (!opts?.skipDrive) {
        // 2. Intentar recuperación desde Drive si hay token vinculado
        const userToken = await dbService.getUserToken(userId).catch(() => null);
        if (userToken?.refresh_token) {
          const loaded = await this.loadConfig(userId);
          if (hasMeaningfulConfigData(loaded) || fs.existsSync(localConfigPath)) {
            current = loaded;
          }
        }
      }
    }

    if (!current) {
      // 3. Intentar recuperación validada desde SQLite antes de rendirse
      const [cp, mv, syncInfo] = await Promise.all([
        dbService.getCustomPrompt(userId).catch(() => ""),
        dbService.getMuteVoice(userId).catch(() => false),
        dbService.getConfigSyncInfo(userId).catch(() => ({ lastSyncTime: null, lastSyncSize: null })),
      ]);
      const hasRecoveredSqlite = Boolean(String(cp || "").trim().length > 0 || mv);

      if (localWasCorrupt && !hasRecoveredSqlite) {
        throw new Error(
          "Recuperación fallida: config.json local corrupto sin copia .bak, Drive ni respaldo SQLite válido; se bloquea escritura para evitar sobrescribir Drive."
        );
      }
      if (!localWasCorrupt && syncInfo.lastSyncTime && !hasRecoveredSqlite && !opts?.allowReset) {
        throw new Error(
          "Base de configuración ausente tras sincronización previa sin recuperación válida; se bloquea escritura por seguridad."
        );
      }
      current = buildDefaultUserConfig(cp || "", Boolean(mv));
    }

    const updated = this.migrateConfig({
      ...current,
      ...patch,
      memory: patch.memory ? { ...(current.memory || {}), ...patch.memory } : current.memory,
    });

    if (opts?.skipDrive) {
      if (!fs.existsSync(userFolder)) fs.mkdirSync(userFolder, { recursive: true });
      if (fs.existsSync(localConfigPath)) {
        preserveConfigSnapshot(userFolder, localConfigPath, "config.bak");
      }
      const nextJson = JSON.stringify(updated, null, 2);
      fs.writeFileSync(localConfigPath, nextJson, "utf8");
      writeLatestBackupSnapshot(userFolder, nextJson);
      await dbService.setCustomPrompt(userId, updated.customPrompt || "").catch(() => {});
      await dbService.setMuteVoice(userId, !!updated.muteVoice).catch(() => {});
      return updated;
    }

    await this.saveConfig(userId, updated, { allowReset: opts?.allowReset });
    return updated;
  },

  /**
   * Función para realizar conversiones automáticas de esquema de configuración (compatible v2 -> v3).
   */
  migrateConfig(oldConfig: any): UserConfig {
    const raw = oldConfig || {};
    const rawRole = String(raw.role || "").trim().toLowerCase() as UserRoleMode;
    const rawStage = String(raw.onboarding_stage || "").trim().toLowerCase() as OnboardingStage;

    return {
      version: CURRENT_VERSION,
      customPrompt: raw.customPrompt || raw.agentInstructions || "",
      muteVoice: !!(raw.muteVoice),
      installedSkills: Array.isArray(raw.installedSkills) ? raw.installedSkills : [],
      memory: {
        topicsEnabled: raw.memory?.topicsEnabled !== undefined ? raw.memory.topicsEnabled : true,
        topicsPath: raw.memory?.topicsPath || "silvania/temas",
        dailyHistoryPath: raw.memory?.dailyHistoryPath || "silvania/historial",
        summaryFile: raw.memory?.summaryFile || "silvania/memoria_conversacion.json"
      },
      skillsPath: raw.skillsPath || "silvania/skills",
      promptsPath: raw.promptsPath || "silvania/prompts",
      language: raw.language || raw.locale || "es",
      locale: raw.locale || raw.language || "es",
      role: VALID_ROLES.has(rawRole) ? rawRole : "ejecutivo",
      ...(raw.custom_role_label ? { custom_role_label: String(raw.custom_role_label).trim() } : {}),
      onboarding_stage: VALID_STAGES.has(rawStage) ? rawStage : "new",
      timezone: raw.timezone || "Europe/Madrid",
      profile_dismissed_count: Number.isFinite(Number(raw.profile_dismissed_count))
        ? Math.max(0, Number(raw.profile_dismissed_count))
        : 0,
      ...(raw.last_profile_prompt_at ? { last_profile_prompt_at: String(raw.last_profile_prompt_at) } : {}),
      ...(raw.proactive && typeof raw.proactive === "object" && !Array.isArray(raw.proactive)
        ? { proactive: sanitizeProactiveConfig(raw.proactive) }
        : {}),
    };
  }
};

function sanitizeProactiveConfig(raw: any): ProactivePreferencesConfig {
  const clampInt = (val: any, min: number, max: number): number | undefined => {
    const n = Number(val);
    if (!Number.isFinite(n)) return undefined;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  const out: ProactivePreferencesConfig = {};
  if (typeof raw.noticesPaused === "boolean") out.noticesPaused = raw.noticesPaused;
  if (typeof raw.timezone === "string" && raw.timezone.trim()) out.timezone = raw.timezone.trim().slice(0, 64);
  if (typeof raw.briefingEnabled === "boolean") out.briefingEnabled = raw.briefingEnabled;
  const bh = clampInt(raw.briefingHour, 0, 23);
  if (bh !== undefined) out.briefingHour = bh;
  const bm = clampInt(raw.briefingMinute, 0, 59);
  if (bm !== undefined) out.briefingMinute = bm;
  if (typeof raw.quietHoursCustom === "boolean") out.quietHoursCustom = raw.quietHoursCustom;
  if (typeof raw.morningEnabled === "boolean") out.morningEnabled = raw.morningEnabled;
  const mh = clampInt(raw.morningHour, 0, 23);
  if (mh !== undefined) out.morningHour = mh;
  const mm = clampInt(raw.morningMinute, 0, 59);
  if (mm !== undefined) out.morningMinute = mm;
  if (typeof raw.eveningEnabled === "boolean") out.eveningEnabled = raw.eveningEnabled;
  const eh = clampInt(raw.eveningHour, 0, 23);
  if (eh !== undefined) out.eveningHour = eh;
  const em = clampInt(raw.eveningMinute, 0, 59);
  if (em !== undefined) out.eveningMinute = em;
  const qs = clampInt(raw.quietStartHour, 0, 23);
  if (qs !== undefined) out.quietStartHour = qs;
  const qe = clampInt(raw.quietEndHour, 0, 23);
  if (qe !== undefined) out.quietEndHour = qe;
  const lm = clampInt(raw.eventLeadNoReplyMinutes, 5, 1440);
  if (lm !== undefined) out.eventLeadNoReplyMinutes = lm;
  const bd = clampInt(raw.eventBudgetFollowupDays, 1, 30);
  if (bd !== undefined) out.eventBudgetFollowupDays = bd;
  if (raw.enabledEvents && typeof raw.enabledEvents === "object" && !Array.isArray(raw.enabledEvents)) {
    const cleaned: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(raw.enabledEvents)) {
      if (typeof v === "boolean" && /^[a-z0-9_]{2,40}$/.test(k)) cleaned[k] = v;
    }
    if (Object.keys(cleaned).length > 0) out.enabledEvents = cleaned;
  }
  if (typeof raw.rulesSummary === "string" && raw.rulesSummary.trim()) {
    out.rulesSummary = raw.rulesSummary.trim().slice(0, 600);
  }
  return out;
}
