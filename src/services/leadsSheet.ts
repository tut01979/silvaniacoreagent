import { google } from "googleapis";
import { config } from "../config/config.js";
import { buildMadridBoundaryDate } from "../tools/calendarDates.js";
import { getGoogleAuthForUser } from "../tools/googleAuth.js";
import { sheetsCreate, extractSpreadsheetIdFromCreateOutput } from "../tools/sheets.js";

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
}

export interface AppendLeadRowResult {
  ok: boolean;
  spreadsheetId: string;
  sheetLink: string;
  deduplicated?: boolean;
  migratedHeaderColI?: boolean;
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

/**
 * Registra automáticamente una fila en la Sheet canónica "Leads y Citas Agendadas"
 * manteniendo idempotencia por eventId (columna G) y migración suave de columna I ("Link Meet").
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

    // 1. Obtener nombre real de la primera pestaña sin asumir "Hoja 1" o "Sheet1"
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "spreadsheetId,properties.title,sheets(properties(sheetId,title))",
    });
    const firstTabTitle = meta?.data?.sheets?.[0]?.properties?.title || "Hoja 1";
    const safeTab = escapeSheetTabName(firstTabTitle);

    // 2. Lectura actual A1:I (cabeceras + filas existentes para idempotencia y primera fila vacía)
    const valuesRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${safeTab}!A1:I`,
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

    // 4. Calcular primera fila vacía real y verificar migración suave de cabecera I1 ("Link Meet")
    let lastNonEmptyIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      const hasContent = Array.isArray(rows[i]) && rows[i].some(cell => String(cell ?? "").trim() !== "");
      if (hasContent) lastNonEmptyIdx = i;
    }

    const batchData: Array<{ range: string; values: any[][] }> = [];
    let migratedHeaderColI = false;

    if (lastNonEmptyIdx < 0) {
      // Hoja completamente vacía: crear cabeceras A1:I1 sin inventar otras columnas
      batchData.push({
        range: `${safeTab}!A1:I1`,
        values: [[...LEADS_SHEET_HEADERS]],
      });
      lastNonEmptyIdx = 0;
    } else {
      // Hoja existente (A-H intactas): añadir solo I1="Link Meet" si falta
      const headerColI = String(rows[0]?.[8] ?? "").trim();
      if (!headerColI) {
        batchData.push({
          range: `${safeTab}!I1:I1`,
          values: [["Link Meet"]],
        });
        migratedHeaderColI = true;
      }
    }

    const targetRowNumber = Math.max(2, lastNonEmptyIdx + 2);
    const newRowValues = [
      String(lead.nombre || "").trim(),
      String(lead.email || "").trim(),
      String(lead.fechaCita || "").trim(),
      String(lead.horaCita || "").trim(),
      String(lead.canalOrigen || "Widget Web").trim(),
      String(lead.voz || "").trim(),
      cleanEventId,
      String(lead.eventLink || "").trim(),
      String(lead.meetLink || "").trim(),
    ];

    batchData.push({
      range: `${safeTab}!A${targetRowNumber}:I${targetRowNumber}`,
      values: [newRowValues],
    });

    // 5. Escritura batch única (cabecera I1 si faltaba + fila nueva en primera fila vacía)
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: batchData,
      },
    });

    console.log(
      `📊 [LeadsSheet] Fila ${targetRowNumber} añadida en '${firstTabTitle}' (${spreadsheetId}) ` +
      `para ${lead.nombre} (${lead.canalOrigen}) [eventId=${cleanEventId}${migratedHeaderColI ? ", +I1 Link Meet" : ""}]`
    );

    return {
      ok: true,
      spreadsheetId,
      sheetLink,
      deduplicated: false,
      migratedHeaderColI,
      rowNumber: targetRowNumber,
    };
  } catch (err: any) {
    console.error(`❌ [LeadsSheet] Error registrando lead (${lead.eventId || lead.email}):`, err?.message || err);
    return {
      ok: false,
      spreadsheetId,
      sheetLink,
      error: err?.message || String(err),
    };
  }
}
