import fs from "fs";
import path from "path";
import crypto from "crypto";
import { config } from "../config/config.js";

let _ephemeralStateSecret: string | null = null;

/**
 * Obtiene el secreto HMAC para tokens CSRF/OAuth y sesiones internas sin depender
 * de literales públicos hardcodeados en código fuente.
 */
export function getOAuthStateSecret(): string {
  const configured =
    process.env.OAUTH_STATE_SECRET?.trim() ||
    process.env.TELEGRAM_BOT_TOKEN?.trim() ||
    process.env.TELEGRAM_TOKEN?.trim() ||
    config.telegram.token?.trim();
  if (configured) return configured;

  if (!_ephemeralStateSecret) {
    _ephemeralStateSecret = crypto.randomBytes(32).toString("hex");
    console.warn("⚠️ [Auth] OAUTH_STATE_SECRET y TELEGRAM_BOT_TOKEN vacíos; usando secreto efímero en memoria.");
  }
  return _ephemeralStateSecret;
}

export function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getGoogleOAuthRedirectUri(): string {
  const publicUrlRaw = process.env.PUBLIC_URL || (process.env.RAILWAY_STATIC_URL ? `https://${process.env.RAILWAY_STATIC_URL}` : "");
  const cleanPublic = publicUrlRaw.endsWith("/") ? publicUrlRaw.slice(0, -1) : publicUrlRaw;
  const port = process.env.PORT || 3000;
  return cleanPublic
    ? `${cleanPublic}/auth/google/callback`
    : `http://localhost:${port}/auth/google/callback`;
}

export function signScopedToken(scope: string, payload: string, ttlSeconds?: number): string {
  const exp = ttlSeconds && ttlSeconds > 0 ? Math.floor(Date.now() / 1000) + ttlSeconds : 0;
  const body = `${scope}:${payload}:${exp}`;
  const sig = crypto.createHmac("sha256", getOAuthStateSecret()).update(body).digest("hex").slice(0, 32);
  return `${payload}.${exp}.${sig}`;
}

export function verifyScopedToken(scope: string, token: string, expectedPayload?: string): { valid: boolean; payload?: string } {
  if (!token || typeof token !== "string") return { valid: false };
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };
  const [payload, expStr, sig] = parts;
  if (expectedPayload !== undefined && payload !== expectedPayload) return { valid: false };
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp)) return { valid: false };
  if (exp > 0 && Math.floor(Date.now() / 1000) > exp) return { valid: false };
  const body = `${scope}:${payload}:${exp}`;
  const expectedSig = crypto.createHmac("sha256", getOAuthStateSecret()).update(body).digest("hex").slice(0, 32);
  if (!safeTimingEqual(sig, expectedSig)) return { valid: false };
  return { valid: true, payload };
}

/**
 * Verifica si el usuario es miembro de la lista blanca de beta y si existen credenciales beta.
 * Regla de oro: NUNCA dar cliente beta si el usuario no está en BETA_USER_IDS o si faltan env vars beta.
 */
export function isBetaUser(userId?: number): boolean {
  if (!userId) return false;
  const isWhitelisted = config.oauth.betaUserIds.includes(userId);
  const hasBetaCreds = Boolean(config.oauth.betaClientId && config.oauth.betaClientSecret);
  return isWhitelisted && hasBetaCreds;
}

/**
 * Genera el estado firmado seguro para proteger el callback OAuth contra ataques CSRF.
 */
export function generateSecureState(userId: number): string {
  const hash = crypto.createHmac("sha256", getOAuthStateSecret()).update(userId.toString()).digest("hex");
  return `${userId}:${hash}`;
}

/**
 * Verifica si el estado de respuesta de OAuth es seguro y retorna el userId si es válido.
 */
export function verifySecureState(state: string): number | null {
  if (!state) return null;
  const parts = state.split(":");
  if (parts.length !== 2) return null;
  const userId = parseInt(parts[0], 10);
  const hash = parts[1];
  if (isNaN(userId)) return null;
  const expectedHash = crypto.createHmac("sha256", getOAuthStateSecret()).update(userId.toString()).digest("hex");
  if (!safeTimingEqual(hash, expectedHash)) return null;
  return userId;
}

export interface GoogleCredentialsResult {
  client_id: string;
  client_secret: string;
  scopes: string;
  tier: "beta" | "prod";
}

export interface ExplicitOAuthProfileResolution {
  tier: "beta" | "prod";
  source: "beta_allowlist" | "prod_env" | "prod_file" | "none";
  reason: string;
  credentials: GoogleCredentialsResult | null;
}

/**
 * Selección explícita y auditable de perfil OAuth (`beta` vs `prod`).
 * Regla no negociable: solo cuentas explícitamente incluidas en `BETA_USER_IDS` (con env beta activo)
 * obtienen credenciales `beta`. Un archivo de configuración o Drive jamás altera este perfil.
 */
export function resolveExplicitOAuthProfile(userId?: number): ExplicitOAuthProfileResolution {
  if (userId && isBetaUser(userId)) {
    const credentials: GoogleCredentialsResult = {
      client_id: config.oauth.betaClientId,
      client_secret: config.oauth.betaClientSecret,
      scopes: config.oauth.betaScopes,
      tier: "beta",
    };
    return {
      tier: "beta",
      source: "beta_allowlist",
      reason: "Cuenta incluida en BETA_USER_IDS con cliente OAuth beta configurado.",
      credentials,
    };
  }

  if (config.oauth.prodClientId && config.oauth.prodClientSecret) {
    const credentials: GoogleCredentialsResult = {
      client_id: config.oauth.prodClientId,
      client_secret: config.oauth.prodClientSecret,
      scopes: config.oauth.prodScopes,
      tier: "prod",
    };
    return {
      tier: "prod",
      source: "prod_env",
      reason: "Perfil estándar de producción (scopes mínimos).",
      credentials,
    };
  }

  try {
    const credsPath = path.join(process.cwd(), "data", "gmail-credentials.json");
    if (fs.existsSync(credsPath)) {
      const data = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      const clientInfo = data.installed || data.web;
      if (clientInfo) {
        const credentials: GoogleCredentialsResult = {
          client_id: clientInfo.client_id,
          client_secret: clientInfo.client_secret,
          scopes: config.oauth.prodScopes,
          tier: "prod",
        };
        return {
          tier: "prod",
          source: "prod_file",
          reason: "Perfil estándar de producción (credencial local gmail-credentials.json).",
          credentials,
        };
      }
    }
  } catch (err: any) {
    console.error("Error leyendo gmail-credentials.json:", err.message);
  }

  return {
    tier: "prod",
    source: "none",
    reason: "Sin credenciales OAuth configuradas para el perfil correspondiente.",
    credentials: null,
  };
}

/**
 * Obtiene las credenciales de la API de Google según el nivel del usuario (prod vs beta).
 */
export function getGoogleCredentials(userId?: number): GoogleCredentialsResult | null {
  return resolveExplicitOAuthProfile(userId).credentials;
}

/**
 * Genera la URL de autorización de Google OAuth adaptada al nivel del usuario (prod o beta).
 */
export function getAuthUrl(userId: number): string | null {
  const creds = getGoogleCredentials(userId);
  if (!creds) return null;

  const clientId = creds.client_id;
  const redirectUri = getGoogleOAuthRedirectUri();

  const secureState = generateSecureState(userId);

  return `https://accounts.google.com/o/oauth2/v2/auth?` +
    `response_type=code` +
    `&client_id=${clientId}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&scope=${encodeURIComponent(creds.scopes)}` +
    `&state=${secureState}` +
    `&access_type=offline` +
    `&prompt=consent%20select_account`;
}

export type YouTubeClientMode = "prod" | "youtube" | "beta";

export function generateYouTubeState(userId: number, mode: YouTubeClientMode = "prod"): string {
  const prefix = mode === "beta" ? "ytb" : mode === "youtube" ? "yt" : "ytp";
  const hash = crypto.createHmac("sha256", getOAuthStateSecret()).update(`${prefix}:${userId}`).digest("hex");
  return `${prefix}:${userId}:${hash}`;
}

export function verifyYouTubeState(state: string): { userId: number; mode: YouTubeClientMode } | null {
  if (!state) return null;
  const parts = state.split(":");
  if (parts.length !== 3) return null;
  const [prefix, userIdStr, hash] = parts;
  if (prefix !== "yt" && prefix !== "ytb" && prefix !== "ytp") return null;
  const userId = parseInt(userIdStr, 10);
  if (isNaN(userId)) return null;
  const expectedHash = crypto.createHmac("sha256", getOAuthStateSecret()).update(`${prefix}:${userId}`).digest("hex");
  if (!safeTimingEqual(hash, expectedHash)) return null;
  const mode: YouTubeClientMode = prefix === "ytb" ? "beta" : prefix === "yt" ? "youtube" : "prod";
  return { userId, mode };
}

export function getYouTubeOAuthCredentials(mode: YouTubeClientMode = "prod"): {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  scopes: string;
} | null {
  let client_id = "";
  let client_secret = "";
  if (mode === "beta") {
    client_id = config.oauth.betaClientId;
    client_secret = config.oauth.betaClientSecret;
  } else if (mode === "prod") {
    // Mismo proyecto GCP (760882162591) que YOUTUBE_CLIENT_ID, pero con https://silvania.ai/auth/google/callback registrado
    client_id = config.oauth.prodClientId || config.marketing.youtubeClientId;
    client_secret = config.oauth.prodClientSecret || config.marketing.youtubeClientSecret;
  } else {
    client_id = config.marketing.youtubeClientId;
    client_secret = config.marketing.youtubeClientSecret;
  }
  if (!client_id || !client_secret) return null;

  const redirect_uri = getGoogleOAuthRedirectUri();

  const scopes = [
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.readonly",
    "https://www.googleapis.com/auth/youtube.force-ssl"
  ].join(" ");

  return { client_id, client_secret, redirect_uri, scopes };
}

export function getYouTubeAuthUrl(userId: number, mode: YouTubeClientMode = "prod", loginHint?: string): string | null {
  const creds = getYouTubeOAuthCredentials(mode);
  if (!creds) return null;
  const state = generateYouTubeState(userId, mode);
  const hintParam = loginHint && loginHint.trim() ? `&login_hint=${encodeURIComponent(loginHint.trim())}` : "";
  return `https://accounts.google.com/o/oauth2/v2/auth?` +
    `response_type=code` +
    `&client_id=${encodeURIComponent(creds.client_id)}` +
    `&redirect_uri=${encodeURIComponent(creds.redirect_uri)}` +
    `&scope=${encodeURIComponent(creds.scopes)}` +
    `&state=${encodeURIComponent(state)}` +
    `&access_type=offline` +
    `&include_granted_scopes=true` +
    `&prompt=consent%20select_account` +
    hintParam;
}
