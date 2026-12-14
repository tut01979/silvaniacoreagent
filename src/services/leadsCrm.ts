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
  getSheetGridAndClient,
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

export const LEADS_CRM_COL_WIDTHS = [105, 175, 130, 95, 220, 130, 195, 240, 215, 340];
const CRM_BORDER_COLOR = { red: 203 / 255, green: 213 / 255, blue: 225 / 255 };
const CRM_BORDER = { style: "SOLID", width: 1, color: CRM_BORDER_COLOR };

/**
 * Genera peticiones batchUpdate homogéneas para Silvania Leads CRM (mismo nivel visual que Leads y Citas Agendadas):
 * - Cabecera corporativa #1a365d con texto blanco Arial 10pt negrita, altura 38px y fila 1 congelada.
 * - Anchos adaptados por columna (Observaciones 340px, Notas 240px, Link 215px, etc.).
 * - WRAP en campos descriptivos (B, E, G, H, J) para que NUNCA desborden horizontalmente hacia K..V.
 * - CLIP en URL (Col I, conservando color de hipervínculo) y columnas cortas (A, C, D, F).
 * - Filas cebra #FFFFFF / #F7FAFC, altura homogénea 48px y bordes limpios #CBD5E1 en toda la tabla.
 */
export function buildLeadsCrmVisualStyleRequests(sheetId: number, totalRows: number): any[] {
  const safeRows = Math.max(totalRows, 2);
  const colCount = LEADS_CRM_HEADERS.length; // 10 (A..J)

  const requests: any[] = [
    {
      unmergeCells: {
        range: { sheetId, startRowIndex: 0, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: 15 },
      },
    },
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    // Fila 1 (A1:J1): cabecera corporativa Silvania uniforme (#1a365d, blanco negrita centrado)
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 26 / 255, green: 54 / 255, blue: 93 / 255 },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "WRAP",
            textFormat: {
              foregroundColor: { red: 1, green: 1, blue: 1 },
              fontFamily: "Arial",
              fontSize: 10,
              bold: true,
            },
          },
        },
        fields: "userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)",
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 38 },
        fields: "pixelSize",
      },
    },
    // Datos base A..H y J: Arial 10pt #1e293b, vertical MIDDLE, sin negrita
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: 8 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "LEFT",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "CLIP",
            textFormat: {
              foregroundColor: { red: 30 / 255, green: 41 / 255, blue: 59 / 255 },
              fontFamily: "Arial",
              fontSize: 10,
              bold: false,
            },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)",
      },
    },
    // Columnas descriptivas con WRAP limpio dentro de su ancho: Nombre (B=1), Empresa_Headline (E=4), Proximo_paso..Notas (G..H=6..7)
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 1, endColumnIndex: 2 },
        cell: { userEnteredFormat: { wrapStrategy: "WRAP" } },
        fields: "userEnteredFormat.wrapStrategy",
      },
    },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 4, endColumnIndex: 5 },
        cell: { userEnteredFormat: { wrapStrategy: "WRAP" } },
        fields: "userEnteredFormat.wrapStrategy",
      },
    },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 6, endColumnIndex: 8 },
        cell: { userEnteredFormat: { wrapStrategy: "WRAP" } },
        fields: "userEnteredFormat.wrapStrategy",
      },
    },
    // Columna I (Link_o_contacto): CLIP y Arial 10pt conservando color azul de hipervínculo
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 8, endColumnIndex: 9 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "LEFT",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "CLIP",
            textFormat: {
              fontFamily: "Arial",
              fontSize: 10,
              bold: false,
            },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,verticalAlignment,wrapStrategy,textFormat.fontFamily,textFormat.fontSize,textFormat.bold)",
      },
    },
    // Columna J (Observaciones): WRAP en 340px para necesidad del lead (cero desborde hacia K..V)
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 9, endColumnIndex: colCount },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "LEFT",
            verticalAlignment: "MIDDLE",
            wrapStrategy: "WRAP",
            textFormat: {
              foregroundColor: { red: 30 / 255, green: 41 / 255, blue: 59 / 255 },
              fontFamily: "Arial",
              fontSize: 10,
              bold: false,
            },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)",
      },
    },
    // Columna A: Fecha YYYY-MM-DD centrada
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: 1 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "CENTER",
            numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,numberFormat)",
      },
    },
    // Columnas C, D, F (Canal, Tipo, Estado): centradas
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 2, endColumnIndex: 4 },
        cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } },
        fields: "userEnteredFormat.horizontalAlignment",
      },
    },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 5, endColumnIndex: 6 },
        cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } },
        fields: "userEnteredFormat.horizontalAlignment",
      },
    },
    // Altura homogénea 48px para filas de datos (evita aplastamiento sin inflar URLs)
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: safeRows },
        properties: { pixelSize: 48 },
        fields: "pixelSize",
      },
    },
    // Bordes homogéneos en toda la tabla A1:J{safeRows}
    {
      updateBorders: {
        range: { sheetId, startRowIndex: 0, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: colCount },
        top: CRM_BORDER,
        bottom: CRM_BORDER,
        left: CRM_BORDER,
        right: CRM_BORDER,
        innerHorizontal: CRM_BORDER,
        innerVertical: CRM_BORDER,
      },
    },
  ];

  // Cebra alterna limpia (#FFFFFF / #F7FAFC)
  for (let r = 1; r < safeRows; r++) {
    const bg = r % 2 === 1
      ? { red: 1, green: 1, blue: 1 }
      : { red: 247 / 255, green: 250 / 255, blue: 252 / 255 };
    requests.push({
      repeatCell: {
        range: { sheetId, startRowIndex: r, endRowIndex: r + 1, startColumnIndex: 0, endColumnIndex: colCount },
        cell: { userEnteredFormat: { backgroundColor: bg } },
        fields: "userEnteredFormat.backgroundColor",
      },
    });
  }

  // Anchos de columna proporcionados (A..J)
  for (let c = 0; c < LEADS_CRM_COL_WIDTHS.length; c++) {
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: c, endIndex: c + 1 },
        properties: { pixelSize: LEADS_CRM_COL_WIDTHS[c] },
        fields: "pixelSize",
      },
    });
  }

  return requests;
}

export interface LeadsCrmBackendAdapter {
  hasSheetsAccess(userId: number): Promise<boolean>;
  getCachedSpreadsheetId(userId: number, cacheKey: string): Promise<string | null>;
  saveCachedSpreadsheetId(userId: number, cacheKey: string, spreadsheetId: string): Promise<void>;
  deleteCachedSpreadsheetId(userId: number, cacheKey: string): Promise<void>;
  isSpreadsheetAlive(spreadsheetId: string, userId: number): Promise<boolean>;
  findSpreadsheetByTitle(title: string, userId: number): Promise<string | null>;
  createSpreadsheet(title: string, userId: number): Promise<{ ok: boolean; spreadsheetId?: string; error?: string }>;
  readRows(spreadsheetId: string, userId: number): Promise<{ ok: boolean; tabTitle: string; sheetTitle?: string; rows: any[][]; error?: string }>;
  batchWriteRange(spreadsheetId: string, range: string, values: any[][], userId: number, skipStyle?: boolean): Promise<{ ok: boolean; error?: string }>;
  applyVisualStyle?(spreadsheetId: string, tabTitle: string, totalRows: number, userId: number): Promise<void>;
  renameSpreadsheetIfMismatch?(spreadsheetId: string, expectedTitle: string, userId: number): Promise<void>;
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

function trimSegmentedNote(text: string, maxLen: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length <= maxLen) return clean;
  const parts = clean
    .split(/\s*·\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1) {
    const kept: string[] = [];
    for (let i = parts.length - 1; i >= 0; i--) {
      const candidate = [parts[i], ...kept].join(" · ");
      if (candidate.length <= maxLen || kept.length === 0) {
        kept.unshift(parts[i]);
      } else {
        break;
      }
    }
    const joined = kept.join(" · ");
    if (joined.length <= maxLen) return joined;
    const cut = joined.slice(0, maxLen);
    const sp = cut.lastIndexOf(" ");
    return (sp > Math.floor(maxLen * 0.6) ? cut.slice(0, sp) : cut).trim();
  }
  const cut = clean.slice(0, maxLen);
  const sp = cut.lastIndexOf(" ");
  return (sp > Math.floor(maxLen * 0.6) ? cut.slice(0, sp) : cut).trim();
}

function mergeNotes(existingNote: string, newNote: string, maxLen: number = 320): string {
  const prev = String(existingNote || "").replace(/\s+/g, " ").trim();
  const next = String(newNote || "").replace(/\s+/g, " ").trim();
  if (!next) return trimSegmentedNote(prev, maxLen);
  if (!prev) return trimSegmentedNote(next, maxLen);
  if (prev.toLowerCase().includes(next.toLowerCase())) return trimSegmentedNote(prev, maxLen);
  return trimSegmentedNote(`${prev} · ${next}`, maxLen);
}

const BOT_META_OR_GREETING_RE =
  /(?:ha\s+contestado\s+tu\s+bot|eres\s+un\s+bot|eres\s+una\s+ia|gusto\s+en\s+saludarte|gracias\s+por\s+conectar\b|perfecto\s+confirmad[oa]|evento\s+confirmado|un\s+abrazo(?:\s+digital)?)/i;

function mergeObservaciones(existingObs: string, newObs: string): string {
  const cleanPrev = String(existingObs || "")
    .split(/\s*\|\s*|\s*·\s*/)
    .map((s) => s.trim())
    .filter((s) => s && !BOT_META_OR_GREETING_RE.test(s))
    .join(" · ");
  const cleanNext = String(newObs || "").replace(/\s+/g, " ").trim();
  if (!cleanNext || BOT_META_OR_GREETING_RE.test(cleanNext)) {
    return trimSegmentedNote(cleanPrev, 260);
  }
  return mergeNotes(cleanPrev, cleanNext, 260);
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

  async readRows(spreadsheetId: string, userId: number): Promise<{ ok: boolean; tabTitle: string; sheetTitle?: string; rows: any[][]; error?: string }> {
    try {
      const auth = await getGoogleAuthForUser(userId);
      if (auth) {
        const sheets = google.sheets({ version: "v4", auth });
        const meta = await sheets.spreadsheets.get({
          spreadsheetId,
          fields: "properties.title,sheets(properties(title))",
        });
        const sheetTitle = meta?.data?.properties?.title || undefined;
        const tabTitle = meta?.data?.sheets?.[0]?.properties?.title || "Hoja 1";
        const vals = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `${escapeTabName(tabTitle)}!A1:J`,
          valueRenderOption: "UNFORMATTED_VALUE",
        });
        return {
          ok: true,
          tabTitle,
          sheetTitle,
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

  async applyVisualStyle(
    spreadsheetId: string,
    _tabTitle: string,
    totalRows: number,
    userId: number
  ): Promise<void> {
    try {
      const ctx = await getSheetGridAndClient(spreadsheetId, userId);
      if (!ctx) return;
      const requests = buildLeadsCrmVisualStyleRequests(ctx.sheetId, totalRows);
      await ctx.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests },
      });
    } catch (styleErr: any) {
      console.warn("⚠️ [LeadsCRM] No se pudo aplicar formato visual homogéneo:", styleErr?.message || styleErr);
    }
  },

  async renameSpreadsheetIfMismatch(
    spreadsheetId: string,
    expectedTitle: string,
    userId: number
  ): Promise<void> {
    try {
      const auth = await getGoogleAuthForUser(userId);
      if (!auth) return;
      const sheets = google.sheets({ version: "v4", auth });
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ updateSpreadsheetProperties: { properties: { title: expectedTitle }, fields: "title" } }],
        },
      });
      console.log(`🛡️ [LeadsCRM] Título restaurado a "${expectedTitle}" en ${spreadsheetId}`);
    } catch (err: any) {
      console.warn("⚠️ [LeadsCRM] No se pudo restaurar título CRM:", err?.message || err);
    }
  },
};

export function createLeadsCrmService(adapter: LeadsCrmBackendAdapter = defaultAdapter) {
  const styledVersions = new Map<string, number>();

  async function ensureVisualStyle(
    spreadsheetId: string,
    tabTitle: string,
    totalRows: number,
    userId: number,
    force: boolean = false
  ): Promise<void> {
    if (!adapter.applyVisualStyle) return;
    const prevRows = styledVersions.get(spreadsheetId);
    if (!force && prevRows !== undefined && prevRows >= totalRows) return;
    await adapter.applyVisualStyle(spreadsheetId, tabTitle, totalRows, userId);
    styledVersions.set(spreadsheetId, Math.max(prevRows ?? 0, totalRows));
  }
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

    const isBudgetDumpRow = (row: any[]): boolean => {
      if (!Array.isArray(row) || row.length === 0) return false;
      const c0 = String(row[0] ?? "").trim();
      const c1 = String(row[1] ?? "").trim();
      const c2 = String(row[2] ?? "").trim();
      const c3 = String(row[3] ?? "").trim();
      const c4 = String(row[4] ?? "").trim();
      if (/^(?:fecha:|proforma\b|presupuesto\b|factura\b|cliente:|veh[ií]culo:|tel[eé]fono:|unidad$|concepto$|servicio\s*\/|tratamiento\s*\/|cap[ií]tulo\s*\/|datos del emisor|nota(?:\s+fiscal)?:|condiciones:|especialista:|validez:|proyecto:)/i.test(c0)) {
        return true;
      }
      if (/^(?:total|subtotal|iva\b|irpf\b)/i.test(c2) || /^(?:total|subtotal|iva\b|irpf\b)/i.test(c3)) {
        return true;
      }
      if (/^=/.test(c3) || /^=/.test(c4) || /^=SUMA?\(/i.test(`${c2} ${c3} ${c4}`)) {
        return true;
      }
      if (/^(?:diagn[oó]stico\s+inicial|presupuesto\s+sujeto)/i.test(c0) && /^(?:total|subtotal)/i.test(c2)) {
        return true;
      }
      if (/^\d+(?:[.,]\d+)?$/.test(c0) && c1 && !/^\d{4}-\d{2}-\d{2}$/.test(c0) && Number(c0.replace(",", ".")) < 1000 && (!c3 || /^[\d=]/.test(c3))) {
        return true;
      }
      return false;
    };

    const ensureHeadersAndStyle = async (
      spreadsheetId: string
    ): Promise<{ ok: boolean; tabTitle?: string; rowCount?: number; error?: string }> => {
      const readRes = await adapter.readRows(spreadsheetId, userId);
      if (!readRes.ok) {
        return { ok: false, error: readRes.error || "No se pudo leer cabecera del CRM." };
      }
      if (
        adapter.renameSpreadsheetIfMismatch &&
        readRes.sheetTitle &&
        /^(?:presupuesto|proforma|factura|cotizaci[oó]n)/i.test(readRes.sheetTitle.trim()) &&
        !/crm/i.test(readRes.sheetTitle)
      ) {
        await adapter.renameSpreadsheetIfMismatch(spreadsheetId, title, userId);
      }

      const firstRow = readRes.rows[0] || [];
      const secondRowStr = (readRes.rows[1] || []).map((c: any) => String(c || "").toLowerCase()).join(" ");
      const hasCorruptedTallerRow2 =
        secondRowStr.includes("matrícula") && secondRowStr.includes("diagnóstico") && secondRowStr.includes("avería");
      const hasBudgetContamination = readRes.rows.slice(0, 25).some((r) => isBudgetDumpRow(r));
      const hasHeader =
        firstRow.length >= 2 &&
        String(firstRow[0] || "").trim().toLowerCase() === "fecha" &&
        String(firstRow[1] || "").trim().toLowerCase() === "nombre";
      let headersUpdated = false;

      if (hasBudgetContamination) {
        const cleanDataRows = readRes.rows
          .slice(1)
          .filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim() !== "") && !isBudgetDumpRow(r))
          .filter((r) => {
            const nameVal = String(r[1] ?? "").trim();
            const chanOrDate = String(r[0] ?? "").trim() || String(r[2] ?? "").trim();
            return nameVal.length > 0 && chanOrDate.length > 0;
          })
          .map((r) => LEADS_CRM_HEADERS.map((_, idx) => r[idx] ?? ""));
        const totalPad = Math.max(readRes.rows.length + 2, cleanDataRows.length + 1, 16);
        const healedMatrix: any[][] = [[...LEADS_CRM_HEADERS], ...cleanDataRows];
        while (healedMatrix.length < totalPad) {
          healedMatrix.push(["", "", "", "", "", "", "", "", "", ""]);
        }
        const healWrite = await adapter.batchWriteRange(
          spreadsheetId,
          `${escapeTabName(readRes.tabTitle)}!A1:J${healedMatrix.length}`,
          healedMatrix,
          userId,
          true
        );
        if (!healWrite.ok) return { ok: false, error: healWrite.error };
        headersUpdated = true;
        const healedRowCount = Math.max(cleanDataRows.length + 1, 2);
        await ensureVisualStyle(spreadsheetId, readRes.tabTitle || "Hoja 1", healedRowCount, userId, true);
        return { ok: true, tabTitle: readRes.tabTitle, rowCount: healedRowCount };
      }

      if (!hasHeader || firstRow.length < LEADS_CRM_HEADERS.length || !String(firstRow[9] || "").trim()) {
        const w = await adapter.batchWriteRange(
          spreadsheetId,
          `${escapeTabName(readRes.tabTitle)}!A1:J1`,
          [[...LEADS_CRM_HEADERS]],
          userId,
          true
        );
        if (!w.ok) return { ok: false, error: w.error };
        headersUpdated = true;
      }
      if (hasCorruptedTallerRow2) {
        // Si un CRM Taller antiguo recibió fila 2 de Taller_Partes antes del fix, limpiar A2:O2
        await adapter.batchWriteRange(
          spreadsheetId,
          `${escapeTabName(readRes.tabTitle)}!A2:O2`,
          [["", "", "", "", "", "", "", "", "", "", "", "", "", "", ""]],
          userId,
          true
        );
        try {
          const mappedTallerId = await dbService.getDriveFolder(userId, "sheet:Taller_Partes");
          if (mappedTallerId === spreadsheetId) {
            await dbService.deleteDriveFolder(userId, "sheet:Taller_Partes");
          }
        } catch {}
        headersUpdated = true;
      }
      const rowCount = Math.max(readRes.rows.length, 2);
      await ensureVisualStyle(spreadsheetId, readRes.tabTitle || "Hoja 1", rowCount, userId, headersUpdated);
      return { ok: true, tabTitle: readRes.tabTitle, rowCount };
    };

    const cachedId = await adapter.getCachedSpreadsheetId(userId, cacheKey);
    if (cachedId) {
      const alive = await adapter.isSpreadsheetAlive(cachedId, userId);
      if (alive) {
        const hdrCheck = await ensureHeadersAndStyle(cachedId);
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
      const hdrCheck = await ensureHeadersAndStyle(existingRemoteId);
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
    const writeHdr = await adapter.batchWriteRange(newId, "A1:J1", [[...LEADS_CRM_HEADERS]], userId, true);
    if (!writeHdr.ok) {
      return {
        ok: false,
        error: writeHdr.error || "❌ Se creó la hoja CRM pero falló la escritura de cabeceras.",
      };
    }

    await ensureVisualStyle(newId, "Hoja 1", 2, userId, true);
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
    let firstEmptyDataRow = -1;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] || [];
      const rowIsEmpty = !row.some((c) => String(c ?? "").trim() !== "");
      if (rowIsEmpty) {
        if (firstEmptyDataRow < 0) firstEmptyDataRow = i + 1;
        continue;
      }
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
        : firstEmptyDataRow >= 2
          ? firstEmptyDataRow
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
      mergeObservaciones(String(existingRow[9] || ""), String(input.observaciones || "")),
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

    const finalTotalRows = Math.max(rows.length, targetRowNum, 2);
    await ensureVisualStyle(spreadsheetId, readRes.tabTitle || "Hoja 1", finalTotalRows, userId, true);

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
