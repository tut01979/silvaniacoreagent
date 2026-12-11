/**
 * Servicio CRM nativo en Google Sheets ("Silvania Leads CRM") con scopes mínimos (`drive.file` + `spreadsheets`).
 * - Crea la hoja en `silvania/` si no existe (una sola vez) y persiste su spreadsheetId en `drive_folders`.
 * - Actualiza o inserta filas en un único batch (`upsertLeadRow`, nunca celda a celda).
 * - Si no hay permisos/tool de Sheets disponible, devuelve error limpio (`ok: false`) sin fingir éxito.
 */
import { google } from "googleapis";
import { config } from "../config/config.js";
import { dbService } from "../database/db.js";
import { getGoogleAuthForUser } from "../tools/googleAuth.js";
import {
  sheetsCreate,
  sheetsWrite,
  extractSpreadsheetIdFromCreateOutput,
  isValidSpreadsheetId,
  isSpreadsheetTrashedOrMissing,
} from "../tools/sheets.js";
import { runGog } from "../tools/gogWrapper.js";

export const LEADS_CRM_HEADERS = [
  "Fecha",
  "Nombre",
  "Canal",
  "Tipo",
  "Empresa_Headline",
  "Estado",
  "Proximo_paso",
  "Notas",
  "Link_o_contacto",
  "Observaciones",
] as const;

const VERTICAL_CRM_LABELS: Record<string, string> = {
  "demo-clinica-dental": "Clínica Dental",
  clinica_dental: "Clínica Dental",
  dental: "Clínica Dental",
  "demo-taller": "Taller",
  "taller-leoncio": "Taller",
  taller: "Taller",
  "demo-reformas": "Reformas",
  reformas: "Reformas",
  "demo-estetica": "Estética",
  estetica: "Estética",
  agencia_ia: "Agencia IA",
  inmobiliaria: "Inmobiliaria",
  asesoria: "Asesoría",
  servicios: "Servicios",
};

export function resolveLeadsCrmTitle(opts?: {
  explicitTitle?: string;
  pilotAgentId?: string;
  vertical?: string;
  businessName?: string;
}): string {
  const explicit = String(opts?.explicitTitle || "").trim();
  if (explicit) return explicit;

  const base = (process.env.LEADS_CRM_TITLE || config.crm?.title || "Silvania Leads CRM").trim();
  const rawKey = String(opts?.vertical || opts?.pilotAgentId || "")
    .trim()
    .toLowerCase();

  if (rawKey && rawKey !== "silvania" && rawKey !== "general" && !rawKey.startsWith("cli_")) {
    const mapped = VERTICAL_CRM_LABELS[rawKey] || VERTICAL_CRM_LABELS[rawKey.replace(/-/g, "_")];
    if (mapped) {
      return `${base} — ${mapped}`;
    }
    const cleanSlug = rawKey
      .replace(/^demo[-_]/i, "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .trim();
    if (cleanSlug) {
      return `${base} — ${cleanSlug}`;
    }
  }

  const biz = String(opts?.businessName || "").trim();
  if (biz && !/^silvania$/i.test(biz)) {
    const cleanBiz = biz.replace(/\s*\(demo\)\s*/gi, "").trim().slice(0, 48);
    if (cleanBiz) {
      return `${base} — ${cleanBiz}`;
    }
  }

  return base;
}

export const VALID_CRM_LEAD_STATUSES = [
  "nuevo",
  "en_conversacion",
  "demo_propuesta",
  "demo_agendada",
  "no_interesado",
  "partner",
  "follow_up",
] as const;

export type LeadCrmStatus = (typeof VALID_CRM_LEAD_STATUSES)[number];

export interface LeadCrmUpsertInput {
  fecha?: string;
  nombre: string;
  canal: string;
  tipo?: string;
  empresaHeadline?: string;
  estado?: LeadCrmStatus | string;
  proximoPaso?: string;
  notas?: string;
  linkOrContact?: string;
  observaciones?: string;
  vertical?: string;
  pilotAgentId?: string;
  businessName?: string;
}

export interface EnsureLeadsCrmResult {
  ok: boolean;
  spreadsheetId?: string;
  sheetLink?: string;
  created?: boolean;
  error?: string;
}

export interface UpsertLeadCrmResult {
  ok: boolean;
  action?: "inserted" | "updated";
  rowNumber?: number;
  spreadsheetId?: string;
  sheetLink?: string;
  estado?: LeadCrmStatus;
  error?: string;
}

export interface LeadsCrmBackendAdapter {
  hasSheetsAccess(userId: number): Promise<boolean>;
  getCachedSpreadsheetId(userId: number, cacheKey: string): Promise<string | null>;
  saveCachedSpreadsheetId(userId: number, cacheKey: string, spreadsheetId: string): Promise<void>;
  deleteCachedSpreadsheetId(userId: number, cacheKey: string): Promise<void>;
  isSpreadsheetAlive(spreadsheetId: string, userId: number): Promise<boolean>;
  findSpreadsheetByTitle(title: string, userId: number): Promise<string | null>;
  createSpreadsheet(title: string, userId: number): Promise<{ ok: boolean; spreadsheetId?: string; error?: string }>;
  readRows(spreadsheetId: string, userId: number): Promise<{ ok: boolean; tabTitle: string; rows: any[][]; error?: string }>;
  batchWriteRange(spreadsheetId: string, range: string, values: any[][], userId: number, skipStyle?: boolean): Promise<{ ok: boolean; error?: string }>;
}

function escapeTabName(title: string): string {
  return `'${String(title || "Hoja 1").replace(/'/g, "''")}'`;
}

export function normalizeCrmStatus(raw?: string): LeadCrmStatus {
  const s = String(raw || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "_");
  if ((VALID_CRM_LEAD_STATUSES as readonly string[]).includes(s)) {
    return s as LeadCrmStatus;
  }
  if (/agendad|booked|cita\s*confirm/.test(s)) return "demo_agendada";
  if (/propuest|slot|demo/.test(s)) return "demo_propuesta";
  if (/no_interes|descart|rechaz|baja/.test(s)) return "no_interesado";
  if (/partner|colabora|alianza/.test(s)) return "partner";
  if (/handoff|seguim|follow|pendient/.test(s)) return "follow_up";
  if (/convers/.test(s)) return "en_conversacion";
  return "nuevo";
}

function getTodayMadridDate(): string {
  try {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function normalizeContactToken(val?: string): string {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?linkedin\.com\/in\//i, "li:")
    .replace(/\/+$/, "");
}

function mergeNotes(existingNote: string, newNote: string): string {
  const prev = String(existingNote || "").trim();
  const next = String(newNote || "").trim();
  if (!next) return prev;
  if (!prev) return next.slice(0, 450);
  if (prev.toLowerCase().includes(next.toLowerCase())) return prev;
  const combined = `${prev} | ${next}`;
  return combined.length <= 450 ? combined : combined.slice(combined.length - 450);
}

const defaultAdapter: LeadsCrmBackendAdapter = {
  async hasSheetsAccess(userId: number): Promise<boolean> {
    if (!userId) return false;
    const tok = await dbService.getUserToken(userId).catch(() => null);
    if (tok && tok.refresh_token) return true;
    const auth = await getGoogleAuthForUser(userId).catch(() => null);
    return Boolean(auth);
  },

  async getCachedSpreadsheetId(userId: number, cacheKey: string): Promise<string | null> {
    return await dbService.getDriveFolder(userId, cacheKey);
  },

  async saveCachedSpreadsheetId(userId: number, cacheKey: string, spreadsheetId: string): Promise<void> {
    await dbService.saveDriveFolder(userId, cacheKey, spreadsheetId);
  },

  async deleteCachedSpreadsheetId(userId: number, cacheKey: string): Promise<void> {
    await dbService.deleteDriveFolder(userId, cacheKey);
  },

  async isSpreadsheetAlive(spreadsheetId: string, userId: number): Promise<boolean> {
    if (!isValidSpreadsheetId(spreadsheetId)) return false;
    const dead = await isSpreadsheetTrashedOrMissing(spreadsheetId, userId);
    return !dead;
  },

  async findSpreadsheetByTitle(title: string, userId: number): Promise<string | null> {
    const cleanTitle = String(title || "").replace(/'/g, "\\'");
    try {
      const auth = await getGoogleAuthForUser(userId);
      if (auth) {
        const drive = google.drive({ version: "v3", auth });
        const listRes = await drive.files.list({
          q: `name = '${cleanTitle}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
          fields: "files(id, name)",
          pageSize: 5,
        });
        const firstId = listRes.data.files?.[0]?.id;
        if (firstId && isValidSpreadsheetId(firstId)) return firstId;
      }
    } catch {}

    try {
      const res = await runGog(
        `drive search "name = '${cleanTitle}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false" --raw-query --json`,
        userId
      );
      const parsed = JSON.parse(res);
      const files = parsed.files || (Array.isArray(parsed) ? parsed : []);
      const firstId = files?.[0]?.id;
      if (firstId && isValidSpreadsheetId(firstId)) return firstId;
    } catch {}
    return null;
  },

  async createSpreadsheet(title: string, userId: number): Promise<{ ok: boolean; spreadsheetId?: string; error?: string }> {
    const out = await sheetsCreate(title, userId);
    if (!out || /^❌/i.test(out.trim())) {
      return { ok: false, error: out || "No se pudo crear la hoja CRM en Google Sheets." };
    }
    const id = extractSpreadsheetIdFromCreateOutput(out);
    if (!id) {
      return { ok: false, error: `Respuesta inesperada creando CRM en Sheets: ${out.slice(0, 200)}` };
    }
    return { ok: true, spreadsheetId: id };
  },

  async readRows(spreadsheetId: string, userId: number): Promise<{ ok: boolean; tabTitle: string; rows: any[][]; error?: string }> {
    try {
      const auth = await getGoogleAuthForUser(userId);
      if (auth) {
        const sheets = google.sheets({ version: "v4", auth });
        const meta = await sheets.spreadsheets.get({
          spreadsheetId,
          fields: "sheets(properties(title))",
        });
        const tabTitle = meta?.data?.sheets?.[0]?.properties?.title || "Hoja 1";
        const vals = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${escapeTabName(tabTitle)}!A1:J`,
          valueRenderOption: "UNFORMATTED_VALUE",
        });
        return {
          ok: true,
          tabTitle,
          rows: Array.isArray(vals?.data?.values) ? vals.data.values : [],
        };
      }
    } catch (apiErr: any) {
      console.warn("⚠️ [LeadsCRM] Fallback lectura gog CLI:", apiErr?.message || apiErr);
    }

    try {
      const raw = await runGog(`sheets get ${spreadsheetId} "A1:J" --json`, userId);
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed?.values) ? parsed.values : Array.isArray(parsed) ? parsed : [];
      return { ok: true, tabTitle: "Hoja 1", rows };
    } catch (gogErr: any) {
      return { ok: false, tabTitle: "Hoja 1", rows: [], error: gogErr?.message || String(gogErr) };
    }
  },

  async batchWriteRange(
    spreadsheetId: string,
    range: string,
    values: any[][],
    userId: number,
    skipStyle: boolean = false
  ): Promise<{ ok: boolean; error?: string }> {
    const res = await sheetsWrite(spreadsheetId, range, values, userId, skipStyle);
    if (!res || /^❌/i.test(res.trim())) {
      return { ok: false, error: res || "Error escribiendo lote en Google Sheets." };
    }
    return { ok: true };
  },
};

export function createLeadsCrmService(adapter: LeadsCrmBackendAdapter = defaultAdapter) {
  function getTitle(opts?: {
    title?: string;
    vertical?: string;
    pilotAgentId?: string;
    businessName?: string;
  }): string {
    return resolveLeadsCrmTitle({
      explicitTitle: opts?.title,
      vertical: opts?.vertical,
      pilotAgentId: opts?.pilotAgentId,
      businessName: opts?.businessName,
    });
  }

  async function ensureLeadsCrmSpreadsheet(
    userId: number,
    opts?: { title?: string; vertical?: string; pilotAgentId?: string; businessName?: string }
  ): Promise<EnsureLeadsCrmResult> {
    if (!userId) {
      return { ok: false, error: "❌ Falta userId para operar sobre Silvania Leads CRM." };
    }

    const hasAccess = await adapter.hasSheetsAccess(userId);
    if (!hasAccess) {
      return {
        ok: false,
        error: "❌ Herramienta de Google Sheets no disponible o cuenta Google sin vincular (/auth). No se guardó en CRM.",
      };
    }

    const title = getTitle(opts);
    const cacheKey = `crm:leads:${title.toLowerCase()}`;

    const ensureHeadersIfMissing = async (spreadsheetId: string): Promise<{ ok: boolean; error?: string }> => {
      const readRes = await adapter.readRows(spreadsheetId, userId);
      if (!readRes.ok) {
        return { ok: false, error: readRes.error || "No se pudo leer cabecera del CRM." };
      }
      const firstRow = readRes.rows[0] || [];
      const hasHeader =
        firstRow.length >= 2 &&
        String(firstRow[0] || "").trim().toLowerCase() === "fecha" &&
        String(firstRow[1] || "").trim().toLowerCase() === "nombre";
      if (!hasHeader || firstRow.length < LEADS_CRM_HEADERS.length || !String(firstRow[9] || "").trim()) {
        const w = await adapter.batchWriteRange(
          spreadsheetId,
          `${escapeTabName(readRes.tabTitle)}!A1:J1`,
          [[...LEADS_CRM_HEADERS]],
          userId,
          hasHeader
        );
        if (!w.ok) return { ok: false, error: w.error };
      }
      return { ok: true };
    };

    const cachedId = await adapter.getCachedSpreadsheetId(userId, cacheKey);
    if (cachedId) {
      const alive = await adapter.isSpreadsheetAlive(cachedId, userId);
      if (alive) {
        const hdrCheck = await ensureHeadersIfMissing(cachedId);
        if (!hdrCheck.ok) {
          return { ok: false, error: hdrCheck.error };
        }
        return {
          ok: true,
          spreadsheetId: cachedId,
          sheetLink: `https://docs.google.com/spreadsheets/d/${cachedId}/edit`,
          created: false,
        };
      }
      await adapter.deleteCachedSpreadsheetId(userId, cacheKey);
    }

    const existingRemoteId = await adapter.findSpreadsheetByTitle(title, userId);
    if (existingRemoteId) {
      const hdrCheck = await ensureHeadersIfMissing(existingRemoteId);
      if (!hdrCheck.ok) {
        return { ok: false, error: hdrCheck.error };
      }
      await adapter.saveCachedSpreadsheetId(userId, cacheKey, existingRemoteId);
      return {
        ok: true,
        spreadsheetId: existingRemoteId,
        sheetLink: `https://docs.google.com/spreadsheets/d/${existingRemoteId}/edit`,
        created: false,
      };
    }

    const createdRes = await adapter.createSpreadsheet(title, userId);
    if (!createdRes.ok || !createdRes.spreadsheetId) {
      return {
        ok: false,
        error: createdRes.error || "❌ No se pudo crear la hoja CRM en Google Sheets.",
      };
    }

    const newId = createdRes.spreadsheetId;
    const writeHdr = await adapter.batchWriteRange(newId, "A1:J1", [[...LEADS_CRM_HEADERS]], userId, false);
    if (!writeHdr.ok) {
      return {
        ok: false,
        error: writeHdr.error || "❌ Se creó la hoja CRM pero falló la escritura de cabeceras.",
      };
    }

    await adapter.saveCachedSpreadsheetId(userId, cacheKey, newId);
    return {
      ok: true,
      spreadsheetId: newId,
      sheetLink: `https://docs.google.com/spreadsheets/d/${newId}/edit`,
      created: true,
    };
  }

  async function upsertLeadRow(
    userId: number,
    input: LeadCrmUpsertInput,
    opts?: { title?: string; vertical?: string; pilotAgentId?: string; businessName?: string }
  ): Promise<UpsertLeadCrmResult> {
    const cleanName = String(input.nombre || "").trim();
    const cleanChannel = String(input.canal || "").trim();
    if (!cleanName || !cleanChannel) {
      return { ok: false, error: "❌ Faltan campos obligatorios Nombre y Canal para upsert en CRM." };
    }

    const crmSheet = await ensureLeadsCrmSpreadsheet(userId, {
      title: opts?.title,
      vertical: opts?.vertical || input.vertical,
      pilotAgentId: opts?.pilotAgentId || input.pilotAgentId,
      businessName: opts?.businessName || input.businessName,
    });
    if (!crmSheet.ok || !crmSheet.spreadsheetId) {
      return { ok: false, error: crmSheet.error };
    }

    const spreadsheetId = crmSheet.spreadsheetId;
    const sheetLink = crmSheet.sheetLink!;
    const readRes = await adapter.readRows(spreadsheetId, userId);
    if (!readRes.ok) {
      return { ok: false, spreadsheetId, sheetLink, error: readRes.error || "No se pudo leer Silvania Leads CRM." };
    }

    const rows = readRes.rows;
    const safeTab = escapeTabName(readRes.tabTitle || "Hoja 1");
    const targetContact = normalizeContactToken(input.linkOrContact);
    const targetNameNorm = cleanName.toLowerCase();
    const targetChannelNorm = cleanChannel.toLowerCase();

    let matchIndex = -1;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const rowName = String(row[1] ?? "").trim().toLowerCase();
      const rowChan = String(row[2] ?? "").trim().toLowerCase();
      const rowContact = normalizeContactToken(String(row[8] ?? ""));

      if (targetContact && rowContact && rowContact === targetContact) {
        matchIndex = i;
        break;
      }
      if (rowName && rowName === targetNameNorm && rowChan === targetChannelNorm) {
        matchIndex = i;
        break;
      }
    }

    const normStatus = normalizeCrmStatus(input.estado);
    const existingRow = matchIndex >= 1 ? rows[matchIndex] || [] : [];
    const targetRowNum =
      matchIndex >= 1
        ? matchIndex + 1
        : Math.max(2, rows.length >= 1 ? rows.length + 1 : 2);

    const rowValues = [
      String(existingRow[0] || input.fecha || getTodayMadridDate()).trim(),
      cleanName,
      cleanChannel,
      String(input.tipo || existingRow[3] || "").trim(),
      String(input.empresaHeadline || existingRow[4] || "").trim(),
      normStatus,
      String(input.proximoPaso ?? existingRow[6] ?? "").trim(),
      mergeNotes(String(existingRow[7] || ""), String(input.notas || "")),
      String(input.linkOrContact || existingRow[8] || "").trim(),
      mergeNotes(String(existingRow[9] || ""), String(input.observaciones || "")),
    ];

    const writeRes = await adapter.batchWriteRange(
      spreadsheetId,
      `${safeTab}!A${targetRowNum}:J${targetRowNum}`,
      [rowValues],
      userId,
      true
    );
    if (!writeRes.ok) {
      return { ok: false, spreadsheetId, sheetLink, error: writeRes.error || "Error escribiendo fila CRM." };
    }

    return {
      ok: true,
      action: matchIndex >= 1 ? "updated" : "inserted",
      rowNumber: targetRowNum,
      spreadsheetId,
      sheetLink,
      estado: normStatus,
    };
  }

  return {
    ensureLeadsCrmSpreadsheet,
    upsertLeadRow,
  };
}

export const leadsCrmService = createLeadsCrmService();

export async function ensureLeadsCrmSpreadsheet(
  userId: number,
  opts?: { title?: string; vertical?: string; pilotAgentId?: string; businessName?: string }
): Promise<EnsureLeadsCrmResult> {
  return await leadsCrmService.ensureLeadsCrmSpreadsheet(userId, opts);
}

export async function upsertLeadRow(
  userId: number,
  input: LeadCrmUpsertInput,
  opts?: { title?: string; vertical?: string; pilotAgentId?: string; businessName?: string }
): Promise<UpsertLeadCrmResult> {
  return await leadsCrmService.upsertLeadRow(userId, input, opts);
}
