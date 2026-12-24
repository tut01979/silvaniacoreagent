import { google } from "googleapis";
import { config } from "../config/config.js";
import { buildMadridBoundaryDate } from "../tools/calendarDates.js";
import { getGoogleAuthForUser } from "../tools/googleAuth.js";
import { sheetsCreate, extractSpreadsheetIdFromCreateOutput } from "../tools/sheets.js";
import { formatSafeErrorForLog, formatSafeOpaqueRef } from "../services/security.js";

export type LeadChannelOrigin = "Widget Web" | "WhatsApp Silvania" | (string & {});

export const LEADS_SHEET_HEADERS = [
  "Nombre",
  "Email",
  "Fecha Cita",
  "Hora Cita",
  "Canal de Origen",
  "Voz",
  "ID Evento Calendar",
  "Link Evento Calendar",
  "Link Meet",
  "Observaciones",
] as const;

export interface LeadSheetRecord {
  nombre: string;
  email: string;
  fechaCita: string; // YYYY-MM-DD
  horaCita: string; // HH:mm
  canalOrigen: LeadChannelOrigin;
  voz?: string;
  eventId: string;
  eventLink: string;
  meetLink?: string;
  observaciones?: string;
}

export interface AppendLeadRowResult {
  ok: boolean;
  spreadsheetId: string;
  sheetLink: string;
  deduplicated?: boolean;
  migratedHeaderColI?: boolean;
  migratedHeaderColJ?: boolean;
  rowNumber?: number;
  error?: string;
}

/**
 * Convierte cualquier timestamp ISO/local a fecha (YYYY-MM-DD) y hora (HH:mm) exactas en Europe/Madrid.
 */
export function extractMadridDateAndTime(rawDateTime: string): { fechaCita: string; horaCita: string } {
  const { date } = buildMadridBoundaryDate(rawDateTime, false);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const getPart = (t: string) => parts.find(p => p.type === t)?.value || "00";
  const yyyy = getPart("year");
  const mm = getPart("month");
  const dd = getPart("day");
  let hh = getPart("hour");
  if (hh === "24") hh = "00";
  const min = getPart("minute");

  return {
    fechaCita: `${yyyy}-${mm}-${dd}`,
    horaCita: `${hh}:${min}`,
  };
}

/**
 * Calcula inicio y fin (+durationMinutes) en formato ISO con offset oficial Europe/Madrid.
 */
export function computeMadridSlotIsoRange(
  rawSlotStart: string,
  durationMinutes: number = 30
): { startIso: string; endIso: string; fechaCita: string; horaCita: string } {
  const startDate = buildMadridBoundaryDate(rawSlotStart, false).date;
  const endDate = new Date(startDate.getTime() + durationMinutes * 60000);

  const fmtIso = (d: Date): string => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Madrid",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const gp = (t: string) => parts.find(p => p.type === t)?.value || "00";
    let hh = gp("hour");
    if (hh === "24") hh = "00";

    let offset = "+01:00";
    try {
      const tzParts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Europe/Madrid",
        timeZoneName: "shortOffset",
      }).formatToParts(d);
      const tzName = tzParts.find(p => p.type === "timeZoneName")?.value || "GMT+1";
      const m = tzName.match(/([+-])(\d{1,2})(?::?(\d{2}))?/);
      if (m) offset = `${m[1]}${m[2].padStart(2, "0")}:${m[3] || "00"}`;
    } catch {}

    return `${gp("year")}-${gp("month")}-${gp("day")}T${hh}:${gp("minute")}:${gp("second")}${offset}`;
  };

  const startIso = fmtIso(startDate);
  const endIso = fmtIso(endDate);
  const { fechaCita, horaCita } = extractMadridDateAndTime(startIso);
  return { startIso, endIso, fechaCita, horaCita };
}

function escapeSheetTabName(title: string): string {
  return `'${String(title || "Hoja 1").replace(/'/g, "''")}'`;
}

const LEAD_COL_WIDTHS = [175, 225, 120, 95, 150, 115, 245, 310, 260, 340];
const LEAD_BORDER_COLOR = { red: 203 / 255, green: 213 / 255, blue: 225 / 255 };
const LEAD_BORDER = { style: "SOLID", width: 1, color: LEAD_BORDER_COLOR };

export function buildLeadsSheetVisualStyleRequests(sheetId: number, totalRows: number): any[] {
  const safeRows = Math.max(totalRows, 2);
  const colCount = LEADS_SHEET_HEADERS.length; // 10 (A..J)

  const requests: any[] = [
    // Congelar cabecera fila 1
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: "gridProperties.frozenRowCount",
      },
    },
    // Fila 1 (A1:I1): cabecera corporativa Silvania uniforme (#1a365d, blanco negrita centrado)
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
    // Datos A..G: alineación vertical, CLIP limpio, fuente uniforme Arial 10pt sin negrita
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: 7 },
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
    // Columnas H..I (URLs Calendar y Meet): misma fuente y CLIP pero conservando color azul de hipervínculo
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 7, endColumnIndex: 9 },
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
    // Columna J (Observaciones): texto envuelto y legible con la necesidad concreta del lead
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
    // Columna C: Fecha Cita YYYY-MM-DD centrada
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 2, endColumnIndex: 3 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "CENTER",
            numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,numberFormat)",
      },
    },
    // Columna D: Hora Cita HH:mm centrada
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 3, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "CENTER",
            numberFormat: { type: "TIME", pattern: "hh:mm" },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,numberFormat)",
      },
    },
    // Columnas E..F (Canal de Origen, Voz): centradas
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: safeRows, startColumnIndex: 4, endColumnIndex: 6 },
        cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } },
        fields: "userEnteredFormat.horizontalAlignment",
      },
    },
    // Altura uniforme para todas las filas de datos (evita filas gigantes con URLs envueltas)
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: safeRows },
        properties: { pixelSize: 42 },
        fields: "pixelSize",
      },
    },
    // Bordes limpios y homogéneos en toda la tabla A1:J{safeRows}
    {
      updateBorders: {
        range: { sheetId, startRowIndex: 0, endRowIndex: safeRows, startColumnIndex: 0, endColumnIndex: colCount },
        top: LEAD_BORDER,
        bottom: LEAD_BORDER,
        left: LEAD_BORDER,
        right: LEAD_BORDER,
        innerHorizontal: LEAD_BORDER,
        innerVertical: LEAD_BORDER,
      },
    },
  ];

  // Cebra alterna limpia (#FFFFFF / #F7FAFC) en todas las filas de datos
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
  for (let c = 0; c < LEAD_COL_WIDTHS.length; c++) {
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: c, endIndex: c + 1 },
        properties: { pixelSize: LEAD_COL_WIDTHS[c] },
        fields: "pixelSize",
      },
    });
  }

  return requests;
}

export async function applyLeadsSheetVisualStyle(
  sheets: any,
  spreadsheetId: string,
  sheetId: number,
  totalRows: number
): Promise<void> {
  if (!sheets?.spreadsheets?.batchUpdate || typeof sheets.spreadsheets.batchUpdate !== "function") {
    return;
  }
  try {
    const requests = buildLeadsSheetVisualStyleRequests(sheetId, totalRows);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests },
    });
  } catch (styleErr: any) {
    console.warn("⚠️ [LeadsSheet] No se pudo aplicar formato visual homogéneo:", styleErr?.message || styleErr);
  }
}

/**
 * Consolida observaciones del formulario y mensajes recientes del visitante/lead
 * filtrando confirmaciones vacías, emails sueltos o elecciones de franja horaria.
 */
function trimToWordBoundary(text: string, maxLength: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length <= maxLength) return clean;
  const sliced = clean.slice(0, maxLength);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxLength * 0.6)) {
    return sliced.slice(0, lastSpace).trim();
  }
  return sliced.trim();
}

export function buildLeadObservationsSummary(opts: {
  explicitNotes?: string;
  messages?: Array<{ role?: string; sender?: string; text?: string; content?: string }>;
  maxLength?: number;
}): string {
  const maxLen = opts.maxLength ?? 220;
  const cleanExplicit = String(opts.explicitNotes || "").replace(/\s+/g, " ").trim();

  const snippets: string[] = [];
  const seen = new Set<string>();
  const noiseOnlyRegex =
    /^(?:hola+|buen[oa]s(?:\s+(?:d[ií]as|tardes|noches))?|ok(?:ay)?|s[ií]|no|vale|perfecto|genial|gracias|muchas gracias|adelante|dale|de acuerdo|confirm[oa]d[oa]?|perfecto\s+confirmad[oa]|evento\s+confirmado|eso es|el\s+primer[oa]|la\s+primer[oa]|el\s+segund[oa]|la\s+segund[oa]|el\s+\d{1,2}|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})$/i;
  const metaChatterRegex =
    /(?:ha\s+contestado\s+tu\s+bot|eres\s+un\s+bot|eres\s+una\s+ia|gusto\s+en\s+saludarte|gracias\s+por\s+conectar\b|encantad[oa]\s+de\s+conocerte|quedo\s+atent[oa]\s+a\s+tus\s+espacios|un\s+abrazo(?:\s+digital)?|nos\s+vemos\s+(?:a\s+las|a\s+tus|el\s+(?:lunes|martes|mi[eé]rcoles|jueves|viernes)))/i;

  for (const m of opts.messages || []) {
    const role = String(m?.role || m?.sender || "").toLowerCase();
    if (role !== "user" && role !== "lead") continue;
    const rawText = String(m?.text ?? m?.content ?? "").replace(/\s+/g, " ").trim();
    if (!rawText || rawText.length < 4) continue;
    const stripped = rawText.replace(/[.!?¡¿,]+$/g, "").trim();
    if (noiseOnlyRegex.test(stripped) || metaChatterRegex.test(stripped)) continue;
    const key = stripped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    snippets.push(trimToWordBoundary(rawText, 120));
  }

  const chatSummary = snippets.slice(-2).join(" · ");
  if (cleanExplicit && chatSummary) {
    if (chatSummary.toLowerCase().includes(cleanExplicit.toLowerCase())) {
      return trimToWordBoundary(chatSummary, maxLen);
    }
    if (cleanExplicit.toLowerCase().includes(chatSummary.toLowerCase())) {
      return trimToWordBoundary(cleanExplicit, maxLen);
    }
    return trimToWordBoundary(`${cleanExplicit} · ${chatSummary}`, maxLen);
  }
  return trimToWordBoundary(cleanExplicit || chatSummary, maxLen);
}

/**
 * Registra automáticamente una fila en la Sheet canónica "Leads y Citas Agendadas"
 * manteniendo idempotencia por eventId (columna G) y migración suave de columnas I ("Link Meet") y J ("Observaciones").
 */
export async function appendLeadRow(
  lead: LeadSheetRecord,
  ownerUserId?: number,
  sheetsClientOverride?: any
): Promise<AppendLeadRowResult> {
  const adminId = ownerUserId || config.marketing?.adminIds?.[0] || 1572946817;
  let spreadsheetId = (config.leads?.sheetId || "").trim();

  // Solo si LEADS_SHEET_ID viniera explícitamente vacío se crearía hoja nueva en silvania/
  if (!spreadsheetId && !sheetsClientOverride) {
    try {
      const createOut = await sheetsCreate(config.leads?.sheetTitle || "Leads y Citas Agendadas", adminId);
      spreadsheetId = extractSpreadsheetIdFromCreateOutput(createOut) || "";
    } catch (cErr: any) {
      return {
        ok: false,
        spreadsheetId: "",
        sheetLink: "",
        error: `No se pudo crear hoja alternativa de leads: ${cErr?.message || cErr}`,
      };
    }
  }

  if (!spreadsheetId) {
    return {
      ok: false,
      spreadsheetId: "",
      sheetLink: "",
      error: "LEADS_SHEET_ID no está configurado ni disponible.",
    };
  }

  const sheetLink = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

  try {
    let sheets = sheetsClientOverride;
    if (!sheets) {
      const auth = await getGoogleAuthForUser(adminId);
      if (!auth) {
        return {
          ok: false,
          spreadsheetId,
          sheetLink,
          error: `Falta OAuth de Google vinculado para la cuenta admin (${adminId}).`,
        };
      }
      sheets = google.sheets({ version: "v4", auth });
    }

    // 1. Obtener nombre e ID reales de la primera pestaña sin asumir "Hoja 1" o "Sheet1"
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "spreadsheetId,properties.title,sheets(properties(sheetId,title))",
    });
    const firstSheetProps = meta?.data?.sheets?.[0]?.properties;
    const firstTabTitle = firstSheetProps?.title || "Hoja 1";
    const firstSheetId = Number(firstSheetProps?.sheetId ?? 0);
    const safeTab = escapeSheetTabName(firstTabTitle);

    // 2. Lectura actual A1:J (cabeceras + filas existentes para idempotencia y primera fila vacía)
    const valuesRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${safeTab}!A1:J`,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const rows: any[][] = Array.isArray(valuesRes?.data?.values) ? valuesRes.data.values : [];

    // 3. Idempotencia: comprobar si eventId ya existe en la columna G (índice 6)
    const cleanEventId = String(lead.eventId || "").trim();
    if (cleanEventId) {
      for (let i = 1; i < rows.length; i++) {
        const colG = String(rows[i]?.[6] ?? "").trim();
        if (colG === cleanEventId) {
          console.log(`ℹ️ [LeadsSheet] Evento ${cleanEventId} ya existe en fila ${i + 1}; evitando duplicado.`);
          return {
            ok: true,
            spreadsheetId,
            sheetLink,
            deduplicated: true,
            rowNumber: i + 1,
          };
        }
      }
    }

    // 4. Calcular primera fila vacía real y verificar migración suave de cabeceras I1 ("Link Meet") y J1 ("Observaciones")
    let lastNonEmptyIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      const hasContent = Array.isArray(rows[i]) && rows[i].some(cell => String(cell ?? "").trim() !== "");
      if (hasContent) lastNonEmptyIdx = i;
    }

    const batchData: Array<{ range: string; values: any[][] }> = [];
    let migratedHeaderColI = false;
    let migratedHeaderColJ = false;

    if (lastNonEmptyIdx < 0) {
      // Hoja completamente vacía: crear cabeceras A1:J1 sin inventar otras columnas
      batchData.push({
        range: `${safeTab}!A1:J1`,
        values: [[...LEADS_SHEET_HEADERS]],
      });
      lastNonEmptyIdx = 0;
    } else {
      // Hoja existente (A-H intactas): añadir solo I1="Link Meet" y J1="Observaciones" si faltan
      const headerColI = String(rows[0]?.[8] ?? "").trim();
      if (!headerColI) {
        batchData.push({
          range: `${safeTab}!I1:I1`,
          values: [["Link Meet"]],
        });
        migratedHeaderColI = true;
      }
      const headerColJ = String(rows[0]?.[9] ?? "").trim();
      if (!headerColJ) {
        batchData.push({
          range: `${safeTab}!J1:J1`,
          values: [["Observaciones"]],
        });
        migratedHeaderColJ = true;
      }
    }

    const rawFecha = String(lead.fechaCita || "").trim();
    const rawHora = String(lead.horaCita || "").trim();
    const normFecha = /^\d{4}-\d{2}-\d{2}$/.test(rawFecha)
      ? rawFecha
      : extractMadridDateAndTime(rawFecha).fechaCita;
    const normHoraMatch = rawHora.match(/^(\d{1,2}):(\d{2})/);
    const normHora = normHoraMatch
      ? `${normHoraMatch[1].padStart(2, "0")}:${normHoraMatch[2]}`
      : extractMadridDateAndTime(rawFecha).horaCita;

    const targetRowNumber = Math.max(2, lastNonEmptyIdx + 2);
    const newRowValues = [
      String(lead.nombre || "").trim(),
      String(lead.email || "").trim(),
      normFecha,
      normHora,
      String(lead.canalOrigen || "Widget Web").trim(),
      String(lead.voz || "").trim(),
      cleanEventId,
      String(lead.eventLink || "")
        .trim()
        .replace(/^https:\/\/www\.google\.com\/calendar\//i, "https://calendar.google.com/calendar/"),
      String(lead.meetLink || "").trim(),
      String(lead.observaciones || "").trim(),
    ];

    batchData.push({
      range: `${safeTab}!A${targetRowNumber}:J${targetRowNumber}`,
      values: [newRowValues],
    });

    // 5. Escritura batch única (cabeceras I1/J1 si faltaban + fila nueva en primera fila vacía)
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: batchData,
      },
    });

    // 6. Mantener estructura visual homogénea (cabeceras I1/J1, bordes, zebra, anchos, alturas y formato YYYY-MM-DD / HH:mm)
    await applyLeadsSheetVisualStyle(sheets, spreadsheetId, firstSheetId, targetRowNumber);

    console.log(
      `📊 [LeadsSheet] Fila ${targetRowNumber} añadida (${formatSafeOpaqueRef(spreadsheetId, "sheet")}) ` +
      `canal="${lead.canalOrigen}" [event=${formatSafeOpaqueRef(cleanEventId, "evt")}${migratedHeaderColI ? ", +I1 Link Meet" : ""}${migratedHeaderColJ ? ", +J1 Observaciones" : ""}]`
    );

    return {
      ok: true,
      spreadsheetId,
      sheetLink,
      deduplicated: false,
      migratedHeaderColI,
      migratedHeaderColJ,
      rowNumber: targetRowNumber,
    };
  } catch (err: any) {
    console.error(`❌ [LeadsSheet] Error registrando lead (${formatSafeOpaqueRef(lead.eventId || lead.email, "lead")}):`, formatSafeErrorForLog(err));
    return {
      ok: false,
      spreadsheetId,
      sheetLink,
      error: err?.message || String(err),
    };
  }
}
