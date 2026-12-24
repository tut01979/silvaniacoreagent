import { execFile, execFileSync } from "child_process";
import util from "util";
import path from "path";
import fs from "fs";
import { userContextStore } from "../services/context.js";
import { dbService } from "../database/db.js";
import { config } from "../config/config.js";
import { getGoogleCredentials, getGoogleOAuthRedirectUri } from "../services/authHelper.js";
import { formatSafeErrorForLog, formatSafeOpaqueRef, formatSafeUserAlias } from "../services/security.js";

const execFilePromise = util.promisify(execFile);
const GOG_PATH = process.platform === "win32" ? "bin\\gog.exe" : "./bin/gog";
const gogUserLocks = new Map<number, Promise<void>>();

async function withUserGogLock<T>(userId: number, fn: () => Promise<T>): Promise<T> {
  const prev = gogUserLocks.get(userId) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  gogUserLocks.set(userId, prev.catch(() => {}).then(() => current));
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (gogUserLocks.get(userId) === current) {
      gogUserLocks.delete(userId);
    }
  }
}

/**
 * Tokeniza comandos de `gog` en array `argv` seguro para `execFile(..., { shell: false })`,
 * evitando cualquier interpretación de shell (cmd.exe / /bin/sh) sobre metacaracteres.
 */
export function tokenizeGogCommand(command: string): string[] {
  let working = String(command || "").trim();
  if (!working) return [];

  const placeholderPrefix = "__GOG_VALUES_JSON_PLACEHOLDER_";
  const extractedJsonArgs = new Map<string, string>();
  let phIdx = 0;

  // Extraer bloques `--values-json '...'` (pueden contener apóstrofes en nombres como d'Alzira, '+34... o escape POSIX '\'' )
  working = working.replace(/--values-json\s+'([\s\S]*?)'(?=\s+--|\s*$)/g, (_m, jsonPayload: string) => {
    const key = `${placeholderPrefix}${phIdx++}__`;
    const normalizedPayload = jsonPayload.replace(/'\\''/g, "'");
    extractedJsonArgs.set(key, normalizedPayload);
    return `--values-json ${key}`;
  });

  const tokens: string[] = [];
  let buf = "";
  let inQuote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < working.length; i++) {
    const ch = working[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < working.length && working[i + 1] === inQuote) {
        buf += working[i + 1];
        i++;
        hasToken = true;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        buf += ch;
        hasToken = true;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(extractedJsonArgs.get(buf) ?? buf);
        buf = "";
        hasToken = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      hasToken = true;
      continue;
    }

    buf += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(extractedJsonArgs.get(buf) ?? buf);
  }

  return tokens;
}

// Función para limpiar códigos ANSI de la terminal
export function stripAnsi(text: string): string {
  return text.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, "");
}

function sanitizeGogLogText(text: string): string {
  return String(text || "")
    .replace(/--account=\S+/gi, "--account=[redacted]")
    .replace(/--values-json\s+[^\s]+/gi, "--values-json [redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .slice(0, 500);
}

export async function runGogRaw(command: string, customEnv?: any): Promise<string> {
  const gogPath = path.join(process.cwd(), "bin", process.platform === "win32" ? "gog.exe" : "gog");
  const argv = tokenizeGogCommand(command);
  if (argv.length === 0) {
    throw new Error("Comando gog vacío o inválido.");
  }
  const safeCmdSummary = argv.slice(0, 2).join(" ");
  
  // Redirigir APPDATA al directorio local 'data' para persistencia v1.3
  const localDataPath = path.join(process.cwd(), "data");
  const envToUse = customEnv || { 
    ...process.env, 
    APPDATA: localDataPath,
    HOME: localDataPath, 
    USERPROFILE: localDataPath,
    GOG_KEYRING_PASSWORD: process.env.GOG_KEYRING_PASSWORD || "silvaniacoreagent"
  };

  console.log(`🔧 [gog] Ejecutando (shell:false): ${argv.slice(0, 3).join(" ")} ...`);
  try {
    const { stdout } = await execFilePromise(gogPath, argv, { 
      timeout: 60000, 
      maxBuffer: 1024 * 1024,
      env: envToUse,
      shell: false,
      windowsHide: true,
    });
    let output = stripAnsi(stdout || "").trim();
    
    // Si el comando pedía JSON, intentamos extraer el bloque JSON (objeto o array)
    if (command.includes("--json")) {
      const startBracket = output.indexOf("[");
      const startBrace = output.indexOf("{");
      
      let start = -1;
      let end = -1;
      
      if (startBracket !== -1 && (startBrace === -1 || startBracket < startBrace)) {
        start = startBracket;
        end = output.lastIndexOf("]");
      } else if (startBrace !== -1) {
        start = startBrace;
        end = output.lastIndexOf("}");
      }

      if (start !== -1 && end !== -1 && end > start) {
        output = output.substring(start, end + 1);
      }
    }
    
    return output;
  } catch (err: any) {
    const errorOutput = stripAnsi(err.stdout || err.stderr || err.message);
    console.error(`❌ [gog] Error en comando [${safeCmdSummary}]: ${sanitizeGogLogText(errorOutput)}`);
    
    const lowerOutput = errorOutput.toLowerCase();
    if (
      lowerOutput.includes("invalid_grant") ||
      lowerOutput.includes("unauthorized_client") ||
      lowerOutput.includes("token has been expired") ||
      lowerOutput.includes("token has been revoked") ||
      lowerOutput.includes("401") ||
      lowerOutput.includes("unauthorized") ||
      lowerOutput.includes("unauthenticated")
    ) {
      throw new Error(
        "Tu sesión de Google expiró o fue revocada. Usa /auth una vez."
      );
    }
    if (
      lowerOutput.includes("insufficientpermissions") ||
      lowerOutput.includes("insufficient_scope") ||
      lowerOutput.includes("insufficient permission") ||
      lowerOutput.includes("scope_insufficient") ||
      lowerOutput.includes("access_denied") ||
      lowerOutput.includes("403")
    ) {
      throw new Error(
        "Tu sesión de Google expiró o fue revocada. Usa /auth una vez."
      );
    }

    // Si falló pero devolvió algo que parece JSON, intentamos extraer el mensaje
    if (errorOutput.includes("{") || errorOutput.includes("[")) {
      try {
        const start = errorOutput.indexOf("{") !== -1 ? errorOutput.indexOf("{") : errorOutput.indexOf("[");
        const parsed = JSON.parse(errorOutput.substring(start));
        if (parsed && parsed.error && parsed.error.message) {
          const msg = parsed.error.message;
          const lowerMsg = msg.toLowerCase();
          if (
            lowerMsg.includes("insufficient") ||
            lowerMsg.includes("scope") ||
            lowerMsg.includes("permission")
          ) {
            throw new Error(
              "Tu sesión de Google expiró o fue revocada. Usa /auth una vez."
            );
          }
          throw new Error(msg);
        }
      } catch (e: any) {
        if (e && e.message && e.message.includes("Tu sesión de Google")) throw e;
      }
    }
    
    throw new Error(errorOutput);
  }
}

export function preprocessWorkspaceCommand(command: string): string {
  let clean = command.trim();
  const now = new Date();
  
  // Asegurar que drive rm use --force para evitar prompt interactivo
  if ((clean.startsWith("drive rm ") || clean.startsWith("drive remove ")) && !clean.includes("--force")) {
    clean += " --force";
  }
  
  // Normalizar drive mv -> drive move
  if (clean.startsWith("drive mv ")) {
    clean = clean.replace("drive mv ", "drive move ");
  }
  
  // Si el comando ya tiene --json o --format=json, lo normalizamos a --json
  if (clean.includes("--format=json")) {
    clean = clean.replace("--format=json", "--json");
  }

  // Prevenir IDs inválidos como "." o vacío
  // gog a veces interpreta un punto como el directorio actual, lo que rompe la API de Drive
  clean = clean.replace(/--parent=[\s"']*(\.)[\s"']*/g, '');
  clean = clean.replace(/--parent\s+[\s"']*(\.)[\s"']*/g, '');

  // Reemplazar palabras clave de tiempo por filtros de Gmail/Calendar
  if (clean.includes("gmail") || clean.includes("calendar ls")) {
    const todayStr = now.toISOString().split("T")[0].replace(/-/g, "/");
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split("T")[0].replace(/-/g, "/");

    if (clean.includes("--today")) {
      clean = clean.replace("--today", "");
      if (clean.includes("gmail")) {
        clean += ` "after:${yesterdayStr}"`;
      } else {
        clean += ` --from=${todayStr} --to=${todayStr}`;
      }
    }
  }

  // Corregir sintaxis común de drive move/mkdir/upload
  if (clean.startsWith("drive move") || clean.startsWith("drive mkdir") || clean.startsWith("drive upload")) {
    // Normalizar --parent <id> a --parent=<id> y --name <val> a --name=<val>
    clean = clean.replace(/--parent\s+("([^"]+)"|(\S+))/g, '--parent=$1');
    clean = clean.replace(/--name\s+("([^"]+)"|(\S+))/g, '--name=$1');
    
    const parts = clean.match(/"[^"]+"|\S+/g) || [];
    // drive move <id> <parent_id> -> drive move <id> --parent=<parent_id>
    if (clean.startsWith("drive move") && parts.length === 4 && !parts[3].startsWith("--")) {
       clean = `drive move ${parts[2]} --parent=${parts[3]}`;
    }
    // drive mkdir "name" <parent_id> -> drive mkdir "name" --parent=<parent_id>
    if (clean.startsWith("drive mkdir") && parts.length === 4 && !parts[3].startsWith("--")) {
       clean = `drive mkdir ${parts[2]} --parent=${parts[3]}`;
    }
  }

  // gog drive search: normalizar sintaxis
  if (clean.includes("drive search")) {
    if (clean.includes("--raw-query=")) {
      clean = clean.replace(/--raw-query\s*=\s*("([^"]+)"|(\S+))/g, '$1 --raw-query');
    }
    if (clean.includes("--query=")) {
      clean = clean.replace(/--query\s*=\s*("([^"]+)"|(\S+))/g, '$1');
    }
    if (!clean.includes("--json") && !clean.includes("-j")) {
      clean += " --json";
    }
  }

  // gog gmail search: asegurar --json
  if (clean.startsWith("gmail search")) {
    if (!clean.includes("--json")) clean += " --json";
  }

  if (clean === "drive ls" || clean === "drive list") {
    clean = `drive search "'root' in parents and trashed = false" --raw-query --json --max=1000`; // Por defecto listar raíz
  }

  return clean;
}

/**
 * Asegura que el comando de gog incluya el parámetro --account con la cuenta correcta.
 * Resuelve SIEMPRE el email del token actualmente activo del usuario en DB.
 */
export async function ensureAccountParam(command: string, userId?: number): Promise<{ command: string; email: string }> {
  const uId = userId || userContextStore.getStore()?.userId || (config.telegram?.allowedUsers?.[0]) || 1572946817;

  let email: string | null = null;

  // 1. Prioridad: email del token actualmente guardado en DB para este usuario
  try {
    const tokenObj = await dbService.getUserToken(uId);
    if (tokenObj && tokenObj.email && typeof tokenObj.email === "string" && tokenObj.email.trim().length > 0) {
      email = tokenObj.email.trim();
    }
  } catch (err: any) {
    console.warn(`⚠️ [ensureAccountParam] Error consultando token para actor=${formatSafeUserAlias(uId)}:`, formatSafeErrorForLog(err));
  }

  // 2. Si no hay email en el token, consultar user_accounts en DB
  let dbEmail: string | null = null;
  try {
    const foundDbEmail = await dbService.getUserEmail(uId);
    if (foundDbEmail && typeof foundDbEmail === "string" && foundDbEmail.trim().length > 0) {
      dbEmail = foundDbEmail.trim();
    }
  } catch (err: any) {
    console.warn(`⚠️ [ensureAccountParam] Error consultando email en DB para actor=${formatSafeUserAlias(uId)}:`, formatSafeErrorForLog(err));
  }

  if (email && dbEmail && email.toLowerCase() !== dbEmail.toLowerCase()) {
    throw new Error(
      `⚠️ Detectada incoherencia de cuenta Google (${email} vs ${dbEmail}). Usa /auth de nuevo con la cuenta deseada.`
    );
  }

  if (!email && dbEmail) {
    email = dbEmail;
  }

  // 3. Si hubo userId explícito sin token ni cuenta vinculada, no mezclar credenciales con otra cuenta (ej. fallback admin)
  if (!email && userId && userId > 0) {
    throw new Error("Tu cuenta de Google no está vinculada o expiró. Usa /auth una vez con la cuenta deseada.");
  }

  // 4. Fallback de último recurso solo para procesos internos sin userId explícito
  if (!email) {
    email = process.env.PRIMARY_GOG_ACCOUNT || "eduardoqm573@gmail.com";
  }

  let clean = command.trim();
  if (clean.match(/--account[=\s]\S+/)) {
    clean = clean.replace(/--account[=\s]\S+/g, `--account=${email}`);
  } else {
    clean += ` --account=${email}`;
  }

  return { command: clean, email };
}
/**
 * Limpia el keyring y las credenciales locales de gog para un usuario.
 * Obligatorio ante re-autenticación (/auth), cambio de cuenta o detección de invalid_grant.
 */
export async function clearUserGogCredentials(userId: number, email?: string): Promise<void> {
  const userAppdataPath = path.join(process.cwd(), "data", `user_${userId}`);
  const executable = path.join(process.cwd(), "bin", process.platform === "win32" ? "gog.exe" : "gog");
  const customEnv = {
    ...process.env,
    APPDATA: userAppdataPath,
    HOME: userAppdataPath,
    USERPROFILE: userAppdataPath,
    GOG_KEYRING_PASSWORD: process.env.GOG_KEYRING_PASSWORD || "silvaniacoreagent"
  };

  // 1. Intentar gog auth remove si se conoce el email (sin shell)
  if (email && typeof email === "string" && email.trim().length > 0) {
    try {
      execFileSync(executable, ["auth", "remove", email.trim(), "--force"], { env: customEnv, stdio: "ignore", shell: false, windowsHide: true });
      console.log(`🧹 [GOG] gog auth remove ejecutado con éxito (${formatSafeOpaqueRef(email.trim(), "mail")} actor=${formatSafeUserAlias(userId)})`);
    } catch {}
  }

  // 2. Limpiar archivos locales de keyring y credenciales en gogcli para purgar tokens viejos
  try {
    const gogcliDir = path.join(userAppdataPath, "gogcli");
    if (fs.existsSync(gogcliDir)) {
      const keyringDir = path.join(gogcliDir, "keyring");
      if (fs.existsSync(keyringDir)) {
        fs.rmSync(keyringDir, { recursive: true, force: true });
        console.log(`🧹 [GOG] Keyring de gogcli purgado para actor=${formatSafeUserAlias(userId)}`);
      }
      const credsFiles = ["credentials.json", "credentials-prod.json", "credentials-beta.json"];
      for (const cf of credsFiles) {
        const p = path.join(gogcliDir, cf);
        if (fs.existsSync(p)) {
          try { fs.unlinkSync(p); } catch {}
        }
      }
    }

    // Purgar también cualquier token temporal residual en userAppdataPath
    if (fs.existsSync(userAppdataPath)) {
      const files = fs.readdirSync(userAppdataPath);
      for (const f of files) {
        if (f.startsWith("temp_token_") && f.endsWith(".json")) {
          try { fs.unlinkSync(path.join(userAppdataPath, f)); } catch {}
        }
      }
    }
  } catch (err: any) {
    console.warn(`⚠️ Aviso al limpiar directorio gogcli de actor=${formatSafeUserAlias(userId)}:`, formatSafeErrorForLog(err));
  }
}

/**
 * Ejecuta un comando gog con preprocesamiento y manejo de errores estandarizado.
 * Utiliza almacenamiento aislado por usuario para garantizar la privacidad y seguridad.
 */
export async function runGog(command: string, userId?: number): Promise<string> {
  const preprocessed = preprocessWorkspaceCommand(command);
  const uId = userId || userContextStore.getStore()?.userId || (config.telegram?.allowedUsers?.[0]) || 1572946817;

  return withUserGogLock(uId, async () => {
    const { command: finalCmd, email } = await ensureAccountParam(preprocessed, uId);
    const userCreds = getGoogleCredentials(uId);
    const currentTier = userCreds?.tier || "default";

    console.log(`[GOG] Ejecutando actor=${formatSafeUserAlias(uId)} account=${formatSafeOpaqueRef(email, "mail")} tier=${currentTier}`);
    
    // Directorio de almacenamiento aislado por usuario
    const userAppdataPath = path.join(process.cwd(), "data", `user_${uId}`);
    if (!fs.existsSync(userAppdataPath)) {
      fs.mkdirSync(userAppdataPath, { recursive: true });
    }
    
    const executable = path.join(process.cwd(), "bin", process.platform === "win32" ? "gog.exe" : "gog");
    const customEnv = { 
      ...process.env, 
      APPDATA: userAppdataPath, 
      HOME: userAppdataPath, 
      USERPROFILE: userAppdataPath,
      GOG_KEYRING_PASSWORD: process.env.GOG_KEYRING_PASSWORD || "silvaniacoreagent",
      GOG_CLIENT: currentTier
    };

    // Registrar la credencial del cliente de Google adecuada (prod vs beta) de forma aislada
    if (userCreds) {
      try {
        const redirectUri = getGoogleOAuthRedirectUri();
        const userClientObj = {
          web: {
            client_id: userCreds.client_id,
            client_secret: userCreds.client_secret,
            redirect_uris: [redirectUri]
          }
        };

        const userCredsPath = path.join(userAppdataPath, "gmail-credentials.json");
        fs.writeFileSync(userCredsPath, JSON.stringify(userClientObj, null, 2));

        // Registrar tanto para el tier específico como por defecto (sin shell)
        execFileSync(executable, ["auth", "credentials", userCredsPath], { env: customEnv, shell: false, windowsHide: true });

        if (userCreds.tier) {
          try {
            execFileSync(executable, [`--client=${userCreds.tier}`, "auth", "credentials", userCredsPath], { env: customEnv, shell: false, windowsHide: true });
          } catch {}
        }
      } catch (err: any) {
        console.error(`❌ Error registrando credenciales en gog para actor=${formatSafeUserAlias(uId)}:`, formatSafeErrorForLog(err));
      }
    }
    
    const tokenObj = await dbService.getUserToken(uId);
    if (tokenObj) {
      const tokenTier = tokenObj.authTier || tokenObj.client;
      if (tokenTier && userCreds && tokenTier !== userCreds.tier) {
        if (tokenTier === "beta" && (!config.oauth.betaClientId || !config.oauth.betaUserIds.includes(uId))) {
          console.warn(`⚠️ [GOG] Token 'beta' para actor=${formatSafeUserAlias(uId)} protegido: variables beta no activas en este entorno. No se borra de DB.`);
          throw new Error("Entorno local sin credenciales beta configuradas; token beta preservado en nube.");
        }
        console.warn(`⚠️ [GOG] Mismatch de tier para actor=${formatSafeUserAlias(uId)}: token='${tokenTier}', config='${userCreds.tier}'. Purgando para solicitar /auth.`);
        try {
          await dbService.deleteUserToken(uId);
          await clearUserGogCredentials(uId, email);
        } catch {}
        throw new Error("Tu sesión de Google expiró o fue revocada. Usa /auth una vez.");
      }

      try {
        const preparedToken = {
          ...tokenObj,
          client: userCreds ? userCreds.tier : (tokenObj.client || "default")
        };
        const tempTokenPath = path.join(userAppdataPath, `temp_token_${uId}.json`);
        fs.writeFileSync(tempTokenPath, JSON.stringify(preparedToken, null, 2));
        try {
          execFileSync(executable, ["auth", "tokens", "import", tempTokenPath], { env: customEnv, shell: false, windowsHide: true });
        } finally {
          try { fs.unlinkSync(tempTokenPath); } catch {}
        }
      } catch (importErr: any) {
        console.error(`❌ Error importando token en caliente para actor=${formatSafeUserAlias(uId)}:`, formatSafeErrorForLog(importErr));
      }
    }

    try {
      return await runGogRaw(finalCmd, customEnv);
    } catch (err: any) {
      const msg = err.message || "";
      const lowerMsg = msg.toLowerCase();
      if (
        msg.includes("Tu sesión de Google expiró") ||
        lowerMsg.includes("invalid_grant") ||
        lowerMsg.includes("unauthorized_client") ||
        lowerMsg.includes("401") ||
        lowerMsg.includes("unauthorized") ||
        lowerMsg.includes("unauthenticated") ||
        lowerMsg.includes("expired") ||
        lowerMsg.includes("revoked")
      ) {
        console.error(`🚨 [GOG] Sesión revocada/expirada detectada para actor=${formatSafeUserAlias(uId)}. Purgando tokens locales...`);
        try {
          await dbService.deleteUserToken(uId);
          await clearUserGogCredentials(uId, email);
        } catch (cleanErr: any) {
          console.warn(`⚠️ Error durante limpieza de credenciales gog para actor=${formatSafeUserAlias(uId)}:`, formatSafeErrorForLog(cleanErr));
        }
        throw new Error("Tu sesión de Google expiró o fue revocada. Usa /auth una vez.");
      }
      throw err;
    }
  });
}

