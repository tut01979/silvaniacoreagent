import { google } from "googleapis";
import { dbService } from "../database/db.js";
import {
  getGoogleCredentials,
  getGoogleOAuthRedirectUri,
  resolveExplicitOAuthProfile,
  type ExplicitOAuthProfileResolution,
} from "../services/authHelper.js";
import { formatSafeUserAlias } from "../services/security.js";

export type GoogleAuthResolutionStatus =
  | "linked"
  | "not_linked"
  | "tier_mismatch"
  | "missing_client_creds";

export interface GoogleAuthResolutionResult {
  ok: boolean;
  status: GoogleAuthResolutionStatus;
  profile: ExplicitOAuthProfileResolution;
  tokenTier: string | null;
  email: string | null;
  client: InstanceType<typeof google.auth.OAuth2> | null;
  reason: string;
}

export function getOAuth2Client(userId?: number) {
  const creds = getGoogleCredentials(userId);
  if (!creds) {
    console.error("❌ No se pudieron obtener las credenciales de Google.");
    return null;
  }

  const { client_id, client_secret } = creds;
  const redirectUri = getGoogleOAuthRedirectUri();

  return new google.auth.OAuth2(client_id, client_secret, redirectUri);
}

/**
 * Resuelve de forma explícita y auditable la autenticación Google del usuario:
 * distingue cuenta no vinculada, desajuste de perfil prod/beta, falta de credenciales de servidor y sesión lista.
 * Nunca mezcla ni eleva permisos entre perfiles prod y beta.
 */
export async function resolveGoogleAuthStatus(userId: number): Promise<GoogleAuthResolutionResult> {
  const profile = resolveExplicitOAuthProfile(userId);
  const creds = profile.credentials;
  const tokenObj = await dbService.getUserToken(userId);
  const storedEmail = (tokenObj?.email ? String(tokenObj.email).trim() : null) || (await dbService.getUserEmail(userId).catch(() => null));

  if (!tokenObj || !tokenObj.refresh_token) {
    return {
      ok: false,
      status: "not_linked",
      profile,
      tokenTier: null,
      email: storedEmail,
      client: null,
      reason: "La cuenta no tiene refresh_token vinculado.",
    };
  }

  if (!creds) {
    return {
      ok: false,
      status: "missing_client_creds",
      profile,
      tokenTier: tokenObj.authTier || tokenObj.client || null,
      email: storedEmail,
      client: null,
      reason: profile.reason,
    };
  }

  const rawTokenTier = String(tokenObj.authTier || tokenObj.client || "").trim().toLowerCase();
  const tokenTier = rawTokenTier === "beta" || rawTokenTier === "prod" ? rawTokenTier : null;

  // Coherencia estricta de perfil: un token obtenido en prod no se usa en cliente beta ni viceversa.
  if (tokenTier && tokenTier !== profile.tier) {
    return {
      ok: false,
      status: "tier_mismatch",
      profile,
      tokenTier,
      email: storedEmail,
      client: null,
      reason: `El token guardado pertenece al perfil '${tokenTier}', pero el perfil activo asignado es '${profile.tier}'.`,
    };
  }

  const oAuth2Client = new google.auth.OAuth2(
    creds.client_id,
    creds.client_secret,
    getGoogleOAuthRedirectUri()
  );
  oAuth2Client.setCredentials({
    refresh_token: tokenObj.refresh_token,
  });

  return {
    ok: true,
    status: "linked",
    profile,
    tokenTier: tokenTier || profile.tier,
    email: storedEmail,
    client: oAuth2Client,
    reason: `Cuenta vinculada en perfil ${profile.tier} (${profile.source}).`,
  };
}

export async function getGoogleAuthForUser(userId: number) {
  const res = await resolveGoogleAuthStatus(userId);
  if (!res.ok || !res.client) {
    if (res.status === "not_linked") {
      console.warn(`[googleAuth] No se encontró token para actor=${formatSafeUserAlias(userId)}`);
    } else if (res.status === "tier_mismatch") {
      console.warn(`[googleAuth] Desajuste de perfil OAuth para actor=${formatSafeUserAlias(userId)}: token=${res.tokenTier} esperado=${res.profile.tier}`);
    }
    return null;
  }
  return res.client;
}
