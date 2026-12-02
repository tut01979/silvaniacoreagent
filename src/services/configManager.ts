import { dbService } from "../database/db.js";
import { runGog } from "../tools/gogWrapper.js";
import { criticalLogService } from "./criticalLog.js";
import { folderCacheService, isNotFoundError, isZombieFolder } from "./folderCache.js";
import { driveMemoryService } from "./driveMemory.js";
import fs from "fs";
import path from "path";

const CURRENT_VERSION = 3;

export type UserRoleMode = "ejecutivo" | "marketing" | "soporte" | "investigador" | "custom";
export type OnboardingStage = "new" | "partial" | "ready";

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

    // Helper interno para resolver fallback local rápido
    const getLocalFallback = async (): Promise<UserConfig> => {
      try {
        if (fs.existsSync(localConfigPath)) {
          const cachedContent = fs.readFileSync(localConfigPath, "utf8");
          return this.migrateConfig(JSON.parse(cachedContent));
        }
      } catch {}

      try {
        const cp = await dbService.getCustomPrompt(userId) || "";
        const mv = await dbService.getMuteVoice(userId) || false;
        return buildDefaultUserConfig(cp, mv);
      } catch (dbErr: any) {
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
      const parsed = JSON.parse(searchRes);
      const files = parsed.files || (Array.isArray(parsed) ? parsed : []);
      
      if (files.length === 0) {
        console.log(`📦 [Config Manager] Creando config.json por defecto en Drive para usuario ${userId}...`);
        
        // Cargar valores iniciales del caché local si ya existen
        try {
          const cp = await dbService.getCustomPrompt(userId) || "";
          const mv = await dbService.getMuteVoice(userId) || false;
          configObj.customPrompt = cp;
          configObj.muteVoice = mv;
        } catch {}
        
        await this.saveConfig(userId, configObj);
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
            console.log(`⚡ [Config Manager] Evitando descarga de config.json para ${userId}: los metadatos coinciden (sin cambios).`);
            isCacheValid = true;
          }
        } catch (syncErr: any) {
          console.warn("⚠️ Error leyendo metadatos de sincronización de DB:", syncErr.message);
        }

        if (isCacheValid) {
          // Leer de la caché local aislada
          try {
            const cachedContent = fs.readFileSync(localConfigPath, "utf8");
            configObj = JSON.parse(cachedContent);
            if (!configObj.version || configObj.version < CURRENT_VERSION || !configObj.role || !configObj.onboarding_stage) {
              configObj = this.migrateConfig(configObj);
              await this.saveConfig(userId, configObj);
            }
          } catch (readErr: any) {
            console.warn("⚠️ Falló lectura de caché local aislada, procediendo a descargar de Drive:", readErr.message);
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
              configObj = JSON.parse(content);
              
              // Guardar en la caché local aislada
              fs.writeFileSync(localConfigPath, content, "utf8");
              
              // Registrar metadatos de sincronización
              await dbService.setConfigSyncInfo(userId, driveModifiedTime, driveSize);

              // Migrar esquema si es necesario
              if (!configObj.version || configObj.version < CURRENT_VERSION) {
                console.log(`📦 [Config Manager] Migrando configuración de versión ${configObj.version || 0} a ${CURRENT_VERSION}`);
                configObj = this.migrateConfig(configObj);
                await this.saveConfig(userId, configObj);
              }
            } catch (e: any) {
              console.error("❌ [Config Manager] Error de parseo en config.json descargado:", e.message);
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
          `No se pudo cargar la configuración de Drive para usuario ${userId}. Se utilizó fallback seguro. Error: ${errMsg}`
        );
      } else {
        console.warn(`⚠️ [Config Manager] Sesión de Google expirada o no válida para usuario ${userId}, usando fallback seguro.`);
      }

      return await getLocalFallback();
    }
  },

  /**
   * Guarda la configuración del usuario en caché local aislada y en Google Drive de forma persistente.
   */
  async saveConfig(userId: number, config: UserConfig): Promise<void> {
    const normalized = this.migrateConfig(config);
    const userFolder = path.join(process.cwd(), "data", `user_${userId}`);
    const localConfigPath = path.join(userFolder, "config.json");
    const configStr = JSON.stringify(normalized, null, 2);

    try {
      if (!fs.existsSync(userFolder)) {
        fs.mkdirSync(userFolder, { recursive: true });
      }
      fs.writeFileSync(localConfigPath, configStr, "utf8");
      await dbService.setCustomPrompt(userId, normalized.customPrompt || "");
      await dbService.setMuteVoice(userId, !!normalized.muteVoice);
    } catch (localErr: any) {
      console.warn(`⚠️ [Config Manager] Error guardando caché local config.json para ${userId}:`, localErr.message);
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
            const checkFiles = checkParsed.files || [];
            if (checkFiles.length > 0) {
              const f = checkFiles[0];
              await dbService.setConfigSyncInfo(userId, f.modifiedTime || "", f.size !== undefined ? Number(f.size) : 0);
            }
          } catch (syncErr: any) {
            console.warn("⚠️ Error registrando metadatos de sincronización tras guardar:", syncErr.message);
          }
        }
        console.log(`✅ [Config Manager] Configuración guardada en Drive y caché local para usuario ${userId}.`);
      } else {
        console.log(`ℹ️ [Config Manager] Configuración guardada en caché local para usuario ${userId} (Drive en modo offline/degradado).`);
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
          `No se pudo guardar la configuración de Drive para usuario ${userId}. Error: ${errMsg}`
        );
      } else {
        console.warn(`⚠️ [Config Manager] No se pudo guardar config en Drive para ${userId} (sesión expirada). Guardado en caché local.`);
      }
    }
  },

  /**
   * Actualiza parcialmente campos de config.json sin sobreescribir propiedades existentes (customPrompt, skills, memory, etc.).
   */
  async updateConfigFields(
    userId: number,
    patch: Partial<UserConfig>,
    opts?: { skipDrive?: boolean }
  ): Promise<UserConfig> {
    const userFolder = path.join(process.cwd(), "data", `user_${userId}`);
    const localConfigPath = path.join(userFolder, "config.json");
    let current: UserConfig;
    try {
      if (fs.existsSync(localConfigPath)) {
        current = this.migrateConfig(JSON.parse(fs.readFileSync(localConfigPath, "utf8")));
      } else {
        current = opts?.skipDrive ? buildDefaultUserConfig() : await this.loadConfig(userId);
      }
    } catch {
      current = buildDefaultUserConfig();
    }

    const updated = this.migrateConfig({
      ...current,
      ...patch,
      memory: patch.memory ? { ...(current.memory || {}), ...patch.memory } : current.memory,
    });

    if (opts?.skipDrive) {
      if (!fs.existsSync(userFolder)) fs.mkdirSync(userFolder, { recursive: true });
      fs.writeFileSync(localConfigPath, JSON.stringify(updated, null, 2), "utf8");
      return updated;
    }

    await this.saveConfig(userId, updated);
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
    };
  }
};
