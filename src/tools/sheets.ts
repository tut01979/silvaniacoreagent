import { runGog } from "./gogWrapper.js";
import { formatFolderLink } from "../services/linkFormatter.js";
import { folderCacheService, isNotFoundError, isZombieFolder } from "../services/folderCache.js";
import { userContextStore } from "../services/context.js";
import { dbService } from "../database/db.js";
import { config } from "../config/config.js";
import { getGoogleAuthForUser } from "./googleAuth.js";
import { google } from "googleapis";
import {
  SECTOR_TEMPLATES,
  INVOICE_TYPES,
  resolveDocumentSector,
  resolveInvoiceType,
  type BudgetSectorTemplateConfig,
  type DocumentTemplateSector,
  type InvoiceDocumentType,
} from "../config/documentTemplates.js";
import { userWorkspaceProfile } from "../services/userWorkspaceProfile.js";

const SEP = "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━";

export const TALLER_PARTES_TITLE = "Taller_Partes";
export const TALLER_PARTES_HEADERS = [
  "ID",
  "Fecha",
  "Cliente",
  "Teléfono",
  "Matrícula",
  "Marca/Modelo",
  "Km",
  "Avería",
  "Diagnóstico",
  "Presupuesto_neto",
  "IVA",
  "Total",
  "Estado",
  "Notas",
  "Link_fotos"
];

export function isValidSpreadsheetId(id?: string): boolean {
  if (!id || typeof id !== "string") return false;
  const clean = id.trim();
  if (clean.length < 20 || clean.length > 80) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) return false;

  // Detección de patrones repetidos (mismo bloque de 8+ caracteres repetido 3+ veces)
  for (let len = 8; len <= clean.length / 3; len++) {
    for (let i = 0; i <= clean.length - len * 3; i++) {
      const chunk = clean.substring(i, i + len);
      const rest = clean.substring(i + len);
      if (rest.startsWith(chunk + chunk) || rest.startsWith(chunk + "-" + chunk)) {
        return false;
      }
    }
  }

  return true;
}

export async function isSpreadsheetTrashedOrMissing(spreadsheetId: string, userId: number): Promise<boolean> {
  if (!isValidSpreadsheetId(spreadsheetId)) return true;

  // 1. Verificación directa con googleapis (Drive v3)
  try {
    const authClient = await getGoogleAuthForUser(userId);
    if (authClient) {
      const drive = google.drive({ version: "v3", auth: authClient });
      const fileRes = await drive.files.get({
        fileId: spreadsheetId,
        fields: "id, name, trashed"
      });
      if (fileRes.data.trashed === true) {
        console.warn(`🗑️ [Sheets] Hoja ${spreadsheetId} detectada en papelera (trashed: true).`);
        return true;
      }
      return false;
    }
  } catch (apiErr: any) {
    const errMsg = apiErr?.message || String(apiErr);
    if (isNotFoundError(errMsg) || errMsg.includes("404") || errMsg.includes("notFound") || errMsg.includes("File not found")) {
      console.warn(`❌ [Sheets] Hoja ${spreadsheetId} no encontrada (404/notFound):`, errMsg);
      return true;
    }
  }

  // 2. Fallback con gog CLI
  try {
    const res = await runGog(`drive get ${spreadsheetId} --json`, userId);
    const parsed = JSON.parse(res);
    const file = parsed.file || parsed;
    if (file?.trashed === true) {
      console.warn(`🗑️ [Sheets] Hoja ${spreadsheetId} detectada en papelera vía CLI (trashed: true).`);
      return true;
    }
    return false;
  } catch (cliErr: any) {
    const errMsg = cliErr?.message || String(cliErr);
    if (isNotFoundError(errMsg) || errMsg.includes("404") || errMsg.includes("notFound") || errMsg.includes("File not found") || errMsg.toLowerCase().includes("trash")) {
      console.warn(`❌ [Sheets] Falló drive get para ${spreadsheetId} (posiblemente borrado/trashed):`, errMsg);
      return true;
    }
  }

  return false;
}

export function normalizeValuesMatrix(values: any): any[][] {
  if (values === null || values === undefined) {
    return [];
  }

  let rawMatrix: any[][];

  if (Array.isArray(values)) {
    if (values.length === 0) return [];
    if (!Array.isArray(values[0])) {
      rawMatrix = [values];
    } else {
      rawMatrix = values;
    }
  } else if (typeof values === "string") {
    const trimmed = values.trim();

    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) return [];
          if (!Array.isArray(parsed[0])) {
            rawMatrix = [parsed];
          } else {
            rawMatrix = parsed;
          }
        } else {
          rawMatrix = [[parsed]];
        }
      } catch (e: any) {
        console.warn("⚠️ [Sheets] Error al parsear values como JSON, intentando fallback:", e?.message);
        if (trimmed.includes(";")) {
          rawMatrix = [trimmed.split(";").map(cell => cell.trim())];
        } else {
          const lines = trimmed.split("\n").filter(l => l.trim() !== "");
          rawMatrix = lines.map(line => {
            const sep = line.includes("|") ? "|" : ",";
            return line.split(sep).map(c => c.trim());
          });
        }
      }
    } else if (trimmed.includes(";")) {
      // Si es string con ';' y NO es JSON → split por ';' en UNA fila (solo fallback legacy)
      rawMatrix = [trimmed.split(";").map(cell => cell.trim())];
    } else {
      const processed = trimmed.replace(/0,21/g, "21%").replace(/0\.21/g, "21%");
      const lines = processed.split("\n").filter(l => l.trim() !== "");
      if (lines.length === 0) return [];
      rawMatrix = lines.map(line => {
        const sep = line.includes("|") ? "|" : ",";
        return line.split(sep).map(c => c.trim());
      });
    }
  } else {
    rawMatrix = [[values]];
  }

  return rawMatrix.map(row => {
    if (!Array.isArray(row)) return [String(row ?? "")];
    return row.map(cell => {
      if (cell === null || cell === undefined) return "";
      if (typeof cell === "number") return cell;
      if (typeof cell === "boolean") return cell;

      const str = String(cell).trim();
      // Evitar que números telefónicos o textos con '+' inicial sean interpretados como fórmulas inválidas (#ERROR!)
      if (str.startsWith("+") && !str.startsWith("=")) {
        return `'${str}`;
      }
      // Si es un número puro sin ceros a la izquierda, no fecha y no teléfono largo con '+'
      if (str !== "" && !isNaN(Number(str)) && !/^0[0-9]+/.test(str) && !str.includes("-") && !str.includes("/")) {
        return Number(str);
      }
      return str;
    });
  });
}

export async function findExistingTallerPartes(userId: number): Promise<string | null> {
  const uId = userId || userContextStore.getStore()?.userId || 0;

  // 1. Consultar en la base de datos (drive_folders)
  const cachedId = await dbService.getDriveFolder(uId, "sheet:Taller_Partes");
  if (cachedId) {
    const isDead = await isSpreadsheetTrashedOrMissing(cachedId, uId);
    if (isDead) {
      console.warn(`🗑️ [Sheets] Taller_Partes en caché (${cachedId}) está en papelera o no existe. Purgando clave sheet:Taller_Partes de DB...`);
      await dbService.deleteDriveFolder(uId, "sheet:Taller_Partes");
      await dbService.deleteDriveFolderById(uId, cachedId);
    } else if (isValidSpreadsheetId(cachedId)) {
      return cachedId;
    }
  }

  // 2. Si no está en BD o fue purgado, buscar en Google Drive por nombre exacto con trashed = false
  try {
    const searchRes = await runGog(
      `drive search "name = 'Taller_Partes' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false" --raw-query --json`,
      uId
    );
    const parsed = JSON.parse(searchRes);
    const files: any[] = parsed.files || (Array.isArray(parsed) ? parsed : []);
    for (const f of files) {
      if (f.id && isValidSpreadsheetId(f.id) && !f.trashed) {
        const isDead = await isSpreadsheetTrashedOrMissing(f.id, uId);
        if (!isDead) {
          await dbService.saveDriveFolder(uId, "sheet:Taller_Partes", f.id);
          return f.id;
        } else {
          console.warn(`🗑️ [Sheets] Archivo en Drive '${f.id}' está en papelera/404. Purgando de DB...`);
          await dbService.deleteDriveFolderById(uId, f.id);
        }
      }
    }
  } catch (sErr: any) {
    console.warn("⚠️ [Sheets] Error buscando Taller_Partes en Drive:", sErr.message);
  }

  return null;
}

export async function formatTallerPartesSheet(spreadsheetId: string, userId?: number): Promise<void> {
  const uId = userId || userContextStore.getStore()?.userId || 0;
  
  // Fila 1: Título corporativo con merge A1:O1
  // Fila 2: Cabeceras estructuradas
  const initialMatrix = [
    ["PARTES DE TALLER — Silvania", "", "", "", "", "", "", "", "", "", "", "", "", "", ""],
    TALLER_PARTES_HEADERS
  ];

  try {
    const authClient = await getGoogleAuthForUser(uId);
    if (authClient) {
      const sheets = google.sheets({ version: "v4", auth: authClient });

      const meta = await sheets.spreadsheets.get({ spreadsheetId });
      const sheetId = meta.data.sheets?.[0]?.properties?.sheetId || 0;

      // Actualizar valores de A1:O2
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "A1:O2",
        valueInputOption: "USER_ENTERED",
        requestBody: { values: initialMatrix }
      });

      const requests: any[] = [
        // A. Merge A1:O1 para el título
        {
          mergeCells: {
            range: {
              sheetId,
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: 0,
              endColumnIndex: 15
            },
            mergeType: "MERGE_ALL"
          }
        },
        // B. Estilo fila 1: Fondo #1a365d, texto blanco, negrita, tamaño 13, centrado
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: 0,
              endColumnIndex: 15
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 26 / 255, green: 54 / 255, blue: 93 / 255 },
                horizontalAlignment: "CENTER",
                verticalAlignment: "MIDDLE",
                textFormat: {
                  foregroundColor: { red: 1, green: 1, blue: 1 },
                  bold: true,
                  fontSize: 13
                }
              }
            },
            fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)"
          }
        },
        // C. Estilo fila 2: Cabeceras con fondo oscuro (#2d3748), texto blanco, negrita, wrap text, centrado vertical y horizontal (una celda por columna, sin merge)
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 1,
              endRowIndex: 2,
              startColumnIndex: 0,
              endColumnIndex: 15
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 45 / 255, green: 55 / 255, blue: 72 / 255 },
                wrapStrategy: "WRAP",
                horizontalAlignment: "CENTER",
                verticalAlignment: "MIDDLE",
                textFormat: {
                  foregroundColor: { red: 1, green: 1, blue: 1 },
                  bold: true,
                  fontSize: 10
                }
              }
            },
            fields: "userEnteredFormat(backgroundColor,textFormat,wrapStrategy,horizontalAlignment,verticalAlignment)"
          }
        },
        // D. Freeze fila 2
        {
          updateSheetProperties: {
            properties: {
              sheetId,
              gridProperties: {
                frozenRowCount: 2
              }
            },
            fields: "gridProperties.frozenRowCount"
          }
        },
        // E. Formato columnas J:L (índices 9, 10, 11) como número con 2 decimales
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 2,
              endRowIndex: 1000,
              startColumnIndex: 9,
              endColumnIndex: 12
            },
            cell: {
              userEnteredFormat: {
                numberFormat: {
                  type: "NUMBER",
                  pattern: "#,##0.00"
                },
                horizontalAlignment: "RIGHT"
              }
            },
            fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
          }
        },
        // F. Formato columnas D (Teléfono, 3) y E (Matrícula, 4) como texto
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: 2,
              endRowIndex: 1000,
              startColumnIndex: 3,
              endColumnIndex: 5
            },
            cell: {
              userEnteredFormat: {
                numberFormat: {
                  type: "TEXT"
                },
                horizontalAlignment: "LEFT"
              }
            },
            fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
          }
        },
        // G. Altura de filas
        {
          updateDimensionProperties: {
            range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 },
            properties: { pixelSize: 42 },
            fields: "pixelSize"
          }
        },
        {
          updateDimensionProperties: {
            range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: 2 },
            properties: { pixelSize: 34 },
            fields: "pixelSize"
          }
        }
      ];

      // H. Anchos de columnas mínimos (Avería y Diagnóstico más anchos)
      const colWidths: { [col: number]: number } = {
        0: 90,   // ID
        1: 110,  // Fecha
        2: 170,  // Cliente
        3: 120,  // Teléfono
        4: 110,  // Matrícula
        5: 170,  // Marca/Modelo
        6: 90,   // Km
        7: 280,  // Avería
        8: 280,  // Diagnóstico
        9: 140,  // Presupuesto_neto
        10: 110, // IVA
        11: 120, // Total
        12: 120, // Estado
        13: 220, // Notas
        14: 200  // Link_fotos
      };

      for (const [colIdxStr, width] of Object.entries(colWidths)) {
        const colIdx = parseInt(colIdxStr, 10);
        requests.push({
          updateDimensionProperties: {
            range: { sheetId, dimension: "COLUMNS", startIndex: colIdx, endIndex: colIdx + 1 },
            properties: { pixelSize: width },
            fields: "pixelSize"
          }
        });
      }

      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests }
      });
      console.log(`✅ [Sheets] Formato profesional aplicado con éxito a Taller_Partes (${spreadsheetId})`);
      return;
    }
  } catch (apiErr: any) {
    console.warn("⚠️ [Sheets] Error aplicando batchUpdate con googleapis, aplicando fallback vía gog CLI:", apiErr.message);
  }

  // Fallback con comandos CLI de gog
  try {
    const jsonMatrix = JSON.stringify(initialMatrix);
    await runGog(`sheets update ${spreadsheetId} "A1:O2" --values-json '${jsonMatrix}' --input USER_ENTERED`, uId);
    await runGog(`sheets merge ${spreadsheetId} "A1:O1" --type MERGE_ALL`, uId);
    await runGog(`sheets freeze ${spreadsheetId} --rows=2`, uId);
    await runGog(`sheets resize-columns ${spreadsheetId} "H:I" --width=280`, uId);
  } catch (cliErr: any) {
    console.warn("⚠️ [Sheets] Fallback CLI parcial en formatTallerPartesSheet:", cliErr.message);
  }
}

const SILVANIA_BORDER = {
  style: "SOLID",
  color: { red: 203 / 255, green: 213 / 255, blue: 224 / 255 }
};

export async function getSheetGridAndClient(spreadsheetId: string, userId: number) {
  const authClient = await getGoogleAuthForUser(userId);
  if (!authClient) return null;
  const sheets = google.sheets({ version: "v4", auth: authClient });
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const sheetId = meta.data.sheets?.[0]?.properties?.sheetId || 0;
  return { sheets, sheetId };
}

export async function clearSheetValuesAndFormatting(spreadsheetId: string, userId: number, rowsToReset: number = 80, colsToReset: number = 8): Promise<string | null> {
  try {
    const authClient = await getGoogleAuthForUser(userId);
    if (!authClient) return null;
    const sheets = google.sheets({ version: "v4", auth: authClient });
    const meta = await sheets.spreadsheets.get({ spreadsheetId });
    const firstSheet = meta.data.sheets?.[0];
    const sheetId = firstSheet?.properties?.sheetId || 0;
    const existingTitle = meta.data.properties?.title || null;
    const colLetter = String.fromCharCode(64 + Math.max(4, Math.min(26, colsToReset)));
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `A1:${colLetter}${rowsToReset}`
    });
    const maxCols = Math.max(colsToReset, firstSheet?.properties?.gridProperties?.columnCount ? Math.min(26, firstSheet.properties.gridProperties.columnCount) : 8);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          { unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: rowsToReset, startColumnIndex: 0, endColumnIndex: maxCols } } },
          {
            repeatCell: {
              range: { sheetId, startRowIndex: 0, endRowIndex: rowsToReset, startColumnIndex: 0, endColumnIndex: maxCols },
              cell: { userEnteredFormat: {} },
              fields: "userEnteredFormat"
            }
          }
        ]
      }
    });
    return existingTitle;
  } catch (err: any) {
    console.warn("⚠️ [Sheets] No se pudo limpiar rango previo antes de actualizar in-place:", err.message);
    return null;
  }
}

function colIdxToLetter(idx0: number): string {
  return String.fromCharCode(65 + Math.max(0, Math.min(25, idx0)));
}

function getSafeUserBrandContext(userId?: number): { brand: string; sector: string } {
  if (!userId || userId <= 0) return { brand: "", sector: "" };
  try {
    const prof = userWorkspaceProfile.getLocalProfile(userId, false);
    return {
      brand: String(prof?.nombreMarca || "").trim(),
      sector: `${prof?.sectorActividad || ""} ${prof?.queOfrece || ""}`.trim(),
    };
  } catch {
    return { brand: "", sector: "" };
  }
}

export async function formatInvoiceSheet(
  spreadsheetId: string,
  rowCountOrMatrix: number | any[][],
  userId: number,
  sectorOpt?: DocumentTemplateSector
): Promise<void> {
  try {
    const ctx = await getSheetGridAndClient(spreadsheetId, userId);
    if (!ctx) return;
    const { sheets, sheetId } = ctx;
    const matrix = Array.isArray(rowCountOrMatrix) ? rowCountOrMatrix : null;
    const totalRows = Math.max(Array.isArray(rowCountOrMatrix) ? rowCountOrMatrix.length : rowCountOrMatrix, 18);
    const detectedHeader = matrix
      ? matrix.findIndex((r) => {
          const c0 = String(r?.[0] || "").trim().toLowerCase();
          return (
            c0 === "concepto" ||
            c0 === "servicio / entregable" ||
            c0 === "tratamiento / acto" ||
            c0 === "capítulo / gremio" ||
            c0 === "servicio / gestión" ||
            c0 === "servicio / actuación"
          );
        })
      : -1;
    const itemsHeaderIdx = detectedHeader >= 0 ? detectedHeader : 10;
    const colCount = matrix && matrix[itemsHeaderIdx]?.length ? Math.max(4, matrix[itemsHeaderIdx].length) : 4;
    const firstItemIdx = itemsHeaderIdx + 1;

    const detectedSubtotal = matrix
      ? matrix.findIndex(
          (r, idx) =>
            idx > itemsHeaderIdx &&
            /^(subtotal|iva|retenci[oó]n|total)/i.test(String(r?.[colCount - 2] || "").trim())
        )
      : -1;
    const totalsStart = detectedSubtotal >= 0 ? detectedSubtotal : Math.max(firstItemIdx + 1, totalRows - 3);
    // Encontrar última fila real de ítem excluyendo fila en blanco antes de totales
    let itemsEndIdx = Math.max(firstItemIdx, totalsStart);
    if (matrix) {
      while (itemsEndIdx > firstItemIdx && matrix[itemsEndIdx - 1]?.every((c: any) => String(c ?? "").trim() === "")) {
        itemsEndIdx--;
      }
    } else {
      itemsEndIdx = Math.max(firstItemIdx, totalsStart - 1);
    }

    const totalMainIdx = matrix
      ? matrix.findIndex((r, idx) => idx >= totalsStart && /^total\b/i.test(String(r?.[colCount - 2] || "").trim()))
      : totalRows - 1;
    const totalEndRow = totalMainIdx >= 0 ? totalMainIdx + 1 : totalRows;

    const issuerEndIdx = Math.max(5, itemsHeaderIdx - 1);
    const qtyColIdx = colCount >= 5 ? 2 : 1;
    const moneyStartCol = colCount - 2;
    const tplColors = sectorOpt && SECTOR_TEMPLATES[sectorOpt] ? SECTOR_TEMPLATES[sectorOpt] : SECTOR_TEMPLATES.servicios;
    const bCol = tplColors.bannerColor;
    const hCol = tplColors.headerColor;
    const aCol = tplColors.accentRowColor;

    const splitLeftEnd = Math.min(2, colCount);
    const colWidths = colCount >= 5 ? [260, 140, 105, 145, 165] : [230, 190, 170, 185];

    const requests: any[] = [
      { mergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount }, mergeType: "MERGE_ALL" } },
      { mergeCells: { range: { sheetId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: splitLeftEnd }, mergeType: "MERGE_ALL" } },
      { mergeCells: { range: { sheetId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: splitLeftEnd, endColumnIndex: colCount }, mergeType: "MERGE_ALL" } },
      // Banner fila 1
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: bCol.r, green: bCol.g, blue: bCol.b },
              horizontalAlignment: "CENTER",
              verticalAlignment: "MIDDLE",
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 14 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)"
        }
      },
      // Cabeceras Emisor/Cliente fila 4 y Tabla partidas
      ...[3, itemsHeaderIdx].map((rIdx) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: rIdx, endRowIndex: rIdx + 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: hCol.r, green: hCol.g, blue: hCol.b },
              horizontalAlignment: rIdx === itemsHeaderIdx ? "CENTER" : "LEFT",
              verticalAlignment: "MIDDLE",
              wrapStrategy: "WRAP",
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 10 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)"
        }
      })),
      // Wrap y alineación general filas 2..totalRows
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { verticalAlignment: "MIDDLE", wrapStrategy: "WRAP" } },
          fields: "userEnteredFormat(verticalAlignment,wrapStrategy)"
        }
      },
      // Etiquetas en negrita (datos emisor/cliente)
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 4, endRowIndex: issuerEndIdx, startColumnIndex: 0, endColumnIndex: 1 },
          cell: { userEnteredFormat: { textFormat: { bold: true } } },
          fields: "userEnteredFormat.textFormat.bold"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 4, endRowIndex: issuerEndIdx, startColumnIndex: 2, endColumnIndex: 3 },
          cell: { userEnteredFormat: { textFormat: { bold: true } } },
          fields: "userEnteredFormat.textFormat.bold"
        }
      },
      // Cantidad centrada (sin formato "0.##" para evitar "1." con punto suelto)
      {
        repeatCell: {
          range: { sheetId, startRowIndex: firstItemIdx, endRowIndex: itemsEndIdx, startColumnIndex: qtyColIdx, endColumnIndex: qtyColIdx + 1 },
          cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } },
          fields: "userEnteredFormat.horizontalAlignment"
        }
      },
      // Formato moneda € en partidas y totales
      {
        repeatCell: {
          range: { sheetId, startRowIndex: firstItemIdx, endRowIndex: totalEndRow, startColumnIndex: moneyStartCol, endColumnIndex: colCount },
          cell: { userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "#,##0.00\" €\"" }, horizontalAlignment: "RIGHT" } },
          fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
        }
      },
      // Resaltar Subtotal/Impuestos y TOTAL
      {
        repeatCell: {
          range: { sheetId, startRowIndex: totalsStart, endRowIndex: Math.max(totalsStart + 1, totalEndRow - 1), startColumnIndex: moneyStartCol, endColumnIndex: colCount },
          cell: { userEnteredFormat: { backgroundColor: { red: 247 / 255, green: 250 / 255, blue: 252 / 255 }, textFormat: { bold: true } } },
          fields: "userEnteredFormat(backgroundColor,textFormat.bold)"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: Math.max(totalsStart, totalEndRow - 1), endRowIndex: totalEndRow, startColumnIndex: moneyStartCol, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: aCol.r, green: aCol.g, blue: aCol.b },
              textFormat: { bold: true, fontSize: 11, foregroundColor: { red: bCol.r, green: bCol.g, blue: bCol.b } }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat)"
        }
      },
      // Bordes limpios en datos emisor/cliente y partidas
      {
        updateBorders: {
          range: { sheetId, startRowIndex: 3, endRowIndex: issuerEndIdx, startColumnIndex: 0, endColumnIndex: colCount },
          top: SILVANIA_BORDER, bottom: SILVANIA_BORDER, left: SILVANIA_BORDER, right: SILVANIA_BORDER,
          innerHorizontal: SILVANIA_BORDER, innerVertical: SILVANIA_BORDER
        }
      },
      {
        updateBorders: {
          range: { sheetId, startRowIndex: itemsHeaderIdx, endRowIndex: itemsEndIdx, startColumnIndex: 0, endColumnIndex: colCount },
          top: SILVANIA_BORDER, bottom: SILVANIA_BORDER, left: SILVANIA_BORDER, right: SILVANIA_BORDER,
          innerHorizontal: SILVANIA_BORDER, innerVertical: SILVANIA_BORDER
        }
      },
      // Alturas de fila y anchos generosos
      { updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 42 }, fields: "pixelSize" } },
      { updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: itemsHeaderIdx, endIndex: itemsHeaderIdx + 1 }, properties: { pixelSize: 32 }, fields: "pixelSize" } },
      ...colWidths.map((px, ci) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: ci, endIndex: ci + 1 },
          properties: { pixelSize: px },
          fields: "pixelSize"
        }
      }))
    ];

    if (totalEndRow < totalRows) {
      requests.push({
        mergeCells: {
          range: { sheetId, startRowIndex: totalEndRow, endRowIndex: totalRows, startColumnIndex: 0, endColumnIndex: colCount },
          mergeType: "MERGE_ALL"
        }
      });
    }

    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
    console.log(`✅ [Sheets] Estilo visual pro aplicado a Factura (${spreadsheetId}, ${colCount} cols)`);
  } catch (err: any) {
    console.warn("⚠️ [Sheets] No se pudo aplicar estilo visual a Factura:", err.message);
  }
}

export async function formatBudgetSheet(
  spreadsheetId: string,
  matrix: (string | number)[][],
  hasIva: boolean,
  userId: number,
  tplOpt?: BudgetSectorTemplateConfig
): Promise<void> {
  try {
    const ctx = await getSheetGridAndClient(spreadsheetId, userId);
    if (!ctx) return;
    const { sheets, sheetId } = ctx;
    const totalRows = matrix.length;
    const detectedHeaderIdx = matrix.findIndex((r) => {
      const c0 = String(r?.[0] || "").trim().toUpperCase();
      const last = String(r?.[Math.max(0, (r?.length || 1) - 1)] || "").trim().toUpperCase();
      return c0 === "UNIDAD" || last === "TOTAL (€)" || last === "IMPORTE (€)";
    });
    const headerRowIdx = detectedHeaderIdx >= 0 ? detectedHeaderIdx : 8;
    const colCount = Math.max(4, matrix[headerRowIdx]?.length || 4);
    const firstItemIdx = headerRowIdx + 1;

    const detectedTotalsStart = matrix.findIndex(
      (r, idx) =>
        idx > headerRowIdx &&
        /^(subtotal|iva|retenci[oó]n|total)/i.test(String(r?.[colCount - 2] || "").trim())
    );
    const totalsStart =
      detectedTotalsStart >= 0
        ? detectedTotalsStart
        : hasIva
          ? Math.max(firstItemIdx, totalRows - 3)
          : Math.max(firstItemIdx, totalRows - 1);

    let itemsEndIdx = Math.max(firstItemIdx, totalsStart);
    while (itemsEndIdx > firstItemIdx && matrix[itemsEndIdx - 1]?.every((c: any) => String(c ?? "").trim() === "")) {
      itemsEndIdx--;
    }

    const totalMainIdx = matrix.findIndex(
      (r, idx) => idx >= totalsStart && /^total\b/i.test(String(r?.[colCount - 2] || "").trim())
    );
    const totalsEndRow = totalMainIdx >= 0 ? totalMainIdx + 1 : totalRows;

    const metaEndIdx = Math.max(5, headerRowIdx - 1);
    const qtyCol = tplOpt ? tplOpt.qtyColIndex : colCount >= 5 ? 2 : 0;
    const moneyStartCol = colCount - 2;
    const bCol = tplOpt ? tplOpt.bannerColor : SECTOR_TEMPLATES.taller.bannerColor;
    const hCol = tplOpt ? tplOpt.headerColor : SECTOR_TEMPLATES.taller.headerColor;
    const aCol = tplOpt ? tplOpt.accentRowColor : SECTOR_TEMPLATES.taller.accentRowColor;
    const colWidths =
      tplOpt && tplOpt.colWidths.length === colCount
        ? tplOpt.colWidths
        : colCount >= 5
          ? [275, 140, 110, 145, 155]
          : [130, 310, 165, 170];

    const requests: any[] = [
      { mergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount }, mergeType: "MERGE_ALL" } },
      { mergeCells: { range: { sheetId, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: colCount }, mergeType: "MERGE_ALL" } },
      // Banner empresa fila 1
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: bCol.r, green: bCol.g, blue: bCol.b },
              horizontalAlignment: "CENTER",
              verticalAlignment: "MIDDLE",
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 14 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)"
        }
      },
      // Título documento fila 3
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: 237 / 255, green: 242 / 255, blue: 247 / 255 },
              horizontalAlignment: "LEFT",
              verticalAlignment: "MIDDLE",
              textFormat: { foregroundColor: { red: bCol.r, green: bCol.g, blue: bCol.b }, bold: true, fontSize: 11 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)"
        }
      },
      // Cabecera partidas
      {
        repeatCell: {
          range: { sheetId, startRowIndex: headerRowIdx, endRowIndex: headerRowIdx + 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: hCol.r, green: hCol.g, blue: hCol.b },
              horizontalAlignment: "CENTER",
              verticalAlignment: "MIDDLE",
              wrapStrategy: "WRAP",
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 10 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)"
        }
      },
      // Wrap general y etiquetas en negrita
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: totalRows, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { verticalAlignment: "MIDDLE", wrapStrategy: "WRAP" } },
          fields: "userEnteredFormat(verticalAlignment,wrapStrategy)"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: metaEndIdx, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { horizontalAlignment: "LEFT", numberFormat: { type: "TEXT" } } },
          fields: "userEnteredFormat(horizontalAlignment,numberFormat)"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2 },
          cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "dd/mm/yyyy" }, horizontalAlignment: "LEFT" } },
          fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 4, endRowIndex: metaEndIdx, startColumnIndex: 0, endColumnIndex: 1 },
          cell: { userEnteredFormat: { textFormat: { bold: true } } },
          fields: "userEnteredFormat.textFormat.bold"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 4, endRowIndex: metaEndIdx, startColumnIndex: 2, endColumnIndex: 3 },
          cell: { userEnteredFormat: { textFormat: { bold: true } } },
          fields: "userEnteredFormat.textFormat.bold"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 },
          cell: { userEnteredFormat: { textFormat: { bold: true } } },
          fields: "userEnteredFormat.textFormat.bold"
        }
      },
      // Cantidad centrada (sin formato "0.##" para evitar "1." con punto suelto)
      {
        repeatCell: {
          range: { sheetId, startRowIndex: firstItemIdx, endRowIndex: itemsEndIdx, startColumnIndex: qtyCol, endColumnIndex: qtyCol + 1 },
          cell: { userEnteredFormat: { horizontalAlignment: "CENTER" } },
          fields: "userEnteredFormat.horizontalAlignment"
        }
      },
      // Formato moneda € en precio unitario y total
      {
        repeatCell: {
          range: { sheetId, startRowIndex: firstItemIdx, endRowIndex: totalsEndRow, startColumnIndex: moneyStartCol, endColumnIndex: colCount },
          cell: { userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "#,##0.00\" €\"" }, horizontalAlignment: "RIGHT" } },
          fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: totalsStart, endRowIndex: totalsEndRow, startColumnIndex: moneyStartCol, endColumnIndex: moneyStartCol + 1 },
          cell: { userEnteredFormat: { horizontalAlignment: "RIGHT" } },
          fields: "userEnteredFormat.horizontalAlignment"
        }
      },
      // Bloque de totales: filas intermedias suaves (#F8FAFC) y fila TOTAL final destacada
      ...(totalsEndRow - totalsStart > 1
        ? [
            {
              repeatCell: {
                range: { sheetId, startRowIndex: totalsStart, endRowIndex: totalsEndRow - 1, startColumnIndex: moneyStartCol, endColumnIndex: colCount },
                cell: { userEnteredFormat: { backgroundColor: { red: 248 / 255, green: 250 / 255, blue: 252 / 255 }, textFormat: { bold: true } } },
                fields: "userEnteredFormat(backgroundColor,textFormat.bold)"
              }
            }
          ]
        : []),
      {
        repeatCell: {
          range: { sheetId, startRowIndex: Math.max(totalsStart, totalsEndRow - 1), endRowIndex: totalsEndRow, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: aCol.r, green: aCol.g, blue: aCol.b },
              textFormat: { bold: true, fontSize: 11, foregroundColor: { red: bCol.r, green: bCol.g, blue: bCol.b } }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat)"
        }
      },
      // Bordes tabla partidas
      {
        updateBorders: {
          range: { sheetId, startRowIndex: headerRowIdx, endRowIndex: itemsEndIdx, startColumnIndex: 0, endColumnIndex: colCount },
          top: SILVANIA_BORDER, bottom: SILVANIA_BORDER, left: SILVANIA_BORDER, right: SILVANIA_BORDER,
          innerHorizontal: SILVANIA_BORDER, innerVertical: SILVANIA_BORDER
        }
      },
      { updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 42 }, fields: "pixelSize" } },
      { updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: headerRowIdx, endIndex: headerRowIdx + 1 }, properties: { pixelSize: 32 }, fields: "pixelSize" } },
      ...colWidths.map((px, ci) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: ci, endIndex: ci + 1 },
          properties: { pixelSize: px },
          fields: "pixelSize"
        }
      }))
    ];

    // Si hay filas de notas al pie por debajo de TOTAL, unirlas en horizontal limpio
    if (totalsEndRow < totalRows) {
      for (let nr = totalsEndRow; nr < totalRows; nr++) {
        requests.push({
          mergeCells: {
            range: { sheetId, startRowIndex: nr, endRowIndex: nr + 1, startColumnIndex: 0, endColumnIndex: colCount },
            mergeType: "MERGE_ALL"
          }
        });
      }
      requests.push({
        repeatCell: {
          range: { sheetId, startRowIndex: totalsEndRow, endRowIndex: totalRows, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { textFormat: { italic: true, fontSize: 9, foregroundColor: { red: 0.35, green: 0.4, blue: 0.48 } } } },
          fields: "userEnteredFormat.textFormat"
        }
      });
    }

    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
    console.log(`✅ [Sheets] Estilo visual pro aplicado a Presupuesto (${spreadsheetId}, ${colCount} cols, plantilla=${tplOpt?.sector || "taller"})`);
  } catch (err: any) {
    console.warn("⚠️ [Sheets] No se pudo aplicar estilo visual a Presupuesto:", err.message);
  }
}

export async function formatStyledTableSheet(spreadsheetId: string, matrix: any[][], userId: number): Promise<void> {
  try {
    if (!matrix || matrix.length === 0) return;
    const colCount = Math.max(...matrix.map(r => (Array.isArray(r) ? r.length : 1)), 1);
    const rowCount = matrix.length;
    const ctx = await getSheetGridAndClient(spreadsheetId, userId);
    if (!ctx) return;
    const { sheets, sheetId } = ctx;

    const requests: any[] = [
      // Cabecera fila 1: fondo #1a365d, texto blanco, negrita, centrado
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: 26 / 255, green: 54 / 255, blue: 93 / 255 },
              horizontalAlignment: "CENTER",
              verticalAlignment: "MIDDLE",
              wrapStrategy: "WRAP",
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 10 }
            }
          },
          fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment,wrapStrategy)"
        }
      },
      // Freeze fila 1
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: "gridProperties.frozenRowCount"
        }
      },
      { updateDimensionProperties: { range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 36 }, fields: "pixelSize" } }
    ];

    if (rowCount > 1) {
      requests.push({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowCount, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { verticalAlignment: "MIDDLE", wrapStrategy: "WRAP" } },
          fields: "userEnteredFormat(verticalAlignment,wrapStrategy)"
        }
      });

      for (let r = 1; r < rowCount; r++) {
        if (r % 2 === 1) {
          requests.push({
            repeatCell: {
              range: { sheetId, startRowIndex: r, endRowIndex: r + 1, startColumnIndex: 0, endColumnIndex: colCount },
              cell: { userEnteredFormat: { backgroundColor: { red: 247 / 255, green: 250 / 255, blue: 252 / 255 } } },
              fields: "userEnteredFormat.backgroundColor"
            }
          });
        }
      }
    }

    requests.push({
      updateBorders: {
        range: { sheetId, startRowIndex: 0, endRowIndex: Math.max(rowCount, 2), startColumnIndex: 0, endColumnIndex: colCount },
        top: SILVANIA_BORDER, bottom: SILVANIA_BORDER, left: SILVANIA_BORDER, right: SILVANIA_BORDER,
        innerHorizontal: SILVANIA_BORDER, innerVertical: SILVANIA_BORDER
      }
    });

    const headers = Array.isArray(matrix[0]) ? matrix[0].map(h => String(h || "").toLowerCase()) : [];
    for (let c = 0; c < colCount; c++) {
      const h = headers[c] || "";
      let px = 160;
      if (/web|url|direcci|notas|descrip|fuente|concepto/.test(h)) px = 240;
      else if (/nombre|empresa|email|correo|instagram|facebook|linkedin|whatsapp/.test(h)) px = 210;
      else if (/tel[eé]fono|phone|ciudad|estado|fecha|iva|total|importe/.test(h)) px = 145;

      if (/tel[eé]fono|phone|m[oó]vil|fax/.test(h) && rowCount > 1) {
        requests.push({
          repeatCell: {
            range: { sheetId, startRowIndex: 1, endRowIndex: rowCount, startColumnIndex: c, endColumnIndex: c + 1 },
            cell: { userEnteredFormat: { numberFormat: { type: "TEXT" }, horizontalAlignment: "LEFT" } },
            fields: "userEnteredFormat(numberFormat,horizontalAlignment)"
          }
        });
      }

      requests.push({
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: c, endIndex: c + 1 },
          properties: { pixelSize: px },
          fields: "pixelSize"
        }
      });
    }

    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
    console.log(`✅ [Sheets] Estilo visual tabla Silvania aplicado (${rowCount}x${colCount}) a ${spreadsheetId}`);
  } catch (err: any) {
    console.warn("⚠️ [Sheets] No se pudo aplicar estilo visual a tabla:", err.message);
  }
}

function formatSheetsList(raw: any): string {
  const sheets: any[] = raw?.files || raw?.sheets || raw?.spreadsheets || (Array.isArray(raw) ? raw : []);
  if (!sheets || sheets.length === 0) {
    return "📊 No se encontraron hojas de cálculo en `silvania/` (bajo permisos `drive.file`, Silvania solo lista hojas creadas por la aplicación, no todo tu Google Drive).";
  }

  let out = `📊 Hojas de cálculo de la app en silvania/ (${sheets.length} — alcance drive.file):\n\n`;
  for (const s of sheets) {
    if (!s || (!s.id && !s.spreadsheetId)) continue;
    const sId = s.id || s.spreadsheetId;
    const sName = s.name || s.title || "Hoja de cálculo";
    const link = `https://docs.google.com/spreadsheets/d/${sId}/edit`;

    out += `[${sName}](${link})\n`;
    out += `SPREADSHEET_ID=${sId}\n`;
    out += `LINK=${link}\n\n`;
  }
  return out.trim();
}

export const sheetsList = async (userId?: number) => {
  const uId = userId || userContextStore.getStore()?.userId || 0;
  try {
    let files: any[] = [];
    try {
      const silvaniaFolderId = await folderCacheService.getOrCreateFolderPath(uId, "silvania");
      if (silvaniaFolderId && silvaniaFolderId !== "root" && !isZombieFolder(silvaniaFolderId)) {
        const folderRes = await runGog(
          `drive search "'${silvaniaFolderId}' in parents and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false" --raw-query --json`,
          uId
        );
        const parsedFolder = JSON.parse(folderRes);
        files = parsedFolder?.files || parsedFolder?.sheets || (Array.isArray(parsedFolder) ? parsedFolder : []);
      }
    } catch {}

    if (files.length === 0) {
      const result = await runGog(
        "drive search \"mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false\" --raw-query --json",
        uId
      );
      try {
        const parsed = JSON.parse(result);
        files = parsed?.files || parsed?.sheets || parsed?.spreadsheets || (Array.isArray(parsed) ? parsed : []);
      } catch {}
    }

    // Incluir la última hoja activa de la sesión si aún no aparece indexada en Drive search
    const lastActive = await dbService.getDriveFolder(uId, "sheet:LAST_ACTIVE");
    if (lastActive) {
      const [lastId, lastTitle] = lastActive.split("|");
      if (lastId && isValidSpreadsheetId(lastId) && !files.some((f: any) => (f.id || f.spreadsheetId) === lastId)) {
        files.unshift({ id: lastId, name: lastTitle || "Última hoja creada" });
      }
    }

    return formatSheetsList({ files });
  } catch (err: any) {
    if (err.message?.includes("Tu sesión de Google expiró")) throw err;
    const lastActive = await dbService.getDriveFolder(uId, "sheet:LAST_ACTIVE");
    if (lastActive) {
      const [lastId, lastTitle] = lastActive.split("|");
      if (lastId && isValidSpreadsheetId(lastId)) {
        const link = `https://docs.google.com/spreadsheets/d/${lastId}/edit`;
        return `📊 Hojas de cálculo de la app (alcance drive.file):\n\n[${lastTitle || "Hoja de cálculo"}](${link})\nSPREADSHEET_ID=${lastId}\nLINK=${link}`;
      }
    }
    return "📊 En el modo de permisos de producción (`drive.file`), solo se pueden consultar hojas creadas por Silvania CoreAgent en la carpeta `silvania/` (no el listado global de tu Google Drive).";
  }
};

export const sheetsCreate = async (title: string, userId?: number) => {
  try {
    const uId = userId || userContextStore.getStore()?.userId || 0;
    const isBudgetOrInvoice = /\b(presupuesto|proforma|cotizaci[oó]n|budget|factura|invoice)\b/i.test(title);
    const isCrmSheet = /\b(?:silvania\s+leads\s+crm|leads\s*(?:crm|y\s+citas)|crm)\b/i.test(title);
    const isTallerOrPartes = !isBudgetOrInvoice && !isCrmSheet && /\b(taller|partes)\b/i.test(title);
    const isCanonicalPartes = !isBudgetOrInvoice && !isCrmSheet && /taller[-_ ]?partes/i.test(title);

    // Si el usuario pide crear Taller_Partes, verificar si ya existe el libro canónico y está vivo
    if (isCanonicalPartes) {
      const existingId = await findExistingTallerPartes(uId);
      if (existingId) {
        const isDead = await isSpreadsheetTrashedOrMissing(existingId, uId);
        if (isDead) {
          console.warn(`🗑️ [Sheets] Taller_Partes canónico existente (${existingId}) detectado en papelera/404. Purgando de DB y creando uno nuevo...`);
          await dbService.deleteDriveFolder(uId, "sheet:Taller_Partes");
          await dbService.deleteDriveFolderById(uId, existingId);
        } else {
          const link = `https://docs.google.com/spreadsheets/d/${existingId}/edit`;
          return `ℹ️ **EL LIBRO CANÓNICO 'Taller_Partes' YA EXISTE**\n${SEP}\n\n` +
                 `📊 **Documento:** [Taller_Partes](${link}) · [Abrir en Google Sheets](${link})\n` +
                 `🆔 **ID:** \`${existingId}\`\n` +
                 `🆔 **spreadsheetId:** \`${existingId}\`\n` +
                 `🔗 **Enlace directo:** ${link}\n` +
                 `📂 **Ubicación:** Guardado en la carpeta canónica \`silvania/\`\n\n` +
                 `*Ya existe el libro único oficial de partes de taller. NO se ha creado un libro duplicado. Para registrar un nuevo parte de taller, usa sheets_append (o sheets_write) añadiendo la fila en este libro existente.*`;
        }
      }
    }

    const cleanReqTitle = isCanonicalPartes ? "Taller_Partes" : title;
    const result = await runGog(`sheets create "${cleanReqTitle}" --json`, uId);
    const parsed = JSON.parse(result);
    const sheet = parsed.spreadsheet || parsed;
    const id = sheet.spreadsheetId || sheet.id;
    if (!id) {
      throw new Error(`No se pudo obtener el ID de la hoja de cálculo. Respuesta: ${result}`);
    }
    const link = sheet.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${id}/edit`;
    const cleanTitle = sheet.title || sheet.properties?.title || cleanReqTitle;

    let moveInfo = "";
    try {
      let silvaniaFolderId = await folderCacheService.getOrCreateFolderPath(uId, "silvania");
      if (isZombieFolder(silvaniaFolderId)) {
        silvaniaFolderId = await folderCacheService.rebootstrapSilvania(uId, silvaniaFolderId);
      }
      if (silvaniaFolderId && silvaniaFolderId !== "root") {
        try {
          await runGog(`drive move ${id} --parent=${silvaniaFolderId}`, uId);
          console.log(`📂 [Sheets] Hoja '${cleanTitle}' (${id}) movida a carpeta canónica silvania/ (${silvaniaFolderId})`);
          moveInfo = `\n📂 **Ubicación:** Guardada en la carpeta canónica \`silvania/\``;
        } catch (firstMoveErr: any) {
          if (isNotFoundError(firstMoveErr)) {
            silvaniaFolderId = await folderCacheService.rebootstrapSilvania(uId, silvaniaFolderId);
            if (silvaniaFolderId && silvaniaFolderId !== "root") {
              try {
                await runGog(`drive move ${id} --parent=${silvaniaFolderId}`, uId);
                console.log(`📂 [Sheets] Reintento de movimiento exitoso a nueva carpeta silvania/ (${silvaniaFolderId})`);
                moveInfo = `\n📂 **Ubicación:** Guardada en la carpeta canónica \`silvania/\``;
              } catch (secondMoveErr: any) {
                console.warn(`⚠️ [Sheets] Reintento de movimiento a silvania/ falló:`, secondMoveErr?.message || secondMoveErr);
                moveInfo = `\n⚠️ *Aviso: La hoja fue creada en la raíz de Google Drive pero no se pudo mover a la carpeta silvania/ (${secondMoveErr?.message || "error al mover"}).*`;
              }
            } else {
              moveInfo = `\n⚠️ *Aviso: La hoja fue creada en la raíz de Google Drive pero no se pudo resolver la carpeta silvania/.*`;
            }
          } else {
            console.warn(`⚠️ [Sheets] Falló el movimiento de la hoja '${id}' a silvania/:`, firstMoveErr?.message || firstMoveErr);
            moveInfo = `\n⚠️ *Aviso: La hoja fue creada en la raíz de Google Drive pero no se pudo mover a la carpeta silvania/ (${firstMoveErr?.message || "error al mover"}).*`;
          }
        }
      }
    } catch (moveErr: any) {
      console.warn(`⚠️ [Sheets] Falló la resolución de silvania/ para mover la hoja:`, moveErr?.message || moveErr);
      moveInfo = `\n⚠️ *Aviso: La hoja fue creada en la raíz de Google Drive pero no se pudo mover a la carpeta silvania/.*`;
    }

    let extraFormatNote = "";
    // B) Tras sheetsCreate de cualquier título que coincida /taller|partes/i (Taller_Partes, Silvania Taller, Partes_Taller_*):
    // - Llamar formatTallerPartesSheet(spreadsheetId) siempre.
    // - Guardar en drive_folders la clave del título y sheet:Taller_Partes solo si el libro está vivo.
    if (isTallerOrPartes) {
      try {
        await formatTallerPartesSheet(id, uId);
        extraFormatNote = `\n\n*Se ha configurado el formato profesional de taller: título corporativo Silvania, 15 cabeceras estructuradas, fila 2 congelada, formatos de moneda con 2 decimales y anchos optimizados.*`;
      } catch (fErr: any) {
        console.warn("⚠️ [Sheets] Error al formatear hoja de taller:", fErr.message);
      }

      const isDead = await isSpreadsheetTrashedOrMissing(id, uId);
      if (!isDead) {
        await dbService.saveDriveFolder(uId, "sheet:Taller_Partes", id);
        await dbService.saveDriveFolder(uId, `sheet:${cleanTitle}`, id);
        if (title !== cleanTitle) {
          await dbService.saveDriveFolder(uId, `sheet:${title}`, id);
        }
        console.log(`💾 [Sheets] Claves guardadas en drive_folders para hoja de taller viva: sheet:Taller_Partes y sheet:${cleanTitle}`);
      }
    }
    
    if (!isCrmSheet && !isCanonicalPartes && !/leads\s+y\s+citas/i.test(cleanTitle)) {
      await dbService.saveDriveFolder(uId, "sheet:LAST_ACTIVE", `${id}|${cleanTitle}`);
    }

    return `SPREADSHEET_ID=${id}\n` +
           `LINK=${link}\n` +
           `MARKDOWN=[${cleanTitle}](${link})\n` +
           `STATUS=HOJA_CREADA${moveInfo}${extraFormatNote}`;
  } catch (error: any) {
    return `❌ **Error al crear la hoja de cálculo:** ${error.message}`;
  }
};

export function indexToColumnLetter(colIdxZeroBased: number): string {
  let n = Math.max(0, Math.floor(colIdxZeroBased)) + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Añade de forma atómica una columna al final de la fila 1 de una hoja sin sobrescribir cabeceras existentes
 * y reaplica el estilo corporativo Silvania a toda la cabecera (A1:{lastCol}1) + ancho/wrap de la nueva columna.
 */
function normalizeColumnHeaderText(text: string): string {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function columnLetterToIndex(letter: string): number {
  const clean = String(letter || "").trim().toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(clean)) return -1;
  let idx = 0;
  for (let i = 0; i < clean.length; i++) {
    idx = idx * 26 + (clean.charCodeAt(i) - 64);
  }
  return idx - 1;
}

async function loadFirstSheetHeaderContext(spreadsheetId: string, uId: number) {
  const ctx = await getSheetGridAndClient(spreadsheetId, uId);
  if (!ctx) return null;
  const { sheets, sheetId } = ctx;
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets(properties(sheetId,title,gridProperties(columnCount,rowCount)))",
  });
  const firstSheet = meta.data.sheets?.[0];
  const resolvedSheetId = firstSheet?.properties?.sheetId ?? sheetId;
  const tabTitle = firstSheet?.properties?.title || "Hoja 1";
  const escapedTab = `'${tabTitle.replace(/'/g, "''")}'`;
  const columnCount = Number(firstSheet?.properties?.gridProperties?.columnCount || 26);

  const valsRes = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${escapedTab}!A1:Z`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const allRows: any[][] = Array.isArray(valsRes.data.values) ? valsRes.data.values : [];
  const headerRow: any[] = Array.isArray(allRows[0]) ? allRows[0] : [];

  let lastNonEmptyCol = -1;
  for (let c = 0; c < headerRow.length; c++) {
    if (String(headerRow[c] ?? "").trim() !== "") {
      lastNonEmptyCol = c;
    }
  }
  let maxDataCol = lastNonEmptyCol;
  for (const row of allRows) {
    if (!Array.isArray(row)) continue;
    for (let c = row.length - 1; c > maxDataCol; c--) {
      if (String(row[c] ?? "").trim() !== "") {
        maxDataCol = c;
        break;
      }
    }
  }

  return {
    sheets,
    sheetId: resolvedSheetId,
    tabTitle,
    escapedTab,
    columnCount,
    allRows,
    headerRow,
    lastNonEmptyCol,
    maxDataCol,
  };
}

export async function sheetsAddColumn(
  spreadsheetId: string,
  columnName: string,
  userId?: number
): Promise<string> {
  if (!isValidSpreadsheetId(spreadsheetId)) {
    return `❌ Error: spreadsheet_id inválido o alucinado.`;
  }
  const cleanColName = String(columnName || "").trim();
  if (!cleanColName) {
    return `❌ Error: debes indicar un nombre de columna válido.`;
  }
  const uId = userId || userContextStore.getStore()?.userId || 0;

  try {
    const sheetCtx = await loadFirstSheetHeaderContext(spreadsheetId, uId);
    if (!sheetCtx) {
      return `❌ Error: No hay acceso OAuth a Google Sheets para añadir columna.`;
    }
    const { sheets, sheetId, tabTitle, escapedTab, allRows, headerRow, lastNonEmptyCol } = sheetCtx;

    // Idempotencia: comprobar si ya existe esa cabecera (case/accent-insensitive)
    const normalizedNewCol = normalizeColumnHeaderText(cleanColName);
    const existingIdx = headerRow.findIndex(
      (cell) => normalizeColumnHeaderText(String(cell ?? "")) === normalizedNewCol
    );

    const targetColIdx = existingIdx >= 0 ? existingIdx : Math.max(0, lastNonEmptyCol + 1);
    const totalOccupiedCols = Math.max(targetColIdx + 1, lastNonEmptyCol + 1);
    const totalOccupiedRows = Math.max(allRows.length, 2);
    const colLetter = indexToColumnLetter(targetColIdx);

    if (existingIdx < 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${escapedTab}!${colLetter}1:${colLetter}1`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [[cleanColName]] },
      });
    }

    // Reaplicar cabecera corporativa homogénea sobre A1:{totalOccupiedCols}1 + bordes y formato columna destino
    const isLongCol = /observaciones|notas|descrip|comentarios|detalle|necesidad/i.test(cleanColName);
    const colWidth = isLongCol ? 340 : /link|url|meet|web|correo|email/i.test(cleanColName) ? 230 : 170;
    const requests: any[] = [
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: "gridProperties.frozenRowCount",
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: totalOccupiedCols },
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
      {
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: 1,
            endRowIndex: totalOccupiedRows,
            startColumnIndex: targetColIdx,
            endColumnIndex: targetColIdx + 1,
          },
          cell: {
            userEnteredFormat: {
              horizontalAlignment: "LEFT",
              verticalAlignment: "MIDDLE",
              wrapStrategy: isLongCol ? "WRAP" : "CLIP",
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
      {
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: targetColIdx, endIndex: targetColIdx + 1 },
          properties: { pixelSize: colWidth },
          fields: "pixelSize",
        },
      },
      {
        updateBorders: {
          range: {
            sheetId,
            startRowIndex: 0,
            endRowIndex: totalOccupiedRows,
            startColumnIndex: 0,
            endColumnIndex: totalOccupiedCols,
          },
          top: SILVANIA_BORDER,
          bottom: SILVANIA_BORDER,
          left: SILVANIA_BORDER,
          right: SILVANIA_BORDER,
          innerHorizontal: SILVANIA_BORDER,
          innerVertical: SILVANIA_BORDER,
        },
      },
    ];

    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

    const link = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
    return (
      `✅ Columna "${cleanColName}" ${existingIdx >= 0 ? "verificada y formateada" : "añadida"} en ${colLetter}1 (${tabTitle}) con cabecera corporativa homogénea.\n` +
      `🔗 [Abrir en Google Sheets](${link})`
    );
  } catch (err: any) {
    return `❌ **Error al añadir columna en la hoja:** ${err?.message || String(err)}`;
  }
}

export function resolveColumnTargetIndex(
  headerRow: any[],
  maxDataCol: number,
  cleanTarget: string
): {
  targetColIdx: number;
  ambiguousMatches?: string[];
  nonEmptyHeaders: Array<{ idx: number; label: string }>;
} {
  const nonEmptyHeaders = headerRow
    .map((cell, idx) => ({ idx, label: String(cell ?? "").trim() }))
    .filter((h) => h.label !== "");
  const normTarget = normalizeColumnHeaderText(cleanTarget);

  // 1. Coincidencia exacta normalizada por nombre de cabecera
  let targetColIdx = headerRow.findIndex(
    (cell) => normalizeColumnHeaderText(String(cell ?? "")) === normTarget
  );

  // 2. Coincidencia explícita por letra de columna ("K", "columna K", "col K") si no hubo nombre exacto
  if (targetColIdx < 0) {
    const colMatch = cleanTarget.match(/^(?:(?:la\s+)?(?:columna|casilla|col\.?)\s+)?([A-Z]{1,2})$/i);
    if (colMatch) {
      const letterIdx = columnLetterToIndex(colMatch[1]);
      if (letterIdx >= 0 && letterIdx <= Math.max(maxDataCol, headerRow.length - 1)) {
        targetColIdx = letterIdx;
      }
    }
  }

  // 3. Coincidencia única por tokens/subcadena relevante sobre cabeceras reales
  if (targetColIdx < 0 && nonEmptyHeaders.length > 0) {
    const stopWords = new Set(["la", "el", "los", "las", "de", "del", "para", "con", "por", "en", "y", "columna", "casilla", "campo"]);
    const targetTokens = normTarget
      .split(" ")
      .filter((t) => t.length >= 2 && !stopWords.has(t));
    const candidates = nonEmptyHeaders.filter((h) => {
      const nh = normalizeColumnHeaderText(h.label);
      if (nh.includes(normTarget) || normTarget.includes(nh)) return true;
      return (
        targetTokens.length > 0 &&
        targetTokens.every((tok) => {
          if (nh.includes(tok)) return true;
          const singular = tok.length >= 4 ? tok.replace(/s$/i, "") : tok;
          return singular !== tok && nh.includes(singular);
        })
      );
    });
    if (candidates.length === 1) {
      targetColIdx = candidates[0].idx;
    } else if (candidates.length > 1) {
      return {
        targetColIdx: -1,
        ambiguousMatches: candidates.map((c) => `"${c.label}" (${indexToColumnLetter(c.idx)})`),
        nonEmptyHeaders,
      };
    }
  }

  return { targetColIdx, nonEmptyHeaders };
}

export async function sheetsDeleteColumn(
  spreadsheetId: string,
  columnTarget: string,
  userId?: number
): Promise<string> {
  if (!isValidSpreadsheetId(spreadsheetId)) {
    return `❌ Error: spreadsheet_id inválido o alucinado.`;
  }
  const cleanTarget = String(columnTarget || "").trim();
  if (!cleanTarget) {
    return `❌ Error: debes indicar el nombre o letra de la columna que quieres eliminar.`;
  }
  const uId = userId || userContextStore.getStore()?.userId || 0;

  try {
    const sheetCtx = await loadFirstSheetHeaderContext(spreadsheetId, uId);
    if (!sheetCtx) {
      return `❌ Error: No hay acceso OAuth a Google Sheets para eliminar la columna.`;
    }
    const { sheets, sheetId, tabTitle, escapedTab, columnCount, headerRow, maxDataCol } = sheetCtx;

    const { targetColIdx, ambiguousMatches, nonEmptyHeaders } = resolveColumnTargetIndex(
      headerRow,
      maxDataCol,
      cleanTarget
    );

    if (ambiguousMatches && ambiguousMatches.length > 1) {
      return `❌ Ambigüedad: hay varias columnas que coinciden con "${cleanTarget}": ${ambiguousMatches.join(", ")}. Indica el nombre exacto o su letra.`;
    }

    if (targetColIdx < 0) {
      const currentList = nonEmptyHeaders.map((h) => `${indexToColumnLetter(h.idx)}: ${h.label}`).join(" | ");
      return `❌ Error: No se encontró ninguna columna coincidente con "${cleanTarget}" en ${tabTitle}. Cabeceras actuales: ${currentList || "(ninguna)"}.`;
    }

    const cachedTallerId = await dbService.getDriveFolder(uId, "sheet:Taller_Partes");
    if (cachedTallerId && cachedTallerId === spreadsheetId && targetColIdx < 15) {
      return `❌ Error: No se pueden eliminar las 15 columnas oficiales protegidas del libro canónico Taller_Partes.`;
    }

    const occupiedCount = Math.max(nonEmptyHeaders.length, maxDataCol + 1);
    if (occupiedCount <= 1 || columnCount <= 1) {
      return `❌ Error: No se puede eliminar la única columna activa restante de ${tabTitle}.`;
    }

    const colLetter = indexToColumnLetter(targetColIdx);
    const removedLabel = String(headerRow[targetColIdx] ?? "").trim() || `Columna ${colLetter}`;

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: "COLUMNS",
                startIndex: targetColIdx,
                endIndex: targetColIdx + 1,
              },
            },
          },
        ],
      },
    });

    // Verificar en Google Sheets tras el borrado real
    const verifyRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${escapedTab}!A1:Z1`,
      valueRenderOption: "UNFORMATTED_VALUE",
    });
    const remainingRow: any[] = Array.isArray(verifyRes.data.values?.[0]) ? verifyRes.data.values[0] : [];
    const remainingHeaders = remainingRow
      .map((cell, idx) => ({ letter: indexToColumnLetter(idx), label: String(cell ?? "").trim() }))
      .filter((c) => c.label !== "")
      .map((c) => `${c.letter}: ${c.label}`);

    const link = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
    return (
      `✅ Columna "${removedLabel}" (${colLetter}) eliminada físicamente de ${tabTitle} (celdas y estilo).\n` +
      `📋 Cabeceras actuales verificadas: ${remainingHeaders.join(" | ") || "(vacío)"}\n` +
      `🔗 [Abrir en Google Sheets](${link})`
    );
  } catch (err: any) {
    return `❌ **Error al eliminar columna en la hoja:** ${err?.message || String(err)}`;
  }
}

export const sheetsRead = async (spreadsheetId: string, range: string, userId?: number) => {
  if (!isValidSpreadsheetId(spreadsheetId)) {
    return `❌ Error: spreadsheet_id inválido o alucinado.`;
  }
  try {
    const result = await runGog(`sheets get ${spreadsheetId} "${range}"`, userId);
    if (!result || /^\s*(?:❌|error[:\s]|\{"error")/i.test(result.trim())) {
      throw new Error(result || "Sin respuesta de Google Sheets");
    }
    return `📊 **DATOS DE LA HOJA**\n${SEP}\n\n${result}`;
  } catch (error: any) {
    if (range.includes("!")) {
      const fallbackRange = range.split("!").pop() || range;
      console.log(`⚠️ Falló sheets get con rango ${range}. Reintentando con rango simplificado ${fallbackRange}...`);
      try {
        const result = await runGog(`sheets get ${spreadsheetId} "${fallbackRange}"`, userId);
        if (!result || /^\s*(?:❌|error[:\s]|\{"error")/i.test(result.trim())) {
          throw new Error(result || "Sin respuesta de Google Sheets");
        }
        return `📊 **DATOS DE LA HOJA**\n${SEP}\n\n${result} *(fallback de rango aplicado)*`;
      } catch (fallbackErr: any) {
        console.warn("⚠️ [Sheets Read] Fallback CLI falló, intentando lectura directa API v4:", fallbackErr.message);
      }
    }

    try {
      const authClient = await getGoogleAuthForUser(userId || 0);
      if (authClient) {
        const sheets = google.sheets({ version: "v4", auth: authClient });
        const meta = await sheets.spreadsheets.get({
          spreadsheetId,
          fields: "sheets(properties(title))",
        });
        const firstTab = meta.data.sheets?.[0]?.properties?.title || "Hoja 1";
        const cleanRange = range.includes("!") ? range : `'${firstTab.replace(/'/g, "''")}'!${range}`;
        const vals = await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: cleanRange,
          valueRenderOption: "UNFORMATTED_VALUE",
        });
        const rows = Array.isArray(vals.data.values) ? vals.data.values : [];
        const formatted = rows.map((r, i) => `Fila ${i + 1}: ${r.map((c) => String(c ?? "")).join(" | ")}`).join("\n");
        return `📊 **DATOS DE LA HOJA (${firstTab})**\n${SEP}\n\n${formatted || "(Hoja vacía)"}`;
      }
    } catch (apiErr: any) {
      return `❌ **Error al leer la hoja:** ${apiErr?.message || error.message}`;
    }

    return `❌ **Error al leer la hoja:** ${error.message}`;
  }
};

export function isTallerPartesHeaderRow(row: any[], isTargetTallerPartes: boolean = false): boolean {
  if (!Array.isArray(row) || row.length === 0) return false;
  const first = String(row[0]).trim().toUpperCase();
  if (first !== "ID") return false;
  const rowStr = row.map(c => String(c).toLowerCase()).join(" ");
  if (isTargetTallerPartes) {
    return rowStr.includes("fecha") || rowStr.includes("matrícula") || rowStr.includes("matricula") || rowStr.includes("cliente");
  }
  // Sin confirmación por spreadsheetId de Taller_Partes, exigir columnas exclusivas del parte de taller (>=10 cols)
  // para no borrar cabeceras legítimas de otras hojas (ej. ['ID', 'HISTORIA', 'STATUS', 'FECHA']).
  return row.length >= 10 && /(matr[íi]cula|veh[íi]culo|aver[íi]a|diagn[óo]stico)/i.test(rowStr);
}

export function extractSpreadsheetIdFromCreateOutput(text: string): string | null {
  if (!text) return null;
  const match0 = text.match(/SPREADSHEET_ID=([A-Za-z0-9_-]{20,80})/i);
  if (match0 && isValidSpreadsheetId(match0[1])) return match0[1];
  const match1 = text.match(/(?:spreadsheetId|ID)\*?\*?:\*?\*?\s*`?([A-Za-z0-9_-]{20,80})`?/i);
  if (match1 && isValidSpreadsheetId(match1[1])) return match1[1];
  const match2 = text.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,80})/i);
  if (match2 && isValidSpreadsheetId(match2[1])) return match2[1];
  return null;
}

function formatWriteSuccessResponse(spreadsheetId: string, range: string, viaNote: string = ""): string {
  const editLink = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  const suffix = viaNote ? ` (${viaNote})` : "";
  return `✅ **DATOS ACTUALIZADOS CORRECTAMENTE**\n${SEP}\n\n` +
         `📊 **Documento:** [Abrir en Google Sheets](${editLink})\n` +
         `🆔 **ID:** \`${spreadsheetId}\`\n` +
         `🆔 **spreadsheetId:** \`${spreadsheetId}\`\n` +
         `📍 **Rango:** ${range}\n` +
         `🔗 **Enlace directo:** ${editLink}\n\n` +
         `*Los datos han sido volcados en la hoja de cálculo${suffix}.*`;
}

export const sheetsWrite = async (
  spreadsheetId: string,
  range: string,
  values: string | any[][],
  userId?: number,
  skipAutoTableStyle: boolean = false
) => {
  if (!isValidSpreadsheetId(spreadsheetId)) {
    return `❌ Error: spreadsheet_id inválido o alucinado.`;
  }
  const uId = userId || userContextStore.getStore()?.userId || 0;
  let matrix = normalizeValuesMatrix(values);
  let effectiveRange = range;

  const cachedTallerId = await dbService.getDriveFolder(uId, "sheet:Taller_Partes");
  const isTargetTallerPartes = Boolean(cachedTallerId && cachedTallerId === spreadsheetId);

  // REGLAS Taller_Partes:
  // 1) Tras formatTallerPartesSheet, NUNCA reescribir cabeceras en A1.
  // 2) Solo insertar la fila de datos en A3 (o sheets_append al final), matriz 1x15.
  // 3) Solo aplica cuando el libro es Taller_Partes o trae cabeceras de Taller_Partes.
  if (matrix.length > 0 && isTallerPartesHeaderRow(matrix[0], isTargetTallerPartes)) {
    console.warn("⚠️ [Sheets Write] Fila de cabeceras de Taller_Partes detectada en values. Descartando fila de cabeceras para proteger el banner en fila 1 y cabeceras en fila 2.");
    matrix = matrix.slice(1);
    if (!effectiveRange || /^(?:.*!)?A1(?::[A-Z0-9]+)?$/i.test(effectiveRange) || /^(?:.*!)?[A-Z]*[12](?::[A-Z0-9]+)?$/i.test(effectiveRange)) {
      effectiveRange = "A3";
    }
  } else if (isTargetTallerPartes && matrix.length > 0 && matrix[0].length === 15 && (/^(?:.*!)?A1(?::[A-Z0-9]+)?$/i.test(effectiveRange) || effectiveRange === "A:O")) {
    console.warn("⚠️ [Sheets Write] Intento de escribir fila de parte en A1. Redirigiendo a A3 para no sobrescribir el banner corporativo ni las cabeceras.");
    effectiveRange = "A3";
  }

  if (matrix.length === 0) {
    return `⚠️ No hay datos que escribir (solo se habían proporcionado cabeceras que ya existen en el formato de la hoja).`;
  }

  const nonEmptyHeaderCells = Array.isArray(matrix[0])
    ? matrix[0].filter((v) => String(v ?? "").trim() !== "").length
    : 0;
  const isBudgetLayout = matrix.some((r) => String(r?.[0] || "").trim().toUpperCase() === "UNIDAD")
    && matrix.some((r) => String(r?.[0] || "").trim().toUpperCase().startsWith("PROFORMA") || String(r?.[0] || "").trim().toUpperCase() === "CLIENTE:");
  const isInvoiceLayout = String(matrix[0]?.[0] || "").trim().toUpperCase() === "FACTURA"
    && matrix.some((r) => String(r?.[0] || "").trim().toLowerCase() === "concepto");
  const shouldAutoStyle = !skipAutoTableStyle && !isTargetTallerPartes && /^(?:.*!)?A1(?::[A-Z0-9]+)?$/i.test(effectiveRange) && matrix.length >= 1;

  const applyPostWriteStyle = async () => {
    if (!shouldAutoStyle) return;
    if (isBudgetLayout) {
      const hasIva = matrix.some((r) => /iva\s*\d*%?/i.test(String(r?.[2] || "")));
      await formatBudgetSheet(spreadsheetId, matrix, hasIva, uId);
    } else if (isInvoiceLayout) {
      await formatInvoiceSheet(spreadsheetId, matrix, uId);
    } else if (matrix[0].length >= 2 && nonEmptyHeaderCells >= 2) {
      await formatStyledTableSheet(spreadsheetId, matrix, uId);
    }
  };

  const jsonVal = JSON.stringify(matrix);

  try {
    await runGog(`sheets update ${spreadsheetId} "${effectiveRange}" --values-json '${jsonVal}' --input USER_ENTERED`, uId);
    await applyPostWriteStyle();
    return formatWriteSuccessResponse(spreadsheetId, effectiveRange);
  } catch (error: any) {
    if (effectiveRange.includes("!")) {
      const fallbackRange = effectiveRange.split("!").pop() || effectiveRange;
      console.log(`⚠️ Falló sheets update con rango ${effectiveRange}. Reintentando con rango simplificado ${fallbackRange}...`);
      try {
        await runGog(`sheets update ${spreadsheetId} "${fallbackRange}" --values-json '${jsonVal}' --input USER_ENTERED`, uId);
        await applyPostWriteStyle();
        return formatWriteSuccessResponse(spreadsheetId, fallbackRange, "fallback de rango aplicado");
      } catch (fallbackErr: any) {
        console.warn("⚠️ [Sheets Write] Fallback de rango en gog falló:", fallbackErr.message);
      }
    }

    // Fallback directo vía googleapis si gog sheets update falla
    try {
      const authClient = await getGoogleAuthForUser(uId);
      if (authClient) {
        const sheets = google.sheets({ version: "v4", auth: authClient });
        const apiRange = effectiveRange.includes("!") ? (effectiveRange.split("!").pop() || effectiveRange) : effectiveRange;
        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range: apiRange,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: matrix }
        });
        await applyPostWriteStyle();
        return formatWriteSuccessResponse(spreadsheetId, apiRange, "vía API");
      }
    } catch (apiErr: any) {
      console.warn("⚠️ [Sheets Write] Fallback de googleapis falló:", apiErr.message);
    }

    return `❌ **Error al escribir en la hoja:** ${error.message}`;
  }
};

export const sheetsAppend = async (spreadsheetId: string, range: string, values: string | any[][], userId?: number) => {
  if (!isValidSpreadsheetId(spreadsheetId)) {
    return `❌ Error: spreadsheet_id inválido o alucinado.`;
  }
  const uId = userId || userContextStore.getStore()?.userId || 0;
  let matrix = normalizeValuesMatrix(values);

  const cachedTallerIdAppend = await dbService.getDriveFolder(uId, "sheet:Taller_Partes");
  const isTargetTallerPartesAppend = Boolean(cachedTallerIdAppend && cachedTallerIdAppend === spreadsheetId);

  // REGLAS Taller_Partes:
  // Si envían fila de cabeceras al append, descartarla para añadir únicamente la fila de datos
  if (matrix.length > 0 && isTallerPartesHeaderRow(matrix[0], isTargetTallerPartesAppend)) {
    console.warn("⚠️ [Sheets Append] Fila de cabeceras detectada en values para append. Descartando cabeceras para añadir solo la fila de datos.");
    matrix = matrix.slice(1);
  }

  if (matrix.length === 0) {
    return `⚠️ No hay datos que añadir (solo se habían proporcionado cabeceras que ya existen en el formato de la hoja).`;
  }

  const effectiveRange = range && range.trim() !== "" ? range : "A:O";
  const jsonVal = JSON.stringify(matrix);
  const editLink = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

  try {
    const result = await runGog(`sheets append ${spreadsheetId} "${effectiveRange}" --values-json '${jsonVal}' --input USER_ENTERED`, uId);
    return `✅ **FILA(S) AÑADIDA(S) CORRECTAMENTE**\n${SEP}\n\n` +
           `📊 **Documento:** [Abrir en Google Sheets](${editLink})\n` +
           `🆔 **ID:** \`${spreadsheetId}\`\n` +
           `🆔 **spreadsheetId:** \`${spreadsheetId}\`\n` +
           `📍 **Rango / Destino:** ${effectiveRange}\n` +
           `🔗 **Enlace directo:** ${editLink}\n\n` +
           `*Se ha(n) añadido ${matrix.length} fila(s) al final de la hoja de cálculo.*`;
  } catch (error: any) {
    const errMsg = error?.message || String(error);
    const isDead = isNotFoundError(errMsg) ||
                   errMsg.includes("404") ||
                   errMsg.toLowerCase().includes("trash") ||
                   errMsg.toLowerCase().includes("papelera") ||
                   (await isSpreadsheetTrashedOrMissing(spreadsheetId, uId));

    if (isDead) {
      console.warn(`🚨 [Sheets Append] Archivo ${spreadsheetId} inválido o en papelera. Purgando clave sheet:Taller_Partes de DB...`);
      // Purgar de DB si coincidía con Taller_Partes o por ID
      await dbService.deleteDriveFolder(uId, "sheet:Taller_Partes");
      await dbService.deleteDriveFolderById(uId, spreadsheetId);
      const cachedTallerId = await dbService.getDriveFolder(uId, "sheet:Taller_Partes");
      if (cachedTallerId) {
        await dbService.deleteDriveFolder(uId, "sheet:Taller_Partes");
        await dbService.deleteDriveFolderById(uId, cachedTallerId);
      }

      console.log(`🔄 [Sheets Append] Regenerando libro canónico 'Taller_Partes' para reintentar append...`);
      const createRes = await sheetsCreate("Taller_Partes", uId);
      const newSpreadsheetId = extractSpreadsheetIdFromCreateOutput(createRes);

      if (newSpreadsheetId && newSpreadsheetId !== spreadsheetId) {
        const newEditLink = `https://docs.google.com/spreadsheets/d/${newSpreadsheetId}/edit`;
        try {
          await runGog(`sheets append ${newSpreadsheetId} "${effectiveRange}" --values-json '${jsonVal}' --input USER_ENTERED`, uId);
          return `✅ **LIBRO CANÓNICO REGENERADO TRAS BORRADO Y FILA AÑADIDA**\n${SEP}\n\n` +
                 `📊 **Documento:** [Taller_Partes](${newEditLink}) · [Abrir en Google Sheets](${newEditLink})\n` +
                 `🆔 **ID:** \`${newSpreadsheetId}\`\n` +
                 `🆔 **spreadsheetId:** \`${newSpreadsheetId}\`\n` +
                 `📍 **Rango / Destino:** ${effectiveRange}\n` +
                 `🔗 **Enlace directo:** ${newEditLink}\n\n` +
                 `*El libro anterior '${spreadsheetId}' estaba en la papelera o no disponible. Se ha regenerado un libro nuevo 'Taller_Partes' con su formato profesional en silvania/ y se ha añadido la fila solicitada.*`;
        } catch (retryErr: any) {
          try {
            const authClient = await getGoogleAuthForUser(uId);
            if (authClient) {
              const sheets = google.sheets({ version: "v4", auth: authClient });
              await sheets.spreadsheets.values.append({
                spreadsheetId: newSpreadsheetId,
                range: effectiveRange,
                valueInputOption: "USER_ENTERED",
                insertDataOption: "INSERT_ROWS",
                requestBody: { values: matrix }
              });
              return `✅ **LIBRO CANÓNICO REGENERADO TRAS BORRADO Y FILA AÑADIDA**\n${SEP}\n\n` +
                     `📊 **Documento:** [Taller_Partes](${newEditLink}) · [Abrir en Google Sheets](${newEditLink})\n` +
                     `🆔 **ID:** \`${newSpreadsheetId}\`\n` +
                     `🆔 **spreadsheetId:** \`${newSpreadsheetId}\`\n` +
                     `📍 **Rango / Destino:** ${effectiveRange}\n` +
                     `🔗 **Enlace directo:** ${newEditLink}\n\n` +
                     `*El libro anterior '${spreadsheetId}' estaba en la papelera o no disponible. Se ha regenerado un libro nuevo 'Taller_Partes' con su formato profesional en silvania/ y se ha añadido la fila solicitada.*`;
            }
          } catch (apiRetryErr: any) {
            console.warn("⚠️ [Sheets Append] Fallback de regeneración falló:", apiRetryErr.message);
          }
        }
      }
    }

    // Si falla gog append por otra razón, intentar con fallback via googleapis
    try {
      const authClient = await getGoogleAuthForUser(uId);
      if (authClient) {
        const sheets = google.sheets({ version: "v4", auth: authClient });
        await sheets.spreadsheets.values.append({
          spreadsheetId,
          range: effectiveRange,
          valueInputOption: "USER_ENTERED",
          insertDataOption: "INSERT_ROWS",
          requestBody: { values: matrix }
        });
        return `✅ **FILA(S) AÑADIDA(S) CORRECTAMENTE**\n${SEP}\n\n` +
               `📊 **Documento:** [Abrir en Google Sheets](${editLink})\n` +
               `🆔 **ID:** \`${spreadsheetId}\`\n` +
               `🆔 **spreadsheetId:** \`${spreadsheetId}\`\n` +
               `📍 **Rango / Destino:** ${effectiveRange}\n` +
               `🔗 **Enlace directo:** ${editLink}\n\n` +
               `*Se ha(n) añadido ${matrix.length} fila(s) al final de la hoja de cálculo (vía API).*`;
      }
    } catch (apiErr: any) {
      console.warn("⚠️ [Sheets Append] Fallback de googleapis falló:", apiErr.message);
    }
    return `❌ **Error al añadir filas a la hoja:** ${error.message}`;
  }
};

export interface SheetExtraField {
  label: string;
  value: string;
}

export interface InvoiceParty {
  name?: string;
  nif?: string;
  address?: string;
  phone?: string;
  email?: string;
}

export interface InvoiceOptions {
  spreadsheetId?: string;
  title?: string;
  number?: string;
  date?: string;
  invoiceType?: string;
  templateType?: string;
  taxRate?: number;
  irpfRate?: number;
  billingPeriod?: string;
  paymentTerms?: string;
  rectifiedNumber?: string;
  rectificationReason?: string;
  note?: string;
  issuer?: InvoiceParty;
  client?: InvoiceParty;
  items?: Array<{ unit?: number | string; description: string; unitPrice?: number | string; category?: string }>;
  extraFields?: SheetExtraField[];
  locale?: "es" | "en";
  userId?: number;
}

function appendExtraFieldRows(
  matrix: (string | number)[][],
  extraFields?: SheetExtraField[],
  colCount: number = 4
): void {
  if (!Array.isArray(extraFields) || extraFields.length === 0) return;
  const normalized = extraFields
    .map(f => ({
      label: String(f?.label || "").trim(),
      value: String(f?.value ?? "").trim()
    }))
    .filter(f => f.label.length > 0);
  for (let i = 0; i < normalized.length; i += 2) {
    const f1 = normalized[i];
    const f2 = normalized[i + 1];
    const l1 = f1.label.endsWith(":") ? f1.label : `${f1.label}:`;
    const l2 = f2 ? (f2.label.endsWith(":") ? f2.label : `${f2.label}:`) : "";
    const row: (string | number)[] = [l1, f1.value, l2, f2 ? f2.value : ""];
    while (row.length < colCount) row.push("");
    matrix.push(row);
  }
}

function padRow(cells: (string | number)[], colCount: number): (string | number)[] {
  const row = [...cells];
  while (row.length < colCount) row.push("");
  return row;
}

async function readExistingSheetValues(spreadsheetId: string, uId: number): Promise<{ title: string | null; rows: any[][] }> {
  try {
    const authClient = await getGoogleAuthForUser(uId);
    if (!authClient) return { title: null, rows: [] };
    const sheets = google.sheets({ version: "v4", auth: authClient });
    const [meta, vals] = await Promise.all([
      sheets.spreadsheets.get({ spreadsheetId, fields: "properties.title" }),
      sheets.spreadsheets.values.get({ spreadsheetId, range: "A1:F80", valueRenderOption: "FORMULA" })
    ]);
    return {
      title: meta.data.properties?.title || null,
      rows: Array.isArray(vals.data.values) ? vals.data.values : []
    };
  } catch (err: any) {
    console.warn(`⚠️ [Sheets] No se pudo leer estado previo de ${spreadsheetId}:`, err.message);
    return { title: null, rows: [] };
  }
}

const GUARD_STOPWORDS = new Set([
  "cliente", "ejemplo", "particular", "nombre", "pendiente", "taller", "clinica", "dental",
  "agencia", "reformas", "silvania", "empresa", "sociedad", "limitada", "anonima", "sl", "slu", "sa",
]);

function extractGuardTokens(raw: string): string[] {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !GUARD_STOPWORDS.has(t));
}

export function isProtectedCrmOrLeadsSheet(title?: string | null, rows?: any[][]): boolean {
  const cleanTitle = String(title || "").trim();
  if (/\b(?:silvania\s+leads\s+crm|leads\s*(?:crm|y\s+citas)|crm|taller[_ ]?partes)\b/i.test(cleanTitle)) {
    return true;
  }
  const r0 = Array.isArray(rows?.[0]) ? rows[0].map((c: any) => String(c || "").trim().toLowerCase()) : [];
  if (
    r0.length >= 3 &&
    ((r0[0] === "fecha" && r0[1] === "nombre" && r0.some((c) => c === "canal" || c === "observaciones" || c === "estado")) ||
      (r0[0] === "nombre" && r0[1] === "email" && r0.some((c) => c.includes("fecha cita") || c.includes("link"))))
  ) {
    return true;
  }
  const r1 = Array.isArray(rows?.[1]) ? rows[1].map((c: any) => String(c || "").trim().toLowerCase()) : [];
  if (
    r1.some((c) => c.includes("matrícula") || c === "matricula") &&
    r1.some((c) => c.includes("diagnóstico") || c.includes("averia") || c.includes("avería"))
  ) {
    return true;
  }
  return false;
}

export async function isKnownProtectedSheetId(spreadsheetId: string, uId: number): Promise<boolean> {
  if (!spreadsheetId || !isValidSpreadsheetId(spreadsheetId)) return false;
  if ((config.leads?.sheetId || "").trim() === spreadsheetId) return true;
  if (!uId) return false;
  try {
    const [rawLeadsCitas, rawTaller, crmEntries] = await Promise.all([
      dbService.getDriveFolder(uId, "sheet:Leads_y_Citas_Agendadas"),
      dbService.getDriveFolder(uId, "sheet:Taller_Partes"),
      dbService.listDriveFoldersByPrefix(uId, "crm:leads:"),
    ]);
    if (rawLeadsCitas && rawLeadsCitas.split("|")[0] === spreadsheetId) return true;
    if (rawTaller && rawTaller.split("|")[0] === spreadsheetId) return true;
    if (crmEntries.some((e) => e.folderId === spreadsheetId)) return true;
  } catch {}
  return false;
}

function inspectExistingDocumentGuardMeta(rows: any[][]): {
  isIssuedInvoice: boolean;
  isBudget: boolean;
  clientName: string;
} {
  const r0 = String(rows?.[0]?.[0] || "").trim();
  const r2 = String(rows?.[2]?.[0] || "").trim();
  const banner = `${r0} ${r2}`.trim();
  const isIssuedInvoice = /^FACTURA\b/i.test(r0) && !/PROFORMA/i.test(banner);
  const isBudget = /^(?:PRESUPUESTO|PROPUESTA\s+DE\s+HONORARIOS|PROFORMA)\b/i.test(r0) || /^PRESUPUESTO\b/i.test(r2);

  let clientName = "";
  for (let r = 3; r < Math.min(rows.length, 12); r++) {
    const c0 = String(rows[r]?.[0] || "").trim();
    const c1 = String(rows[r]?.[1] || "").trim();
    const c2 = String(rows[r]?.[2] || "").trim();
    const c3 = String(rows[r]?.[3] || "").trim();
    if (/^cliente:?$/i.test(c0) && c1) {
      clientName = c1;
      break;
    }
    if (/^nombre:?$/i.test(c2) && c3) {
      clientName = c3;
      break;
    }
  }
  return { isIssuedInvoice, isBudget, clientName };
}

async function resolveTargetSpreadsheet(
  requestedId: string | undefined,
  title: string,
  uId: number,
  guardOpts?: {
    docKind?: "budget" | "invoice";
    clientName?: string;
    invoiceType?: string;
    allowClientReplace?: boolean;
  }
): Promise<{ spreadsheetId?: string; isInPlaceUpdate: boolean; existingTitle: string | null; existingRows?: any[][]; error?: string }> {
  if (requestedId && isValidSpreadsheetId(requestedId)) {
    if (await isKnownProtectedSheetId(requestedId, uId)) {
      console.warn(`🛡️ [Sheets Guard] ID ${requestedId} pertenece a CRM/Leads/Taller_Partes. Creando hoja nueva "${title}" para evitar mezcla/sobrescritura.`);
    } else {
      const isDead = await isSpreadsheetTrashedOrMissing(requestedId, uId);
      if (!isDead) {
        const existing = await readExistingSheetValues(requestedId, uId);
        const docMeta = inspectExistingDocumentGuardMeta(existing.rows);
        const reqClientTokens = extractGuardTokens(guardOpts?.clientName || "");
        const prevClientTokens = extractGuardTokens(docMeta.clientName || "");
        const prevTitleTokens = extractGuardTokens(existing.title || "");
        const clientIsPlaceholder = !docMeta.clientName || /^\[.*\]$/.test(docMeta.clientName.trim());
        const distinctClients =
          !guardOpts?.allowClientReplace &&
          !clientIsPlaceholder &&
          reqClientTokens.length > 0 &&
          prevClientTokens.length > 0 &&
          !reqClientTokens.some((t) => prevClientTokens.includes(t) || prevTitleTokens.includes(t));

        if (isProtectedCrmOrLeadsSheet(existing.title, existing.rows)) {
          console.warn(`🛡️ [Sheets Guard] Bloqueado overwrite sobre hoja protegida "${existing.title}" (${requestedId}). Creando hoja nueva "${title}".`);
        } else if (guardOpts?.docKind === "budget" && docMeta.isIssuedInvoice) {
          console.warn(`🛡️ [Sheets Guard] Bloqueado overwrite de Factura "${existing.title}" (${requestedId}) como Presupuesto. Creando hoja nueva "${title}".`);
        } else if (guardOpts?.docKind === "invoice" && docMeta.isBudget && guardOpts?.invoiceType !== "proforma") {
          console.warn(`🛡️ [Sheets Guard] Bloqueado overwrite de Presupuesto "${existing.title}" (${requestedId}) como Factura. Creando hoja nueva "${title}".`);
        } else if (distinctClients) {
          console.warn(`🛡️ [Sheets Guard] Cliente distinto ("${docMeta.clientName}" vs "${guardOpts?.clientName}"); creando hoja nueva "${title}" para no mezclar clientes.`);
        } else {
          return {
            spreadsheetId: requestedId,
            isInPlaceUpdate: true,
            existingTitle: existing.title,
            existingRows: existing.rows,
          };
        }
      } else {
        console.warn(`⚠️ [Sheets] spreadsheetId=${requestedId} no encontrado o en papelera; creando hoja nueva.`);
      }
    }
  }
  const createRes = await sheetsCreate(title, uId);
  if (createRes.startsWith("❌") || createRes.includes("Error al crear")) {
    return { isInPlaceUpdate: false, existingTitle: null, error: createRes };
  }
  const spreadsheetId = extractSpreadsheetIdFromCreateOutput(createRes);
  if (!spreadsheetId) {
    return { isInPlaceUpdate: false, existingTitle: null, error: `❌ Error: No se pudo obtener un spreadsheetId válido al crear la hoja. Detalles: ${createRes}` };
  }
  return { spreadsheetId, isInPlaceUpdate: false, existingTitle: null };
}

async function renameSpreadsheetIfNeeded(spreadsheetId: string, newTitle: string | undefined, existingTitle: string | null, uId: number): Promise<void> {
  if (!newTitle || !existingTitle || newTitle.trim() === existingTitle.trim()) return;
  try {
    const authClient = await getGoogleAuthForUser(uId);
    if (!authClient) return;
    const sheets = google.sheets({ version: "v4", auth: authClient });
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ updateSpreadsheetProperties: { properties: { title: newTitle.trim() }, fields: "title" } }]
      }
    });
  } catch (err: any) {
    console.warn("⚠️ [Sheets] No se pudo renombrar la hoja en actualización in-place:", err.message);
  }
}

function toLocaleSafePercentExpr(ratePct: number): string {
  // Evita coma vs punto decimal en fórmulas (*21/100 funciona en es_ES, es_419, en_US, etc.)
  const clean = Math.round(ratePct * 100);
  if (clean % 100 === 0) return `${clean / 100}/100`;
  if (clean % 10 === 0) return `${clean / 10}/1000`;
  return `${clean}/10000`;
}

async function writeStructuredMatrixWithLocaleRetry(
  spreadsheetId: string,
  baseLocale: "es" | "en",
  buildFn: (loc: "es" | "en") => (string | number)[][],
  uId: number,
  docLabel: string
): Promise<{ matrix?: (string | number)[][]; error?: string }> {
  let matrix = buildFn(baseLocale);
  const writeRes = await sheetsWrite(spreadsheetId, "A1", matrix, uId, true);
  if (writeRes.startsWith("❌") || writeRes.startsWith("⚠️") || writeRes.includes("Error al escribir")) {
    return { error: `❌ Error al volcar ${docLabel} en la hoja (SPREADSHEET_ID=${spreadsheetId}): ${writeRes}` };
  }

  let checkLocaleFailed = false;
  try {
    const startRow = Math.max(2, matrix.length - 6);
    const readRange = `D${startRow}:E${matrix.length}`;
    const readRes = await sheetsRead(spreadsheetId, readRange, uId);
    if (/#NAME\?|#VALUE!|#NAME|#VALOR|#ERROR!|#¿NOMBRE\?/i.test(readRes)) {
      checkLocaleFailed = true;
    }
  } catch (err) {
    console.warn(`⚠️ No se pudo verificar validez de fórmulas tras escritura de ${docLabel}:`, err);
  }

  if (checkLocaleFailed && baseLocale === "es") {
    console.log(`⚠️ Fórmulas con error de locale detectadas en ${docLabel}. Reintentando con locale inglés...`);
    matrix = buildFn("en");
    const rewriteRes = await sheetsWrite(spreadsheetId, "A1", matrix, uId, true);
    if (rewriteRes.startsWith("❌") || rewriteRes.startsWith("⚠️") || rewriteRes.includes("Error al escribir")) {
      return { error: `❌ Error al reintentar ${docLabel} en inglés (SPREADSHEET_ID=${spreadsheetId}): ${rewriteRes}` };
    }
  }

  return { matrix };
}

export function resolveInvoiceOptionsContext(opts?: InvoiceOptions): {
  sector: DocumentTemplateSector;
  invoiceType: InvoiceDocumentType;
  taxRate: number;
  irpfRate: number;
  colCount: 4 | 5;
  issuerNameDefault: string;
} {
  const ctxUser = getSafeUserBrandContext(opts?.userId);
  const itemHint = Array.isArray(opts?.items)
    ? opts!.items.map((i) => `${i.description || ""} ${i.category || ""}`).join(" ")
    : "";
  const hint = `${opts?.title || ""} ${opts?.issuer?.name || ""} ${opts?.note || ""} ${opts?.billingPeriod || ""} ${itemHint}`;
  const sector = resolveDocumentSector({
    explicitSector: opts?.templateType,
    requestHint: hint,
    profileSector: ctxUser.sector,
  });
  const invoiceType = resolveInvoiceType({
    explicitType: opts?.invoiceType,
    requestHint: `${opts?.title || ""} ${opts?.note || ""} ${opts?.rectifiedNumber || ""}`,
    sector,
  });
  const invMeta = INVOICE_TYPES[invoiceType];
  const tpl = SECTOR_TEMPLATES[sector];

  let taxRate = 21;
  if (typeof opts?.taxRate === "number" && !isNaN(opts.taxRate)) {
    taxRate = Math.max(0, opts.taxRate);
  } else if (invMeta.defaultTaxRate !== undefined) {
    taxRate = invMeta.defaultTaxRate;
  } else if (sector === "clinica_dental") {
    taxRate = 0;
  } else if (sector === "reformas") {
    taxRate = 10;
  }

  const irpfRate = typeof opts?.irpfRate === "number" && opts.irpfRate > 0 ? opts.irpfRate : 0;
  const hasCategoryCol =
    sector !== "servicios" &&
    sector !== "taller" &&
    (tpl.columnCount === 5 || Boolean(opts?.templateType));
  const colCount: 4 | 5 = hasCategoryCol ? 5 : 4;
  const issuerNameDefault =
    opts?.issuer?.name ||
    ctxUser.brand ||
    (sector !== "servicios" ? tpl.defaultCompany : "[Tu Empresa / Autónomo]");

  return { sector, invoiceType, taxRate, irpfRate, colCount, issuerNameDefault };
}

export function buildInvoiceMatrix(opts?: InvoiceOptions): (string | number)[][] {
  const isEn = opts?.locale === "en";
  const resolved = resolveInvoiceOptionsContext(opts);
  const invMeta = INVOICE_TYPES[resolved.invoiceType];
  const tpl = SECTOR_TEMPLATES[resolved.sector];
  const colCount = resolved.colCount;
  const qtyCol = colCount === 5 ? 2 : 1;
  const priceCol = colCount - 2;
  const totalCol = colCount - 1;
  const qtyL = colIdxToLetter(qtyCol);
  const priceL = colIdxToLetter(priceCol);
  const totalL = colIdxToLetter(totalCol);

  const invoiceNum = opts?.number || "001";
  const invoiceDate = opts?.date || (isEn ? "=TODAY()" : "=HOY()");
  const issuer = opts?.issuer || {};
  const client = opts?.client || {};
  const itemsToUse = (opts?.items && opts.items.length > 0)
    ? opts.items
    : resolved.sector !== "servicios"
      ? tpl.sampleItems.map((s) => ({
          description: s.description,
          unit: s.unit,
          unitPrice: s.unitPrice,
          category: s.extraCol,
        }))
      : [
          { description: "Producto / Servicio 1", unit: 1, unitPrice: 100 },
          { description: "Producto / Servicio 2", unit: 1, unitPrice: 50 },
          { description: "Producto / Servicio 3", unit: 1, unitPrice: 30 }
        ];

  const matrix: (string | number)[][] = [
    padRow([invMeta.bannerTitle], colCount),
    padRow(["Número de Factura:", invoiceNum, "Fecha:", invoiceDate], colCount),
    padRow([], colCount),
    padRow(["DATOS DEL EMISOR", "", "DATOS DEL CLIENTE"], colCount),
    padRow(["Nombre:", issuer.name || resolved.issuerNameDefault, "Nombre:", client.name || (invMeta.requireClientTaxDetails ? "[Nombre del Cliente]" : "Cliente / Público general")], colCount),
    padRow(["NIF/CIF:", issuer.nif || "[B00000000]", "NIF/CIF:", client.nif || (invMeta.requireClientTaxDetails ? "[00000000A]" : "[Opcional simplificada]")], colCount),
    padRow(["Dirección:", issuer.address || "[Dirección Emisor]", "Dirección:", client.address || (invMeta.requireClientTaxDetails ? "[Dirección Cliente]" : "[N/A]")], colCount),
    padRow(["Teléfono:", issuer.phone || "[+34 600 000 000]", "Teléfono:", client.phone || "[+34 600 000 000]"], colCount),
    padRow(["Email:", issuer.email || "[emisor@empresa.com]", "Email:", client.email || "[cliente@empresa.com]"], colCount)
  ];

  const dynamicExtras: SheetExtraField[] = [...(opts?.extraFields || [])];
  if (opts?.billingPeriod) dynamicExtras.push({ label: "Periodo facturado", value: opts.billingPeriod });
  if (opts?.paymentTerms) dynamicExtras.push({ label: "Forma de pago", value: opts.paymentTerms });
  if (opts?.rectifiedNumber) dynamicExtras.push({ label: "Factura rectificada", value: opts.rectifiedNumber });
  if (opts?.rectificationReason) dynamicExtras.push({ label: "Motivo rectificación", value: opts.rectificationReason });

  appendExtraFieldRows(matrix, dynamicExtras, colCount);

  matrix.push(padRow([], colCount));
  if (colCount === 5) {
    matrix.push([
      tpl.tableHeaders[0] || "Concepto",
      tpl.tableHeaders[1] || "Detalle / Modalidad",
      "Cantidad",
      "Precio unitario",
      "Importe"
    ]);
  } else {
    matrix.push(["Concepto", "Cantidad", "Precio unitario", "Importe"]);
  }

  const firstItemRow = matrix.length + 1;
  for (const item of itemsToUse) {
    const rowNum = matrix.length + 1;
    const qty = parseNumericAmount(item.unit) || 1;
    const price = parseNumericAmount(item.unitPrice);
    if (colCount === 5) {
      const cat = item.category || "Estándar";
      if (resolved.sector === "reformas") {
        matrix.push([cat, item.description || "Partida", qty, price, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
      } else {
        matrix.push([item.description || "Servicio", cat, qty, price, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
      }
    } else {
      matrix.push([item.description || "Servicio", qty, price, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
    }
  }
  const lastItemRow = matrix.length;
  matrix.push(padRow([], colCount));

  const subtotalRow = matrix.length + 1;
  const sumFormula = isEn
    ? `=SUM(${totalL}${firstItemRow}:${totalL}${lastItemRow})`
    : `=SUMA(${totalL}${firstItemRow}:${totalL}${lastItemRow})`;

  const subRowArr = new Array(colCount).fill("");
  subRowArr[priceCol] = "Subtotal";
  subRowArr[totalCol] = sumFormula;
  matrix.push(subRowArr);

  const taxPctStr = String(resolved.taxRate).replace(".", isEn ? "." : ",");
  const ivaRatioExpr = toLocaleSafePercentExpr(resolved.taxRate);
  const ivaRow = matrix.length + 1;
  const ivaRowArr = new Array(colCount).fill("");
  ivaRowArr[priceCol] = resolved.taxRate === 0 ? "IVA 0% (Exento)" : `IVA ${taxPctStr}%`;
  ivaRowArr[totalCol] = resolved.taxRate === 0 ? 0 : `=${totalL}${subtotalRow}*${ivaRatioExpr}`;
  matrix.push(ivaRowArr);

  let irpfRow = -1;
  if (resolved.irpfRate > 0) {
    irpfRow = matrix.length + 1;
    const irpfRatioExpr = toLocaleSafePercentExpr(resolved.irpfRate);
    const irpfRowArr = new Array(colCount).fill("");
    irpfRowArr[priceCol] = `Retención IRPF (-${resolved.irpfRate}%)`;
    irpfRowArr[totalCol] = `=-${totalL}${subtotalRow}*${irpfRatioExpr}`;
    matrix.push(irpfRowArr);
  }

  const totalRowArr = new Array(colCount).fill("");
  totalRowArr[priceCol] = "TOTAL";
  totalRowArr[totalCol] =
    irpfRow > 0
      ? `=${totalL}${subtotalRow}+${totalL}${ivaRow}+${totalL}${irpfRow}`
      : `=${totalL}${subtotalRow}+${totalL}${ivaRow}`;
  matrix.push(totalRowArr);

  const fiscalNote = opts?.note || invMeta.fiscalNote || (resolved.taxRate === 0 ? INVOICE_TYPES.exenta.fiscalNote : "");
  if (fiscalNote) {
    matrix.push(padRow([fiscalNote], colCount));
  }

  return matrix;
}

function mergeInvoiceStateFromRows(rows: any[][], opts: InvoiceOptions): InvoiceOptions {
  if (!rows || rows.length === 0) return opts;
  const merged: InvoiceOptions = {
    ...opts,
    issuer: { ...(opts.issuer || {}) },
    client: { ...(opts.client || {}) }
  };
  const banner = String(rows[0]?.[0] || "").trim().toUpperCase();
  if (!merged.invoiceType && banner) {
    if (banner.includes("PROFORMA")) merged.invoiceType = "proforma";
    else if (banner.includes("RECTIFICATIVA")) merged.invoiceType = "rectificativa";
    else if (banner.includes("SIMPLIFICADA")) merged.invoiceType = "simplificada";
    else if (banner.includes("SUSCRIPCI")) merged.invoiceType = "recurrente";
    else if (banner.includes("EXENTA")) merged.invoiceType = "exenta";
  }
  if (!merged.number && rows[1]?.[1] !== undefined) merged.number = String(rows[1][1]);
  if (!merged.date && rows[1]?.[3] !== undefined && !String(rows[1][3]).startsWith("=")) merged.date = String(rows[1][3]);

  const headerIdx = rows.findIndex((r) => {
    const c0 = String(r?.[0] || "").trim().toLowerCase();
    return (
      c0 === "concepto" ||
      c0 === "servicio / entregable" ||
      c0 === "tratamiento / acto" ||
      c0 === "capítulo / gremio" ||
      c0 === "servicio / gestión" ||
      c0 === "servicio / actuación"
    );
  });
  const colCount = headerIdx >= 0 && rows[headerIdx]?.length ? Math.max(4, rows[headerIdx].length) : 4;
  const isReformasInv =
    headerIdx >= 0 && String(rows[headerIdx]?.[0] || "").trim().toUpperCase().includes("CAPÍTULO");
  if (!merged.templateType && headerIdx >= 0) {
    const hLine = rows[headerIdx].map((x: any) => String(x || "")).join(" ");
    if (/MODALIDAD/i.test(hLine)) merged.templateType = "agencia_ia";
    else if (/PIEZA|TRATAMIENTO/i.test(hLine)) merged.templateType = "clinica_dental";
    else if (/CAP[IÍ]TULO/i.test(hLine)) merged.templateType = "reformas";
    else if (/INMUEBLE/i.test(hLine)) merged.templateType = "inmobiliaria";
    else if (/ÁREA|HONORARIOS/i.test(hLine)) merged.templateType = "asesoria";
  }

  if (headerIdx > 4) {
    const existingExtra: SheetExtraField[] = [];
    for (let r = 4; r < headerIdx; r++) {
      const l1 = String(rows[r]?.[0] || "").trim().toLowerCase();
      const v1 = String(rows[r]?.[1] || "").trim();
      const l2 = String(rows[r]?.[2] || "").trim().toLowerCase();
      const v2 = String(rows[r]?.[3] || "").trim();
      if (l1.startsWith("nombre")) merged.issuer!.name ||= v1;
      else if (l1.startsWith("nif")) merged.issuer!.nif ||= v1;
      else if (l1.startsWith("direc")) merged.issuer!.address ||= v1;
      else if (l1.startsWith("tel")) merged.issuer!.phone ||= v1;
      else if (l1.startsWith("email")) merged.issuer!.email ||= v1;
      else if (l1.startsWith("periodo")) merged.billingPeriod ||= v1;
      else if (l1.startsWith("forma de pago")) merged.paymentTerms ||= v1;
      else if (l1.startsWith("factura rectificada")) merged.rectifiedNumber ||= v1;
      else if (l1.startsWith("motivo")) merged.rectificationReason ||= v1;
      else if (l1) existingExtra.push({ label: String(rows[r]?.[0] || "").trim(), value: v1 });

      if (l2.startsWith("nombre")) merged.client!.name ||= v2;
      else if (l2.startsWith("nif")) merged.client!.nif ||= v2;
      else if (l2.startsWith("direc")) merged.client!.address ||= v2;
      else if (l2.startsWith("tel")) merged.client!.phone ||= v2;
      else if (l2.startsWith("email")) merged.client!.email ||= v2;
      else if (l2.startsWith("periodo")) merged.billingPeriod ||= v2;
      else if (l2.startsWith("forma de pago")) merged.paymentTerms ||= v2;
      else if (l2.startsWith("factura rectificada")) merged.rectifiedNumber ||= v2;
      else if (l2.startsWith("motivo")) merged.rectificationReason ||= v2;
      else if (l2) existingExtra.push({ label: String(rows[r]?.[2] || "").trim(), value: v2 });
    }
    if (!opts.extraFields && existingExtra.length > 0) merged.extraFields = existingExtra;
  }
  if (!opts.items && headerIdx >= 0) {
    const parsedItems: Array<{ unit?: number | string; description: string; unitPrice?: number | string; category?: string }> = [];
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const desc = String(rows[r]?.[0] || "").trim();
      if (!desc) break;
      if (/^(subtotal|iva|retenci|irpf|total)/i.test(String(rows[r]?.[colCount - 2] || ""))) break;
      if (colCount >= 5) {
        const c0 = String(rows[r]?.[0] || "").trim();
        const c1 = String(rows[r]?.[1] || "").trim();
        parsedItems.push({
          description: isReformasInv ? c1 : c0,
          category: (isReformasInv ? c0 : c1) || undefined,
          unit: rows[r]?.[2],
          unitPrice: rows[r]?.[3],
        });
      } else {
        parsedItems.push({
          description: desc,
          unit: rows[r]?.[1],
          unitPrice: rows[r]?.[2]
        });
      }
    }
    if (parsedItems.length > 0) merged.items = parsedItems;
  }
  if (opts.taxRate === undefined) {
    for (const r of rows) {
      const lbl = String(r?.[colCount - 2] || "");
      const mTax = lbl.match(/iva\s*(\d+(?:[.,]\d+)?)\s*%/i);
      if (mTax?.[1]) {
        merged.taxRate = parseFloat(mTax[1].replace(",", "."));
        break;
      }
    }
  }
  if (opts.irpfRate === undefined) {
    for (const r of rows) {
      const lbl = String(r?.[colCount - 2] || "");
      const mIrpf = lbl.match(/irpf.*?(\d+(?:[.,]\d+)?)\s*%/i);
      if (mIrpf?.[1]) {
        merged.irpfRate = parseFloat(mIrpf[1].replace(",", "."));
        break;
      }
    }
  }
  if (!opts.note) {
    const noteRow = rows.find((r, idx) => idx > Math.max(headerIdx, 0) && /^nota/i.test(String(r?.[0] || "").trim()));
    if (noteRow?.[0]) merged.note = String(noteRow[0]).trim();
  }
  return merged;
}

export const sheetsCreateInvoice = async (opts: InvoiceOptions) => {
  const uId = opts.userId || userContextStore.getStore()?.userId || 0;
  const fallbackTitle = opts.title || "Factura";

  try {
    const target = await resolveTargetSpreadsheet(opts.spreadsheetId, fallbackTitle, uId, {
      docKind: "invoice",
      clientName: opts.client?.name,
      invoiceType: opts.invoiceType,
    });
    if (target.error || !target.spreadsheetId) {
      return target.error || "❌ Error al resolver la hoja de factura.";
    }
    const spreadsheetId = target.spreadsheetId;
    const title = opts.title || target.existingTitle || fallbackTitle;

    let effectiveOpts: InvoiceOptions = { ...opts, userId: uId };
    if (target.isInPlaceUpdate) {
      const prevRows = target.existingRows ?? (await readExistingSheetValues(spreadsheetId, uId)).rows;
      effectiveOpts = mergeInvoiceStateFromRows(prevRows, effectiveOpts);
      await clearSheetValuesAndFormatting(spreadsheetId, uId, Math.max(40, prevRows.length + 10), 8);
      await renameSpreadsheetIfNeeded(spreadsheetId, opts.title, target.existingTitle, uId);
    }

    const resolvedCtx = resolveInvoiceOptionsContext(effectiveOpts);
    const baseLocale = effectiveOpts.locale || "es";
    const writeOut = await writeStructuredMatrixWithLocaleRetry(
      spreadsheetId,
      baseLocale,
      (loc) => buildInvoiceMatrix({ ...effectiveOpts, locale: loc }),
      uId,
      "la estructura y fórmulas de la factura"
    );
    if (writeOut.error || !writeOut.matrix) {
      return writeOut.error || "❌ Error al escribir factura.";
    }

    await formatInvoiceSheet(spreadsheetId, writeOut.matrix, uId, resolvedCtx.sector);

    await dbService.saveDriveFolder(uId, "sheet:LAST_ACTIVE", `${spreadsheetId}|${title}`);
    await dbService.saveDriveFolder(uId, "sheet:LAST_INVOICE", `${spreadsheetId}|${title}`);

    const editLink = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
    const actionLabel = target.isInPlaceUpdate ? "Factura actualizada in-place" : "Factura creada";
    return (
      `SPREADSHEET_ID=${spreadsheetId}\n` +
      `LINK=${editLink}\n` +
      `MARKDOWN=[${title}](${editLink})\n` +
      (target.isInPlaceUpdate ? `UPDATED_IN_PLACE=true\n` : `RESPUESTA_OBLIGATORIA=[${title}](${editLink})\n`) +
      `STATUS=OK (${actionLabel} en silvania/ | Tipo: ${INVOICE_TYPES[resolvedCtx.invoiceType].bannerTitle} | Vertical: ${SECTOR_TEMPLATES[resolvedCtx.sector].label})`
    );
  } catch (error: any) {
    return `❌ Error al crear o actualizar la factura estructurada: ${error.message}`;
  }
};

export interface BudgetItem {
  unit?: number | string;
  description: string;
  unitPrice?: number | string;
  total: number | string;
  category?: string;
  periodicity?: string;
}

export interface BudgetOptions {
  spreadsheetId?: string;
  title?: string;
  company?: string;
  number?: string;
  date?: string;
  templateType?: string;
  client?: string;
  project?: string;
  reference?: string;
  validity?: string;
  paymentTerms?: string;
  email?: string;
  vehicle?: string;
  plate?: string;
  phone?: string;
  km?: string | number;
  items?: BudgetItem[];
  extraFields?: SheetExtraField[];
  note?: string;
  includeIva?: boolean;
  taxRate?: number;
  irpfRate?: number;
  locale?: "es" | "en";
  userId?: number;
}

function parseNumericAmount(rawVal: number | string | undefined): number {
  if (typeof rawVal === "number" && !isNaN(rawVal)) return rawVal;
  if (typeof rawVal === "string") {
    const cleaned = rawVal.replace(/[€$\s]/g, "").replace(",", ".");
    const n = parseFloat(cleaned);
    if (!isNaN(n)) return n;
  }
  return 0;
}

function normalizeBudgetQuantity(rawUnit: number | string | undefined, description: string): { qty: number; desc: string } {
  if (typeof rawUnit === "number" && !isNaN(rawUnit) && rawUnit > 0) {
    return { qty: rawUnit, desc: description };
  }
  const str = String(rawUnit ?? "").trim();
  if (!str) return { qty: 1, desc: description };
  const numMatch = str.replace(",", ".").match(/\d+(?:\.\d+)?/);
  if (numMatch) {
    const n = parseFloat(numMatch[0]);
    if (!isNaN(n) && n > 0) return { qty: n, desc: description };
  }
  const suffix = description && !description.toLowerCase().includes(str.toLowerCase()) ? ` (${str})` : "";
  return { qty: 1, desc: `${description}${suffix}`.trim() };
}

export function resolveBudgetTemplateConfig(opts?: BudgetOptions): BudgetSectorTemplateConfig {
  const ctxUser = getSafeUserBrandContext(opts?.userId);
  const itemsText = Array.isArray(opts?.items)
    ? opts!.items.map((i) => `${i.description || ""} ${i.category || ""} ${i.periodicity || ""}`).join(" ")
    : "";
  const hint = `${opts?.title || ""} ${opts?.company || ""} ${opts?.project || ""} ${opts?.reference || ""} ${opts?.note || ""} ${itemsText}`;
  const hasVehicleSignals = Boolean(opts?.vehicle || opts?.plate || opts?.km !== undefined);
  const sector = resolveDocumentSector({
    explicitSector: opts?.templateType,
    requestHint: hint,
    profileSector: ctxUser.sector,
    hasVehicleSignals,
  });
  return SECTOR_TEMPLATES[sector];
}

export function buildBudgetMatrix(opts?: BudgetOptions): (string | number)[][] {
  const isEn = opts?.locale === "en";
  const tpl = resolveBudgetTemplateConfig(opts);
  const ctxUser = getSafeUserBrandContext(opts?.userId);
  const colCount = tpl.columnCount;

  const company = opts?.company || ctxUser.brand || tpl.defaultCompany;
  const budgetNum = opts?.number || (tpl.sector === "taller" ? "0142" : "P-001");
  const budgetDate = opts?.date || (isEn ? "=TODAY()" : "=HOY()");
  const client = opts?.client || tpl.defaultClient;
  const phone = opts?.phone || "[Teléfono]";
  const contactRight = opts?.email ? `${phone} · ${opts.email}` : phone;

  const itemsToUse: BudgetItem[] =
    opts?.items && opts.items.length > 0
      ? opts.items
      : tpl.sampleItems.map((s) => ({
          unit: s.unit,
          description: s.description,
          unitPrice: s.unitPrice,
          total: s.unit * s.unitPrice,
          category: s.extraCol,
        }));

  const matrix: (string | number)[][] = [];
  if (tpl.sector === "taller") {
    const vehicle = opts?.vehicle || tpl.metadataLabels.defaultProject;
    const plate = opts?.plate || tpl.metadataLabels.defaultReference;
    const km = opts?.km !== undefined ? String(opts.km) : tpl.metadataLabels.defaultPaymentTerms;
    matrix.push(
      padRow([company], colCount),
      padRow(["FECHA:", budgetDate], colCount),
      padRow([`${tpl.documentTitlePrefix} ${budgetNum}`], colCount),
      padRow([], colCount),
      padRow(["CLIENTE:", client], colCount),
      padRow([tpl.metadataLabels.projectLabel, vehicle, tpl.metadataLabels.referenceLabel, plate], colCount),
      padRow([tpl.metadataLabels.extraRowLeftLabel, phone, tpl.metadataLabels.extraRowRightLabel, km], colCount)
    );
  } else {
    const projectVal = opts?.project || tpl.metadataLabels.defaultProject;
    const refVal = opts?.reference || tpl.metadataLabels.defaultReference;
    const validityVal = opts?.validity || tpl.metadataLabels.defaultValidity;
    const payVal = opts?.paymentTerms || tpl.metadataLabels.defaultPaymentTerms;
    matrix.push(
      padRow([company], colCount),
      padRow(["FECHA:", budgetDate, "REF. / Nº:", budgetNum], colCount),
      padRow([`${tpl.documentTitlePrefix} · ${budgetNum}`], colCount),
      padRow([], colCount),
      padRow(["CLIENTE:", client, "CONTACTO:", contactRight], colCount),
      padRow([tpl.metadataLabels.projectLabel, projectVal, tpl.metadataLabels.referenceLabel, refVal], colCount),
      padRow([tpl.metadataLabels.extraRowLeftLabel, validityVal, tpl.metadataLabels.extraRowRightLabel, payVal], colCount)
    );
  }

  appendExtraFieldRows(matrix, opts?.extraFields, colCount);

  matrix.push(padRow([], colCount));
  matrix.push([...tpl.tableHeaders]);

  const firstItemRow = matrix.length + 1;
  const qtyCol = tpl.qtyColIndex;
  const priceCol = tpl.priceColIndex;
  const totalCol = tpl.totalColIndex;
  const qtyL = colIdxToLetter(qtyCol);
  const priceL = colIdxToLetter(priceCol);
  const totalL = colIdxToLetter(totalCol);

  for (const item of itemsToUse) {
    const rowNum = matrix.length + 1;
    const { qty, desc } = normalizeBudgetQuantity(item.unit, item.description || "");
    const rawUnitPrice = item.unitPrice !== undefined ? parseNumericAmount(item.unitPrice) : NaN;
    const rawTotal = parseNumericAmount(item.total);
    const unitPrice =
      !isNaN(rawUnitPrice) && rawUnitPrice > 0
        ? rawUnitPrice
        : qty > 0
          ? Math.round((rawTotal / qty) * 100) / 100
          : rawTotal;

    if (colCount === 5) {
      const catOrMode = item.periodicity || item.category || "Incluido";
      if (tpl.sector === "reformas") {
        // Col 0: Capítulo/Gremio | Col 1: Descripción | Col 2: Medición | Col 3: Precio | Col 4: Total
        matrix.push([catOrMode, desc, qty, unitPrice, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
      } else {
        // Col 0: Servicio/Tratamiento | Col 1: Modalidad/Pieza/Zona | Col 2: Cant/Sesiones | Col 3: Tarifa | Col 4: Total
        matrix.push([desc, catOrMode, qty, unitPrice, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
      }
    } else {
      matrix.push([qty, desc, unitPrice, `=${qtyL}${rowNum}*${priceL}${rowNum}`]);
    }
  }

  const lastItemRow = matrix.length;
  matrix.push(padRow([], colCount));

  const effectiveIncludeIva =
    opts?.includeIva !== undefined ? Boolean(opts.includeIva) : tpl.defaultIncludeIva;
  const taxRate =
    typeof opts?.taxRate === "number" && !isNaN(opts.taxRate)
      ? Math.max(0, opts.taxRate)
      : tpl.defaultTaxRate;
  const irpfRate = typeof opts?.irpfRate === "number" && opts.irpfRate > 0 ? opts.irpfRate : 0;

  if (effectiveIncludeIva && taxRate > 0) {
    const subtotalRow = matrix.length + 1;
    const ivaRow = matrix.length + 2;
    const taxStr = String(taxRate).replace(".", isEn ? "." : ",");
    const ratioExpr = toLocaleSafePercentExpr(taxRate);

    const subRowArr = new Array(colCount).fill("");
    subRowArr[priceCol] = "Subtotal";
    subRowArr[totalCol] = isEn
      ? `=SUM(${totalL}${firstItemRow}:${totalL}${lastItemRow})`
      : `=SUMA(${totalL}${firstItemRow}:${totalL}${lastItemRow})`;
    matrix.push(subRowArr);

    const ivaRowArr = new Array(colCount).fill("");
    ivaRowArr[priceCol] = `IVA ${taxStr}%`;
    ivaRowArr[totalCol] = `=${totalL}${subtotalRow}*${ratioExpr}`;
    matrix.push(ivaRowArr);

    let irpfRow = -1;
    if (irpfRate > 0) {
      irpfRow = matrix.length + 1;
      const irpfRatioExpr = toLocaleSafePercentExpr(irpfRate);
      const irpfArr = new Array(colCount).fill("");
      irpfArr[priceCol] = `IRPF (-${irpfRate}%)`;
      irpfArr[totalCol] = `=-${totalL}${subtotalRow}*${irpfRatioExpr}`;
      matrix.push(irpfArr);
    }

    const totalRowArr = new Array(colCount).fill("");
    totalRowArr[priceCol] = "TOTAL CON IVA";
    totalRowArr[totalCol] =
      irpfRow > 0
        ? `=${totalL}${subtotalRow}+${totalL}${ivaRow}+${totalL}${irpfRow}`
        : `=${totalL}${subtotalRow}+${totalL}${ivaRow}`;
    matrix.push(totalRowArr);

    const footNote = opts?.note || tpl.defaultNote;
    if (footNote) matrix.push(padRow([footNote], colCount));
  } else {
    const note = opts?.note || tpl.defaultNote;
    const totalRowArr = new Array(colCount).fill("");
    totalRowArr[0] = note;
    totalRowArr[priceCol] = "TOTAL";
    totalRowArr[totalCol] = isEn
      ? `=SUM(${totalL}${firstItemRow}:${totalL}${lastItemRow})`
      : `=SUMA(${totalL}${firstItemRow}:${totalL}${lastItemRow})`;
    matrix.push(totalRowArr);
  }

  return matrix;
}

function mergeBudgetStateFromRows(rows: any[][], opts: BudgetOptions): BudgetOptions {
  if (!rows || rows.length === 0) return opts;
  const merged: BudgetOptions = { ...opts };
  if (!merged.company && rows[0]?.[0]) merged.company = String(rows[0][0]).trim();
  if (!merged.date && rows[1]?.[1] && !String(rows[1][1]).startsWith("=")) merged.date = String(rows[1][1]).trim();
  if (!merged.number && rows[2]?.[0]) {
    const m = String(rows[2][0]).match(/(?:PROFORMA|PRESUPUESTO(?:\s+DE\s+\S+)?|HONORARIOS)\s*[·]?\s*(.+)/i);
    if (m?.[1]) merged.number = m[1].trim();
  }

  const headerIdx = rows.findIndex((r) => {
    const c0 = String(r?.[0] || "").trim().toUpperCase();
    const last = String(r?.[Math.max(0, (r?.length || 1) - 1)] || "").trim().toUpperCase();
    return c0 === "UNIDAD" || last === "TOTAL (€)" || last === "IMPORTE (€)";
  });
  const colCount = headerIdx >= 0 && rows[headerIdx]?.length ? Math.max(4, rows[headerIdx].length) : 4;
  const isReformasInv =
    headerIdx >= 0 && String(rows[headerIdx]?.[0] || "").trim().toUpperCase().includes("CAPÍTULO");
  if (!merged.templateType && headerIdx >= 0) {
    const hLine = rows[headerIdx].map((x: any) => String(x || "")).join(" ");
    if (/MODALIDAD/i.test(hLine)) merged.templateType = "agencia_ia";
    else if (/PIEZA|TRATAMIENTO/i.test(hLine)) merged.templateType = "clinica_dental";
    else if (/CAP[IÍ]TULO/i.test(hLine)) merged.templateType = "reformas";
    else if (/INMUEBLE/i.test(hLine)) merged.templateType = "inmobiliaria";
    else if (/ÁREA|HONORARIOS/i.test(hLine)) merged.templateType = "asesoria";
  }
  const isReformasHeader =
    headerIdx >= 0 && String(rows[headerIdx]?.[0] || "").trim().toUpperCase().includes("CAPÍTULO");
  if (!merged.templateType && headerIdx >= 0) {
    const hLine = rows[headerIdx].map((x: any) => String(x || "")).join(" ");
    if (/UNIDAD/i.test(String(rows[headerIdx]?.[0] || ""))) merged.templateType = "taller";
    else if (/MODALIDAD/i.test(hLine)) merged.templateType = "agencia_ia";
    else if (/PIEZA|TRATAMIENTO/i.test(hLine)) merged.templateType = "clinica_dental";
    else if (/CAP[IÍ]TULO/i.test(hLine)) merged.templateType = "reformas";
    else if (/INMUEBLE/i.test(hLine)) merged.templateType = "inmobiliaria";
    else if (/ÁREA|HONORARIOS/i.test(hLine)) merged.templateType = "asesoria";
  }

  const metaStop = headerIdx > 4 ? headerIdx : Math.min(rows.length, 10);
  const existingExtra: SheetExtraField[] = [];
  for (let r = 4; r < metaStop; r++) {
    const l1 = String(rows[r]?.[0] || "").trim();
    const v1 = String(rows[r]?.[1] || "").trim();
    const l2 = String(rows[r]?.[2] || "").trim();
    const v2 = String(rows[r]?.[3] || "").trim();
    if (/^cliente/i.test(l1)) merged.client ||= v1;
    else if (/^veh[ií]culo/i.test(l1)) merged.vehicle ||= v1;
    else if (/^(proyecto|especialista|direcci[oó]n|inmueble|asunto)/i.test(l1)) merged.project ||= v1;
    else if (/^tel[eé]fono/i.test(l1)) merged.phone ||= v1;
    else if (/^validez/i.test(l1)) merged.validity ||= v1;
    else if (l1) existingExtra.push({ label: l1, value: v1 });

    if (/^matr[ií]cula/i.test(l2)) merged.plate ||= v2;
    else if (/^km/i.test(l2)) merged.km = merged.km ?? v2;
    else if (/^contacto/i.test(l2)) merged.phone ||= v2;
    else if (/^(alcance|n[ºo]\s*historia|plazo|operaci[oó]n|nif|referencia)/i.test(l2)) merged.reference ||= v2;
    else if (/^(forma de pago|financiaci[oó]n|hitos|condiciones)/i.test(l2)) merged.paymentTerms ||= v2;
    else if (l2) existingExtra.push({ label: l2, value: v2 });
  }
  if (opts.extraFields && opts.extraFields.length > 0) {
    const byKey = new Map<string, SheetExtraField>();
    for (const f of [...existingExtra, ...opts.extraFields]) {
      byKey.set(f.label.replace(/:$/, "").trim().toLowerCase(), f);
    }
    merged.extraFields = Array.from(byKey.values());
  } else if (existingExtra.length > 0) {
    merged.extraFields = existingExtra;
  }

  if (headerIdx >= 0) {
    if (!opts.items) {
      const parsedItems: BudgetItem[] = [];
      for (let r = headerIdx + 1; r < rows.length; r++) {
        if (rows[r]?.every((c: any) => String(c ?? "").trim() === "")) break;
        const priceColVal = rows[r]?.[colCount - 2];
        if (/^(subtotal|iva|retenci|irpf|total)/i.test(String(priceColVal || ""))) break;

        if (colCount >= 5) {
          const c0 = String(rows[r]?.[0] || "").trim();
          const c1 = String(rows[r]?.[1] || "").trim();
          const u = rows[r]?.[2];
          const unitPrice = parseNumericAmount(rows[r]?.[3]);
          const total = parseNumericAmount(rows[r]?.[4]);
          parsedItems.push({
            unit: u ?? 1,
            description: isReformasHeader ? c1 : c0,
            category: isReformasHeader ? c0 : c1,
            unitPrice: unitPrice > 0 ? unitPrice : undefined,
            total: unitPrice > 0 ? unitPrice * (parseNumericAmount(u) || 1) : total,
          });
        } else {
          const u = rows[r]?.[0];
          const desc = String(rows[r]?.[1] || "").trim();
          const unitPrice = parseNumericAmount(rows[r]?.[2]);
          const total = parseNumericAmount(rows[r]?.[3]);
          if (!desc && !u) break;
          parsedItems.push({
            unit: u ?? 1,
            description: desc,
            unitPrice: unitPrice > 0 ? unitPrice : undefined,
            total: unitPrice > 0 ? unitPrice * (parseNumericAmount(u) || 1) : total
          });
        }
      }
      if (parsedItems.length > 0) merged.items = parsedItems;
    }
    if (opts.includeIva === undefined) {
      merged.includeIva = rows.some(r => /iva\s*\d*%?/i.test(String(r?.[colCount - 2] || "")));
    }
    if (opts.taxRate === undefined) {
      for (const r of rows) {
        const mTax = String(r?.[colCount - 2] || "").match(/iva\s*(\d+(?:[.,]\d+)?)\s*%/i);
        if (mTax?.[1]) {
          merged.taxRate = parseFloat(mTax[1].replace(",", "."));
          break;
        }
      }
    }
    if (opts.irpfRate === undefined) {
      for (const r of rows) {
        const mIrpf = String(r?.[colCount - 2] || "").match(/irpf.*?(\d+(?:[.,]\d+)?)\s*%/i);
        if (mIrpf?.[1]) {
          merged.irpfRate = parseFloat(mIrpf[1].replace(",", "."));
          break;
        }
      }
    }
    if (!opts.note) {
      const noteRow = rows.find(r => /^(nota|condiciones|honorarios):/i.test(String(r?.[0] || "").trim()));
      if (noteRow?.[0]) merged.note = String(noteRow[0]).trim();
    }
  }
  return merged;
}

export const sheetsCreateBudget = async (opts: BudgetOptions) => {
  const uId = opts.userId || userContextStore.getStore()?.userId || 0;
  const fallbackTitle = opts.title || (opts.number ? `Presupuesto_${opts.number}` : "Presupuesto_Proforma");

  try {
    const target = await resolveTargetSpreadsheet(opts.spreadsheetId, fallbackTitle, uId, {
      docKind: "budget",
      clientName: opts.client,
    });
    if (target.error || !target.spreadsheetId) {
      return target.error || "❌ Error al resolver la hoja de presupuesto.";
    }
    const spreadsheetId = target.spreadsheetId;
    const title = opts.title || target.existingTitle || fallbackTitle;

    let effectiveOpts: BudgetOptions = { ...opts, userId: uId };
    if (target.isInPlaceUpdate) {
      const prevRows = target.existingRows ?? (await readExistingSheetValues(spreadsheetId, uId)).rows;
      effectiveOpts = mergeBudgetStateFromRows(prevRows, effectiveOpts);
      await clearSheetValuesAndFormatting(spreadsheetId, uId, Math.max(50, prevRows.length + 12), 8);
      await renameSpreadsheetIfNeeded(spreadsheetId, opts.title, target.existingTitle, uId);
    }

    const tpl = resolveBudgetTemplateConfig(effectiveOpts);
    const baseLocale = effectiveOpts.locale || "es";
    const writeOut = await writeStructuredMatrixWithLocaleRetry(
      spreadsheetId,
      baseLocale,
      (loc) => buildBudgetMatrix({ ...effectiveOpts, locale: loc }),
      uId,
      "la estructura y fórmulas del presupuesto"
    );
    if (writeOut.error || !writeOut.matrix) {
      return writeOut.error || "❌ Error al escribir presupuesto.";
    }

    const effectiveHasIva =
      effectiveOpts?.includeIva !== undefined ? Boolean(effectiveOpts.includeIva) : tpl.defaultIncludeIva;
    await formatBudgetSheet(spreadsheetId, writeOut.matrix, effectiveHasIva, uId, tpl);

    await dbService.saveDriveFolder(uId, "sheet:LAST_ACTIVE", `${spreadsheetId}|${title}`);
    await dbService.saveDriveFolder(uId, "sheet:LAST_BUDGET", `${spreadsheetId}|${title}`);
    await dbService.saveDriveFolder(uId, "sheet:LAST_BUDGET_AT", new Date().toISOString());

    const editLink = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
    const actionLabel = target.isInPlaceUpdate ? "Presupuesto/Proforma actualizado in-place" : "Presupuesto/Proforma creado";
    return (
      `SPREADSHEET_ID=${spreadsheetId}\n` +
      `LINK=${editLink}\n` +
      `MARKDOWN=[${title}](${editLink})\n` +
      (target.isInPlaceUpdate ? `UPDATED_IN_PLACE=true\n` : `RESPUESTA_OBLIGATORIA=[${title}](${editLink})\n`) +
      `STATUS=OK (${actionLabel} en silvania/ | Plantilla: ${tpl.label} | Cálculo automático)`
    );
  } catch (error: any) {
    return `❌ Error al crear o actualizar el presupuesto estructurado: ${error.message}`;
  }
};
