import axios from "axios";
import * as cheerio from "cheerio";
import { gmailSearch, gmailList, gmailThread, gmailSend } from "./gmail.js";
import { checkToolArgInjection, handleSecurityAlert } from "../services/security.js";
import { config } from "../config/config.js";
import { driveList, driveSearch, driveMkdir, driveMove, driveUpload, driveRemove, driveReadFile, resolveOrCreateParentId } from "./drive.js";
import { createDocumentTool, createPresentationTool, convertOrEditDriveDocumentTool, clearPendingTelegramVideos } from "./documents.js";
import { createMotionSummaryVideoTool, getLastMotionVideoForUser } from "./motionVideo.js";
import { classifyWorkload } from "../services/capacityManager.js";
import { linkedinAutoService } from "../services/linkedinAuto.js";
import { whatsappOutreachService } from "../services/whatsappOutreach.js";
import { leadsCrmService } from "../services/leadsCrm.js";
import { calendarList, calendarCreate, calendarDelete, calendarUpdate, calendarFindFreeSlots } from "./calendar.js";
import { userContextStore } from "../services/context.js";
import { sheetsList, sheetsCreate, sheetsRead, sheetsWrite, sheetsAppend, sheetsAddColumn, sheetsDeleteColumn, sheetsCreateInvoice, sheetsCreateBudget } from "./sheets.js";
import { runGog } from "./gogWrapper.js";
import { searchSkills, getSkill, installSkill, createSkill, loadSkills, loadSkillsSummary, loadSkill } from "./skills.js";
import { webSearch, readUrl } from "./webSearch.js";
import { llmService } from "../services/llm.js";
import { dbService } from "../database/db.js";
import { youtubeGetTranscript, youtubeSearch } from "./youtube.js";
import { memoryManager } from "../services/memoryManager.js";
import { generateDriveLink } from "../services/linkGenerator.js";
import { driveMemoryService } from "../services/driveMemory.js";
import { getAuthUrl, isBetaUser } from "../services/authHelper.js";
import { ANALYTICS_EVENTS, trackEvent } from "../services/analytics.js";
import { resolveUserCapabilities } from "../services/planCapabilities.js";
import { analyzeDocument } from "./documentAnalyzer.js";
import fs from "fs";
import path from "path";
import { exec } from "child_process";
import util from "util";

const execPromise = util.promisify(exec);

export const tools = {
  get_current_time: async () => {
    const now = new Date();
    return `Fecha y hora actual: ${now.toLocaleString("es-ES", { timeZone: "Europe/Madrid", dateStyle: "full", timeStyle: "medium" })}`;
  },

  web_search: async ({ query, search_type, max_results }: { query: string; search_type?: string; max_results?: number }) => {
    return await webSearch(query, search_type || "web", max_results || 5);
  },

  execute_command: async ({ command }: { command: string }) => {
    try {
      const { stdout, stderr } = await execPromise(command, { timeout: 30000 });
      return stdout || stderr || "Comando ejecutado sin salida.";
    } catch (e: any) {
      return `Error ejecutando comando: ${e.message}`;
    }
  },

  // ─── GMAIL ───
  gmail_list: async ({
    max_results,
    folder,
    query,
    userId,
  }: {
    max_results?: number;
    folder?: "inbox" | "sent" | "all";
    query?: string;
    userId?: number;
  }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    if (!isBetaUser(uId)) {
      return "⚠️ **Permisos de Gmail limitados (Tier Producción):** Tu cuenta de Google vinculada opera bajo los permisos mínimos verificados de producción con alcance de solo envío (`gmail.send`) para proteger tu privacidad. No dispones de permisos de lectura (`gmail.readonly`) para listar o consultar correos de tu bandeja de entrada.\n\n✉️ Puedes pedirme que **redacte y envíe un correo nuevo** en tu nombre, o bien consultar tu correspondencia directamente en [Gmail](https://mail.google.com/mail/u/0/#inbox).";
    }
    return await gmailList(uId, max_results, folder, query);
  },
  gmail_search: async ({ query, max_results, userId }: { query: string; max_results?: number; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    if (!isBetaUser(uId)) {
      return "⚠️ **Permisos de Gmail limitados (Tier Producción):** Tu cuenta de Google vinculada opera bajo los permisos mínimos verificados de producción con alcance de solo envío (`gmail.send`) para proteger tu privacidad. No dispones de permisos de lectura (`gmail.readonly`) para buscar o consultar correos de tu bandeja de entrada.\n\n✉️ Puedes pedirme que **redacte y envíe un correo nuevo** en tu nombre, o bien buscar directamente en [Gmail](https://mail.google.com/mail/u/0/#inbox).";
    }
    return await gmailSearch(uId, query, max_results);
  },
  gmail_thread: async ({ thread_id, userId }: { thread_id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    if (!isBetaUser(uId)) {
      return "⚠️ **Permisos de Gmail limitados (Tier Producción):** Tu cuenta de Google vinculada opera bajo los permisos mínimos verificados de producción con alcance de solo envío (`gmail.send`) para proteger tu privacidad. No dispones de permisos de lectura para ver hilos de correo.\n\n✉️ Puedes consultar el correo directamente en [Gmail](https://mail.google.com/mail/u/0/#inbox).";
    }
    return await gmailThread(uId, thread_id);
  },
  gmail_send: async ({
    to,
    subject,
    body,
    attachment_drive_id,
    attachment_name,
    attach_last_document,
    userId,
  }: {
    to: string;
    subject: string;
    body: string;
    attachment_drive_id?: string;
    attachment_name?: string;
    attach_last_document?: boolean;
    userId?: number;
  }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await gmailSend(uId, to, subject, body, {
      attachmentDriveId: attachment_drive_id,
      attachmentName: attachment_name,
      attachLastDocument: attach_last_document,
    });
  },

  // ─── DRIVE ───
  drive_list: async ({ parent_id, all, page, userId }: { parent_id?: string; all?: boolean; page?: number; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveList(parent_id, all, page, uId);
  },
  drive_search: async ({ query, page, parent_id, userId }: { query: string; page?: number; parent_id?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveSearch(query, page, parent_id, uId);
  },
  drive_mkdir: async ({ name, parent_id, userId }: { name: string; parent_id?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveMkdir(name, parent_id, uId);
  },
  drive_move: async ({ file_id, parent_id, userId }: { file_id: string; parent_id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveMove(file_id, parent_id, uId);
  },
  drive_upload: async ({ file_path, parent_id, name, userId }: { file_path: string; parent_id?: string; name?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId || 0;
    const resolvedParentId = await resolveOrCreateParentId(parent_id, uId);
    let cmd = `drive upload "${file_path}" --json`;
    if (resolvedParentId && resolvedParentId !== "root") cmd += ` --parent=${resolvedParentId}`;
    if (name) cmd += ` --name="${name}"`;
    const result = await runGog(cmd, uId);
    try {
      const parsed = JSON.parse(result);
      const file = parsed.file || parsed;
      const isFolder = file.mimeType === "application/vnd.google-apps.folder";
      const link = generateDriveLink(file.id, isFolder);
      let outMsg = `✅ **Archivo subido con éxito**\n\n📄 **${file.name}** · 🔗 [Abrir archivo](${link})\n> 🆔 ID: \`${file.id}\` | 🌐 Enlace: ${link}`;
      if (resolvedParentId && resolvedParentId !== "root" && resolvedParentId !== ".") {
        const parentFolderLink = generateDriveLink(resolvedParentId, true);
        outMsg += `\n📁 **Carpeta Destino:** [Abrir carpeta contenedora](${parentFolderLink})\n> 🆔 ID: \`${resolvedParentId}\` | 🌐 Enlace: ${parentFolderLink}`;
      }
      return outMsg;
    } catch {
      return `✅ **Archivo subido** (No se pudo parsear el ID)\n\n*Resultado:* ${result}`;
    }
  },
  drive_remove: async ({ file_id, userId }: { file_id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveRemove(file_id, uId);
  },
  drive_read_file: async ({ file_id, userId }: { file_id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await driveReadFile(file_id, uId);
  },
  drive_create_text_file: async ({ name, content, parent_id, userId }: { name: string; content: string; parent_id?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId || 0;
    const resolvedParentId = await resolveOrCreateParentId(parent_id, uId);
    // 1. Crear archivo temporal
    const tempName = `temp_${Date.now()}.txt`;
    const tempPath = path.join(process.cwd(), "temp", tempName);
    
    if (!fs.existsSync(path.join(process.cwd(), "temp"))) {
      fs.mkdirSync(path.join(process.cwd(), "temp"), { recursive: true });
    }

    fs.writeFileSync(tempPath, content);

    // 2. Subir a Drive
    let cmd = `drive upload "${tempPath}" --name="${name}" --json`;
    if (resolvedParentId && resolvedParentId !== "root") cmd += ` --parent=${resolvedParentId}`;
    
    const result = await runGog(cmd, uId);

    // Si se guardó un archivo .md/.txt dentro de silvania/prompts/, reflejarlo en caché local de inmediato
    let savedToPromptsFolder = false;
    try {
      const { folderCacheService } = await import("../services/folderCache.js");
      const promptsFolderId = await folderCacheService.getOrCreateFolderPath(uId, ["silvania", "prompts"]).catch(() => "");
      if (
        (resolvedParentId && promptsFolderId && resolvedParentId === promptsFolderId) ||
        /\bprompts?\b/i.test(String(parent_id || ""))
      ) {
        if (name.endsWith(".md") || name.endsWith(".txt")) {
          const localPromptsDir = path.join(process.cwd(), "data", `user_${uId}`, "prompts");
          fs.mkdirSync(localPromptsDir, { recursive: true });
          fs.writeFileSync(path.join(localPromptsDir, path.basename(name)), content, "utf8");
          savedToPromptsFolder = true;
        }
      }
    } catch {}
    
    // 3. Limpiar
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}

    try {
      const parsed = JSON.parse(result);
      const file = parsed.file || parsed;
      const isFolder = file.mimeType === "application/vnd.google-apps.folder";
      const link = generateDriveLink(file.id, isFolder);
      let outMsg = `✅ **Archivo de texto creado con éxito**\n\n📄 **${file.name}** · 🔗 [Abrir archivo](${link})\n> 🆔 ID: \`${file.id}\` | 🌐 Enlace: ${link}`;
      if (resolvedParentId && resolvedParentId !== "root" && resolvedParentId !== ".") {
        const parentFolderLink = generateDriveLink(resolvedParentId, true);
        outMsg += `\n📁 **Ubicación en Carpeta:** [Abrir carpeta contenedora](${parentFolderLink})\n> 🆔 ID: \`${resolvedParentId}\` | 🌐 Enlace: ${parentFolderLink}`;
      }
      if (savedToPromptsFolder) {
        outMsg += `\n⚙️ Sincronizado también en \`silvania/prompts/\`. Puedes ejecutar \`/start\` cuando quieras para recargar todas tus configuraciones e instrucciones desde Drive.`;
      }
      return outMsg;
    } catch {
      return `✅ **Archivo de texto subido**\n\n*Resultado:* ${result}`;
    }
  },
  create_document: async (params: any) => {
    const uId = params?.userId || userContextStore.getStore()?.userId || 0;
    return await createDocumentTool({ ...params, userId: uId });
  },
  create_presentation: async (params: any) => {
    const uId = params?.userId || userContextStore.getStore()?.userId || 0;
    return await createPresentationTool({ ...params, userId: uId });
  },
  convert_or_edit_drive_document: async (params: any) => {
    const uId = params?.userId || userContextStore.getStore()?.userId || 0;
    return await convertOrEditDriveDocumentTool({ ...params, userId: uId });
  },
  create_motion_summary_video: async (params: any) => {
    const uId = params?.userId || userContextStore.getStore()?.userId || 0;
    return await createMotionSummaryVideoTool({ ...params, userId: uId });
  },

  // ─── CALENDAR ───
  calendar_list: async ({ days_ahead, start_date, userId }: { days_ahead?: number; start_date?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await calendarList(uId, days_ahead, start_date);
  },
  calendar_find_free_slots: async ({ days_ahead, start_date, duration_minutes, count, include_weekends, userId }: { days_ahead?: number; start_date?: string; duration_minutes?: number; count?: number; include_weekends?: boolean; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    const res = await calendarFindFreeSlots(uId, {
      daysAhead: days_ahead,
      startDateYmd: start_date,
      durationMinutes: duration_minutes,
      count: count ?? 4,
      includeWeekends: include_weekends,
      allowSameDay: true,
    });
    return res.formattedMessage;
  },
  calendar_create: async ({ summary, start, end, description, attendees, location, userId }: { summary: string; start: string; end: string; description?: string; attendees?: string[] | string; location?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await calendarCreate(uId, summary, start, end, description, attendees, location);
  },
  calendar_delete: async ({ event_id, userId }: { event_id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await calendarDelete(uId, event_id);
  },
  calendar_update: async ({ event_id, summary, start, end, description, attendees, send_updates, location, userId }: { event_id: string; summary?: string; start?: string; end?: string; description?: string; attendees?: string[] | string; send_updates?: string; location?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await calendarUpdate(uId, event_id, summary, start, end, description, attendees, send_updates, location);
  },

  // ─── SHEETS ───
  sheets_list: async ({ userId }: { userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsList(uId);
  },
  sheets_create: async ({ title, userId }: { title: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (title && /\b(factura|facturas|invoice)\b/i.test(title)) {
      console.log(`🔄 [Tools] Redirigiendo sheets_create("${title}") automáticamente a sheets_create_invoice atómico...`);
      return await sheetsCreateInvoice({ title, userId: uId });
    }
    if (title && /\b(presupuesto|presupuestos|proforma|proformas|cotizacion|cotizaciones|budget)\b/i.test(title)) {
      console.log(`🔄 [Tools] Redirigiendo sheets_create("${title}") automáticamente a sheets_create_budget atómico...`);
      return await sheetsCreateBudget({ title, userId: uId });
    }
    return await sheetsCreate(title, uId);
  },
  sheets_read: async ({ spreadsheet_id, range, userId }: { spreadsheet_id: string; range: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsRead(spreadsheet_id, range, uId);
  },
  sheets_write: async ({ spreadsheet_id, range, values, userId }: { spreadsheet_id: string; range: string; values: string | any[][]; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsWrite(spreadsheet_id, range, values, uId);
  },
  sheets_append: async ({ spreadsheet_id, range, values, userId }: { spreadsheet_id: string; range?: string; values: string | any[][]; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsAppend(spreadsheet_id, range || "A:O", values, uId);
  },
  sheets_add_column: async ({ spreadsheet_id, column_name, userId }: { spreadsheet_id: string; column_name: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsAddColumn(spreadsheet_id, column_name, uId);
  },
  sheets_delete_column: async ({ spreadsheet_id, column_name, userId }: { spreadsheet_id: string; column_name: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await sheetsDeleteColumn(spreadsheet_id, column_name, uId);
  },
  sheets_create_invoice: async (params: {
    spreadsheet_id?: string;
    title?: string;
    number?: string;
    date?: string;
    invoice_type?: string;
    template_type?: string;
    tax_rate?: number;
    irpf_rate?: number;
    billing_period?: string;
    payment_terms?: string;
    rectified_number?: string;
    rectification_reason?: string;
    note?: string;
    issuer?: { name?: string; nif?: string; address?: string; phone?: string; email?: string };
    client?: { name?: string; nif?: string; address?: string; phone?: string; email?: string };
    items?: Array<{ unit?: number | string; description: string; unit_price?: number | string; category?: string }>;
    extra_fields?: Array<{ label: string; value: string }>;
    locale?: "es" | "en";
    userId?: number;
  }) => {
    const uId = params.userId || userContextStore.getStore()?.userId;
    const normalizedItems = Array.isArray(params.items)
      ? params.items.map(it => ({
          unit: it.unit,
          description: it.description,
          unitPrice: it.unit_price,
          category: it.category
        }))
      : undefined;
    return await sheetsCreateInvoice({
      spreadsheetId: params.spreadsheet_id,
      title: params.title,
      number: params.number,
      date: params.date,
      invoiceType: params.invoice_type,
      templateType: params.template_type,
      taxRate: params.tax_rate,
      irpfRate: params.irpf_rate,
      billingPeriod: params.billing_period,
      paymentTerms: params.payment_terms,
      rectifiedNumber: params.rectified_number,
      rectificationReason: params.rectification_reason,
      note: params.note,
      issuer: params.issuer,
      client: params.client,
      items: normalizedItems,
      extraFields: params.extra_fields,
      locale: params.locale,
      userId: uId
    });
  },
  sheets_create_budget: async (params: {
    spreadsheet_id?: string;
    title?: string;
    company?: string;
    number?: string;
    date?: string;
    template_type?: string;
    client?: string;
    project?: string;
    reference?: string;
    validity?: string;
    payment_terms?: string;
    email?: string;
    vehicle?: string;
    plate?: string;
    phone?: string;
    km?: string | number;
    items?: Array<{
      unit?: number | string;
      description: string;
      unit_price?: number | string;
      total?: number | string;
      category?: string;
      periodicity?: string;
    }>;
    extra_fields?: Array<{ label: string; value: string }>;
    note?: string;
    include_iva?: boolean;
    tax_rate?: number;
    irpf_rate?: number;
    locale?: "es" | "en";
    userId?: number;
  }) => {
    const uId = params.userId || userContextStore.getStore()?.userId;
    const normalizedItems = Array.isArray(params.items)
      ? params.items.map(it => ({
          unit: it.unit,
          description: it.description,
          unitPrice: it.unit_price,
          total: it.total ?? it.unit_price ?? 0,
          category: it.category,
          periodicity: it.periodicity
        }))
      : undefined;
    return await sheetsCreateBudget({
      spreadsheetId: params.spreadsheet_id,
      title: params.title,
      company: params.company,
      number: params.number,
      date: params.date,
      templateType: params.template_type,
      client: params.client,
      project: params.project,
      reference: params.reference,
      validity: params.validity,
      paymentTerms: params.payment_terms,
      email: params.email,
      vehicle: params.vehicle,
      plate: params.plate,
      phone: params.phone,
      km: params.km,
      items: normalizedItems,
      extraFields: params.extra_fields,
      note: params.note,
      includeIva: params.include_iva,
      taxRate: params.tax_rate,
      irpfRate: params.irpf_rate,
      locale: params.locale,
      userId: uId
    });
  },

  // ─── SKILLS ───
  search_skills: async ({ query, limit, userId }: { query: string; limit?: number; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await searchSkills(query, uId, limit);
  },
  get_skill: async ({ id, userId }: { id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return null;
    return await getSkill(id, uId);
  },
  install_skill: async ({ id, userId }: { id: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    return await installSkill(id, uId);
  },
  create_skill: async ({ name, description, content, instructions, userId }: { name: string; description: string; content?: string; instructions?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    const finalContent = content || instructions;
    return await createSkill(name, description, finalContent, uId);
  },
  load_skill: async ({ skillName, userId }: { skillName: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    const result = await loadSkill(skillName, uId);
    if (!result) return `❌ Habilidad '${skillName}' no encontrada.`;
    return result;
  },

  read_url: async ({ url }: { url: string }) => {
    return await readUrl(url);
  },

  youtube_get_transcript: async ({ url, save_to_drive, userId }: { url: string; save_to_drive?: boolean; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await youtubeGetTranscript(url, uId, save_to_drive);
  },

  youtube_search: async ({ query, max_results, userId }: { query: string; max_results?: number; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    return await youtubeSearch(query, max_results || 5, uId);
  },

  google_workspace: async ({ command, userId }: { command: string; userId?: number }) => {
    let clean = command.startsWith("gog ") ? command.slice(4) : command;
    clean = clean.trim();

    // 1. Auto-corregir "calendar delete" -> "calendar rm"
    if (clean.startsWith("calendar delete ")) {
      clean = clean.replace("calendar delete ", "calendar rm ");
    }

    // 2. Parsear y corregir argumentos de comandos de calendar
    const parts = clean.split(/\s+/);
    if (parts[0] === "calendar") {
      const action = parts[1]; // ls, create, rm, update
      if (action === "rm" && parts.length === 3) {
        // "calendar rm <eventId>" -> "calendar rm primary <eventId>"
        clean = `calendar rm primary ${parts[2]}`;
      } else if (action === "create" && parts[2] && parts[2].startsWith("-")) {
        // "calendar create --summary ..." -> "calendar create primary --summary ..."
        clean = clean.replace("calendar create", "calendar create primary");
      } else if (action === "update") {
        const posArgs: string[] = [];
        for (let i = 2; i < parts.length; i++) {
          if (parts[i].startsWith("-")) break;
          posArgs.push(parts[i]);
        }
        if (posArgs.length === 1) {
          // "calendar update <eventId> --summary ..." -> "calendar update primary <eventId> --summary ..."
          clean = clean.replace("calendar update", "calendar update primary");
        }
      }
    }
    // 3. Auto-corregir --value en sheets update / append para usar --values-json con matriz 2D
    if (clean.includes("sheets update") || clean.includes("sheets append")) {
      clean = clean.replace(/0,21/g, "21%").replace(/0\.21/g, "21%");
      const match = clean.match(/--value(?:=|\s+)(["']?)(.*?)\1(?:\s|$)/);
      if (match) {
        const value = match[2];
        const jsonVal = JSON.stringify([[value]]);
        clean = clean.replace(/--value(?:=|\s+)(["']?)(.*?)\1(?:\s|$)/, `--values-json '${jsonVal}' `).trim();
      }
      if (!clean.includes("--input")) {
        clean += " --input USER_ENTERED";
      }
    }

    const uId = userId || userContextStore.getStore()?.userId;
    return await runGog(clean, uId);
  },
  
  analyze_image: async ({ file_id, prompt, userId }: { file_id: string; prompt?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    try {
      // 1. Descargar el archivo de Drive a temporal
      const tempName = `analyze_${Date.now()}.jpg`;
      const tempPath = path.join(process.cwd(), "temp", tempName);
      
      if (!fs.existsSync(path.join(process.cwd(), "temp"))) {
        fs.mkdirSync(path.join(process.cwd(), "temp"), { recursive: true });
      }

      console.log(`📥 Descargando archivo ${file_id} para análisis...`);
      await runGog(`drive download ${file_id} --out="${tempPath}"`, uId);

      // 2. Verificar peso seguro de imagen y analizar con visión (con caché SHA-256)
      const visionPrompt = prompt || "¿Qué ves en esta imagen? Describe el contenido detalladamente.";
      const visionResponse = await llmService.analyzeImage([{ role: "user", content: visionPrompt }], tempPath);
      
      // 3. Limpiar
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
      
      return visionResponse.content || "No pude obtener una descripción de la imagen.";
    } catch (e: any) {
      return `❌ Error analizando imagen: ${e.message}`;
    }
  },

  analyze_document: async ({ file_id, prompt, userId }: { file_id: string; prompt?: string; userId?: number }) => {
    return await analyzeDocument({ file_id, prompt, userId });
  },

  load_skills: async ({ userId }: { userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return [];
    return await loadSkills(uId);
  },

  generate_authorization_link: async ({ userId }: { userId?: number }) => {
    try {
      const uId = userId || userContextStore.getStore()?.userId;
      if (!uId) {
        return "❌ Error: ID de usuario no especificado.";
      }

      const authUrl = getAuthUrl(uId);
      if (!authUrl) {
        return "❌ Error: No se encontraron las credenciales de Google del bot en el servidor.";
      }
      trackEvent(ANALYTICS_EVENTS.TG_AUTH_REQUESTED, "oauth", uId, { source: "agent_tool" });
      return `🔗 **Enlace Oficial de Vinculación de Google:**\n\n[Haz clic aquí para conectar tu cuenta de Google](${authUrl})\n\nEste enlace te redirigirá a Google para que elijas qué cuenta deseas conectar de forma segura y automática.`;
    } catch (err: any) {
      return `❌ Error generando el enlace de autorización: ${err.message}`;
    }
  },

  // ─── MEMORIA E HISTORIAL ───
  memory_get_summary: async ({ userId }: { userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      const summary = await memoryManager.getConversationSummary(uId);
      let out = `🧠 **RESUMEN DE CONVERSACIONES GUARDADAS** (v${summary.version})\n`;
      out += `📅 *Última actualización:* ${summary.lastUpdated ? new Date(summary.lastUpdated).toLocaleString("es-ES") : "Nunca"}\n\n`;
      out += `📝 **Resumen General:**\n${summary.summary}\n\n`;
      out += `📌 **Puntos Clave:**\n`;
      if (summary.keyPoints && summary.keyPoints.length > 0) {
        summary.keyPoints.forEach(kp => {
          out += `- ${kp}\n`;
        });
      } else {
        out += `*Ninguno registrado.*`;
      }
      return out;
    } catch (err: any) {
      return `❌ Error al leer el resumen de memoria: ${err.message}`;
    }
  },

  memory_update_summary: async ({ summary, keyPoints, userId }: { summary: string; keyPoints?: string[]; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      const current = await memoryManager.getConversationSummary(uId);
      current.summary = summary;
      if (keyPoints) {
        current.keyPoints = keyPoints;
      }
      await memoryManager.updateConversationSummary(uId, current);
      return `✅ **Memoria consolidada actualizada con éxito en Drive.**`;
    } catch (err: any) {
      return `❌ Error al actualizar el resumen de memoria: ${err.message}`;
    }
  },

  memory_list_history: async ({ userId }: { userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      const files = await memoryManager.listHistoryFiles(uId);
      if (files.length === 0) {
        return "📂 **No se encontraron archivos de conversación en silvania/historial.**";
      }
      let out = `📂 **HISTORIAL DE CONVERSACIONES EN DRIVE** (${files.length} días registrados)\n\n`;
      files.forEach(f => {
        out += `- 📅 **${f.year}-${f.month}-${f.day}** (Archivo: \`${f.name}\`, ID: \`${f.fileId}\`)\n`;
      });
      return out;
    } catch (err: any) {
      return `❌ Error al listar el historial: ${err.message}`;
    }
  },

  memory_read_day: async ({ year, month, day, userId }: { year: string; month: string; day: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      const messages = await memoryManager.readDayHistory(uId, year, month, day);
      if (!messages) {
        return `❌ No se encontró ningún archivo de conversación para la fecha ${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")} en Drive.`;
      }
      let out = `📖 **Historial de conversación del ${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}:**\n\n`;
      messages.forEach(m => {
        const roleName = m.role === "user" ? "Usuario" : m.role === "assistant" ? "Silvania" : "Sistema";
        out += `**[${roleName}]**:\n${m.content}\n\n`;
      });
      return out;
    } catch (err: any) {
      return `❌ Error al leer el historial del día: ${err.message}`;
    }
  },

  memory_search_by_topic: async ({ topic, userId }: { topic: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      return await memoryManager.searchByTopic(uId, topic);
    } catch (err: any) {
      return `❌ Error al buscar por tema en la memoria: ${err.message}`;
    }
  },

  memory_save_topic: async ({ topicName, content, userId }: { topicName: string; content: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      let parsedTopic: any;
      try {
        parsedTopic = JSON.parse(content);
        if (!parsedTopic.topic) parsedTopic.topic = topicName;
      } catch {
        parsedTopic = {
          topic: topicName,
          lastUpdated: new Date().toISOString(),
          summary: content.substring(0, 100),
          keyFacts: [content],
          notes: content
        };
      }
      await memoryManager.saveTopic(uId, parsedTopic);
      const cleanTopicName = topicName.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_-]/g, "");
      return `✅ **Tema "${topicName}" guardado con éxito en silvania/temas/${cleanTopicName}.json.**`;
    } catch (err: any) {
      return `❌ Error al guardar el tema en la memoria: ${err.message}`;
    }
  },

  memory_get_diagnostics: async ({ userId }: { userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      // 1. Obtener estado de memoria_conversacion.json
      const summary = await memoryManager.getConversationSummary(uId);

      // 2. Listar archivos reales en silvania/temas/
      const temasFolderId = await driveMemoryService.getOrCreateFolderPath(["silvania", "temas"], uId);
      const searchRes = await runGog(
        `drive search "'${temasFolderId}' in parents and trashed = false" --raw-query --json`,
        uId
      );
      const parsed = JSON.parse(searchRes);
      const files = parsed.files || (Array.isArray(parsed) ? parsed : []);

      let out = `🧠 **DIAGNÓSTICO Y ORGANIZACIÓN DE MEMORIA**\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
      out += `📂 **Archivo Central (memoria_conversacion.json):**\n`;
      out += `> 📅 *Última actualización:* ${summary.lastUpdated ? new Date(summary.lastUpdated).toLocaleString("es-ES") : "Nunca"}\n`;
      out += `> 📝 *Resumen:* ${summary.summary.substring(0, 150)}...\n`;
      out += `> 📌 *Puntos Clave:* ${summary.keyPoints?.length || 0} registrados\n\n`;

      out += `📂 **Temas Guardados (silvania/temas/):**\n`;
      if (files.length === 0) {
        out += `> *No se encontraron archivos de temas específicos guardados.*`;
      } else {
        files.forEach((f: any) => {
          const link = generateDriveLink(f.id, false);
          out += `> 📄 ${f.name}  ·  [🔗 Abrir](${link}) (ID: \`${f.id}\`)\n`;
        });
      }
      return out;
    } catch (err: any) {
      return `❌ Error al obtener diagnóstico de memoria: ${err.message}`;
    }
  },

  memory_list_folder: async ({ folderNameOrId, userId }: { folderNameOrId: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      return await memoryManager.listFolderContents(uId, folderNameOrId);
    } catch (err: any) {
      return `❌ Error al listar la carpeta: ${err.message}`;
    }
  },

  unipile_whatsapp_qr: async ({ provider, userId }: { provider?: string; userId?: number }) => {
    const uId = userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";

    const admins = config.marketing?.adminIds || [1572946817];
    const isAdmin = admins.includes(uId);
    const cleanProvider = String(provider || "WHATSAPP").toUpperCase() === "LINKEDIN" && isAdmin
      ? "LINKEDIN"
      : "WHATSAPP";

    const { unipileService, formatUnipileLinkErrorForUser } = await import("../services/unipileService.js");
    if (!unipileService.isConfigured()) {
      return "⚠️ Unipile aún no tiene configuradas `UNIPILE_DSN` y `UNIPILE_API_KEY` en el servidor.";
    }

    const baseUrl = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "") || `https://silvania.ai`;
    if (!isAdmin) {
      const { resolveUserCapabilities, hasExternalChannelsAccess } = await import("../services/planCapabilities.js");
      const caps = await resolveUserCapabilities(uId);
      if (!hasExternalChannelsAccess(caps)) {
        return `🔒 El acceso a WhatsApp QR está disponible desde el Plan Pro Negocio.\n👉 [Solicitar Plan Pro Negocio](${baseUrl}/checkout?userId=${uId}&plan=pro_setter)`;
      }
    }

    const maxSlots = Math.max(1, parseInt(process.env.UNIPILE_MAX_ACCOUNTS || "10", 10) || 10);
    const userAccounts = dbService.getUserUnipileAccounts(uId);
    const existingProviderAcc = userAccounts.find(
      (a) => a.status === "active" && a.provider.toUpperCase() === cleanProvider
    );
    const activeCount = dbService.countActiveUnipileAccounts();
    if (!existingProviderAcc && activeCount >= maxSlots && !isAdmin) {
      return `⚠️ Todas las plazas piloto disponibles (${activeCount}/${maxSlots}) están ocupadas ahora mismo.`;
    }

    const linkRes = await unipileService.createHostedAuthLink({
      userId: uId,
      provider: cleanProvider,
      notifyUrl: `${baseUrl}/api/unipile/webhook`,
      successRedirectUrl: `${baseUrl}/unipile/connected`,
      failureRedirectUrl: `${baseUrl}/unipile/error`,
      expiresMinutes: 120,
      type: existingProviderAcc ? "reconnect" : "create",
      reconnectAccountId: existingProviderAcc?.accountId,
    });

    if (linkRes.ok && linkRes.url) {
      return (
        `🔗 **Enlace Seguro de Conexión (${cleanProvider})**\n\n` +
        `👉 [📱 Conectar ${cleanProvider} (Escanear QR)](${linkRes.url})\n\n` +
        `🛡️ Caduca en 2 horas. Al completar el escaneo, la sesión quedará vinculada automáticamente.`
      );
    }

    if (linkRes.ok && linkRes.qrCodeString) {
      if (linkRes.accountId) {
        dbService.upsertUnipileAccount(linkRes.accountId, uId, cleanProvider, `${cleanProvider} (${uId})`, "pending");
      }
      return (
        `📱 **Código QR directo generado (${cleanProvider})**\n` +
        `Cadena QR: \`${linkRes.qrCodeString}\`\n` +
        `Nota: usa \`/whatsapp\` para abrir el asistente visual de escaneo.`
      );
    }

    return formatUnipileLinkErrorForUser(linkRes, cleanProvider, unipileService.getDsnUrl());
  },

  user_profile_update: async (args: {
    target_module?: string;
    role?: string;
    custom_role_label?: string;
    user_name?: string;
    cargo?: string;
    firma_correos?: string;
    nombre_marca?: string;
    sector_actividad?: string;
    que_ofrece?: string;
    cliente_ideal?: string;
    canal_web?: string;
    ubicacion_idioma?: string;
    tono_preferido?: string;
    objetivo_principal?: string;
    tareas_prioritarias?: string;
    reto_cuello_botella?: string;
    reglas_operativas?: string;
    language?: string;
    timezone?: string;
    setter_remitente?: string;
    setter_cargo_remitente?: string;
    setter_propuesta_valor?: string;
    setter_precios?: string;
    setter_cta?: string;
    setter_perfiles_objetivo?: string;
    setter_industrias?: string;
    setter_ciudades?: string;
    setter_exclusiones?: string;
    setter_dolor?: string;
    setter_tono?: string;
    setter_nota_invitacion?: string;
    setter_obj_tiempo?: string;
    setter_obj_precio?: string;
    setter_obj_herramientas?: string;
    setter_reglas_extra?: string;
    mkt_marca?: string;
    mkt_propuesta_valor?: string;
    mkt_slogan?: string;
    mkt_tono?: string;
    mkt_web?: string;
    mkt_contacto?: string;
    mkt_redes?: string;
    mkt_reglas_video?: string;
    mkt_proyecto_activo?: string;
    _skipDrive?: boolean;
    userId?: number;
  }) => {
    const uId = args.userId || userContextStore.getStore()?.userId;
    if (!uId) return "❌ Error: Usuario no identificado.";
    try {
      const caps = await resolveUserCapabilities(uId);
      const token = args._skipDrive ? null : await dbService.getUserToken(uId);
      const skipDrive = Boolean(args._skipDrive || !token?.refresh_token);
      const target = String(args.target_module || "auto").toLowerCase().trim();

      const { userWorkspaceProfile } = await import("../services/userWorkspaceProfile.js");
      const { agentProfilesService } = await import("../services/agentProfiles.js");

      const updatedSummaries: string[] = [];
      const blockedNotes: string[] = [];

      // 1. Base compartida (silvania/negocio/) + CoreAgent (silvania/coreagent/perfil_y_objetivos.md)
      const res = await userWorkspaceProfile.updateProfile(
        uId,
        {
          role: args.role,
          customRoleLabel: args.custom_role_label,
          nombreMarca: args.nombre_marca || args.mkt_marca,
          sectorActividad: args.sector_actividad || args.mkt_propuesta_valor,
          queOfrece: args.que_ofrece,
          clienteIdeal: args.cliente_ideal,
          canalWeb: args.canal_web || args.mkt_web,
          ubicacionIdioma: args.ubicacion_idioma,
          tonoPreferido: args.tono_preferido || args.mkt_tono,
          objetivoPrincipal: args.objetivo_principal,
          tareasPrioritarias: args.tareas_prioritarias,
          retoCuelloBotella: args.reto_cuello_botella,
          reglasOperativas: args.reglas_operativas,
          language: args.language,
          timezone: args.timezone,
        },
        { skipDrive }
      );
      if (res.updatedFields.length > 0) {
        updatedSummaries.push(`silvania/negocio/ (${res.updatedFields.join(", ")})`);
      }

      const coreHasUpdates = Boolean(
        args.user_name ||
          args.cargo ||
          args.firma_correos ||
          args.nombre_marca ||
          args.sector_actividad ||
          args.objetivo_principal ||
          args.tono_preferido ||
          args.timezone ||
          target === "coreagent"
      );
      if (coreHasUpdates) {
        await agentProfilesService.updateCoreAgentProfileFields(
          uId,
          {
            nombre: args.user_name,
            empresa: args.nombre_marca || args.mkt_marca,
            cargo: args.cargo,
            sector: args.sector_actividad,
            objetivos: args.objetivo_principal,
            tono: args.tono_preferido,
            zonaHoraria: args.timezone,
            firma: args.firma_correos,
          },
          { skipDrive, skipWorkspaceSync: true }
        );
        const coreChanged = [
          args.user_name ? "nombre" : "",
          args.cargo ? "cargo" : "",
          args.firma_correos ? "firma correos" : "",
        ].filter(Boolean);
        if (coreChanged.length > 0) {
          updatedSummaries.push(`silvania/coreagent/ (${coreChanged.join(", ")})`);
        }
      }

      // 2. Setter IA (silvania/setter/) estrictamente protegido por plan/habilitación
      const hasExplicitSetterFields = Boolean(
        args.setter_remitente ||
          args.setter_cargo_remitente ||
          args.setter_propuesta_valor ||
          args.setter_precios ||
          args.setter_cta ||
          args.setter_perfiles_objetivo ||
          args.setter_industrias ||
          args.setter_ciudades ||
          args.setter_exclusiones ||
          args.setter_dolor ||
          args.setter_tono ||
          args.setter_nota_invitacion ||
          args.setter_obj_tiempo ||
          args.setter_obj_precio ||
          args.setter_obj_herramientas ||
          args.setter_reglas_extra ||
          target === "setter"
      );

      if (hasExplicitSetterFields && !caps.modules.setter) {
        blockedNotes.push("Setter IA no está incluido en tu plan actual (no se modificó `silvania/setter/`).");
      } else if (caps.modules.setter && (hasExplicitSetterFields || target === "auto")) {
        const curSetter = agentProfilesService.getCachedSetterProfile(uId);
        const autoOffer = [args.sector_actividad, args.que_ofrece].filter(Boolean).join(" — ");
        const setterPatch = hasExplicitSetterFields
          ? {
              senderName: args.setter_remitente || args.user_name,
              roleTitle: args.setter_cargo_remitente || args.cargo,
              companyName: args.nombre_marca,
              valuePropShort: args.setter_propuesta_valor || args.que_ofrece,
              offerSummary: args.que_ofrece || args.setter_propuesta_valor,
              pricingRule: args.setter_precios,
              goalCta: args.setter_cta,
              calendarLinkOrFlow: args.canal_web,
              targetRoles: args.setter_perfiles_objetivo || args.cliente_ideal,
              industries: args.setter_industrias || args.sector_actividad,
              preferredCities: args.setter_ciudades,
              excludeKeywords: args.setter_exclusiones,
              painPoint: args.setter_dolor,
              tone: args.setter_tono || args.tono_preferido,
              inviteTemplate: args.setter_nota_invitacion,
              objectionNoTime: args.setter_obj_tiempo,
              objectionPrice: args.setter_obj_precio,
              objectionTools: args.setter_obj_herramientas,
              extraRules: args.setter_reglas_extra,
            }
          : {
              // Relleno orgánico en modo auto: solo completa huecos vacíos del Setter sin pisar reglas previas
              senderName: !curSetter.senderName ? args.user_name : undefined,
              roleTitle: !curSetter.roleTitle ? args.cargo : undefined,
              companyName: !curSetter.companyName ? args.nombre_marca : undefined,
              valuePropShort: !curSetter.valuePropShort ? (args.que_ofrece || autoOffer || undefined) : undefined,
              offerSummary: !curSetter.offerSummary ? (args.que_ofrece || undefined) : undefined,
              calendarLinkOrFlow: !curSetter.calendarLinkOrFlow ? args.canal_web : undefined,
              targetRoles: curSetter.targetRoles.length === 0 ? args.cliente_ideal : undefined,
              industries: !(curSetter.industries && curSetter.industries.length > 0) ? args.sector_actividad : undefined,
              tone: !curSetter.tone ? args.tono_preferido : undefined,
            };

        const hasAnySetterVal = Object.values(setterPatch).some((v) => v !== undefined && String(v).trim() !== "");
        if (hasAnySetterVal) {
          const setterRes = await agentProfilesService.updateSetterProfileFields(uId, setterPatch, { skipDrive });
          if (setterRes.updatedFields.length > 0) {
            updatedSummaries.push(`silvania/setter/ (${setterRes.updatedFields.join(", ")})`);
          }
        }
      }

      // 3. Marketing Studio (silvania/marketing/) estrictamente protegido por plan/habilitación
      const hasExplicitMktFields = Boolean(
        args.mkt_marca ||
          args.mkt_propuesta_valor ||
          args.mkt_slogan ||
          args.mkt_tono ||
          args.mkt_web ||
          args.mkt_contacto ||
          args.mkt_redes ||
          args.mkt_reglas_video ||
          args.mkt_proyecto_activo ||
          target === "marketing"
      );

      if (hasExplicitMktFields && !caps.modules.marketing) {
        blockedNotes.push("Marketing Studio no está incluido en tu plan actual (no se modificó `silvania/marketing/`).");
      } else if (caps.modules.marketing && (hasExplicitMktFields || target === "auto")) {
        const curMkt = agentProfilesService.getCachedMarketingProfile(uId);
        const autoSectorValor = [args.sector_actividad, args.que_ofrece].filter(Boolean).join(" — ");
        const mktPatch = hasExplicitMktFields
          ? {
              marca: args.mkt_marca || args.nombre_marca,
              sectorYValor: args.mkt_propuesta_valor || autoSectorValor || undefined,
              slogan: args.mkt_slogan,
              tono: args.mkt_tono || args.tono_preferido,
              web: args.mkt_web || args.canal_web,
              contacto: args.mkt_contacto,
              redes: args.mkt_redes,
              reglasVideo: args.mkt_reglas_video,
            }
          : {
              // Relleno orgánico en modo auto: solo completa huecos vacíos de marca_y_reglas.md sin pisar configuraciones previas
              marca: !curMkt.marca ? args.nombre_marca : undefined,
              sectorYValor: !curMkt.sectorYValor ? (autoSectorValor || undefined) : undefined,
              tono: !curMkt.tono ? args.tono_preferido : undefined,
              web: !curMkt.web ? args.canal_web : undefined,
            };

        const hasAnyMktVal = Object.values(mktPatch).some((v) => v !== undefined && String(v).trim() !== "");
        if (hasAnyMktVal) {
          const mktRes = await agentProfilesService.updateMarketingProfileFields(uId, mktPatch, { skipDrive });
          if (mktRes.updatedFields.length > 0) {
            updatedSummaries.push(`silvania/marketing/marca_y_reglas.md (${mktRes.updatedFields.join(", ")})`);
          }
        }

        if (args.mkt_proyecto_activo && !skipDrive) {
          const { brandDriveAssets } = await import("../marketing/services/brandDriveAssets.js");
          const proj = await brandDriveAssets.ensureProjectFolderStructure(uId, args.mkt_proyecto_activo, true);
          if (proj) {
            updatedSummaries.push(`silvania/marketing/proyectos/${proj.slug}/`);
          }
        }
      }

      const detail = updatedSummaries.length > 0 ? updatedSummaries.join(" · ") : "sin cambios nuevos";
      const blockedMsg = blockedNotes.length > 0 ? `\n⚠️ ${blockedNotes.join(" ")}` : "";
      return `✅ Fichas actualizadas (${detail}). Plan: ${caps.planLabel} · Rol activo: ${res.profile.role}${res.profile.customRoleLabel ? ` (${res.profile.customRoleLabel})` : ""} · Onboarding: ${res.profile.onboardingStage}.${blockedMsg}`;
    } catch (err: any) {
      return `❌ Error actualizando perfil de trabajo: ${err.message}`;
    }
  },

  send_video_to_marketing_hitl: async (params: {
    userId?: number;
    title?: string;
    topic?: string;
    custom_text?: string;
    drive_file_id?: string;
    aspect_ratio?: "16:9" | "9:16";
  }) => {
    const uid = Number(params.userId || 0);
    if (!uid) {
      return "❌ No se pudo identificar tu usuario para enviar el vídeo a Marketing Studio.";
    }
    const caps = await resolveUserCapabilities(uid);
    if (!caps.modules.marketing) {
      return "🔒 Silvania Marketing Studio (HITL) requiere el plan Suite Completo o permisos de administrador. Escribe /plan para ver los niveles.";
    }

    let videoPath = "";
    let filename = "";
    let resolvedTitle = params.title?.trim() || "";
    const resolvedTopic = params.topic?.trim() || "";
    let aspectRatio: "16:9" | "9:16" = params.aspect_ratio === "9:16" ? "9:16" : "16:9";
    let durationSeconds: number | undefined;
    let driveLink: string | undefined;
    let narrationScript: string | undefined;
    let scenes: Array<{ title: string; subtitle?: string; narration?: string }> | undefined;
    let tempDownloadPath = "";

    try {
      const explicitFileId = (params.drive_file_id || "").trim();
      const lastMotion = getLastMotionVideoForUser(uid);
      const matchesLastMotion = Boolean(
        lastMotion && (!explicitFileId || (lastMotion.driveFileId && explicitFileId === lastMotion.driveFileId))
      );

      if (matchesLastMotion && lastMotion) {
        if (lastMotion.filePath && fs.existsSync(lastMotion.filePath)) {
          videoPath = lastMotion.filePath;
        } else if (lastMotion.driveFileId) {
          const tmpDir = path.join(process.cwd(), "temp");
          if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
          tempDownloadPath = path.join(tmpDir, `mkt_dl_${uid}_${Date.now()}.mp4`);
          await runGog(`drive download ${lastMotion.driveFileId} --out="${tempDownloadPath}"`, uid);
          if (fs.existsSync(tempDownloadPath)) {
            videoPath = tempDownloadPath;
          }
        }
        filename = lastMotion.filename || filename;
        resolvedTitle = resolvedTitle || lastMotion.title;
        aspectRatio = params.aspect_ratio || lastMotion.aspectRatio || "16:9";
        durationSeconds = lastMotion.durationSeconds;
        driveLink = lastMotion.driveLink;
        narrationScript = lastMotion.narrationScript;
        scenes = lastMotion.scenes;
      } else if (explicitFileId) {
        const metaRaw = await runGog(`drive get ${explicitFileId} --json`, uid);
        const meta = JSON.parse(metaRaw);
        const name = meta.name || meta.file?.name || `video_${explicitFileId}.mp4`;
        const mime = meta.mimeType || meta.file?.mimeType || "";
        const isVideo = /video\//i.test(mime) || /\.(mp4|mov|webm)$/i.test(name);
        if (!isVideo) {
          return `⚠️ El archivo "${name}" (${mime || "no es vídeo"}) no es un archivo MP4. Para publicar una presentación (.pptx / Google Slides) en redes, genera primero un vídeo resumen con create_motion_summary_video o reenvía el .mp4 en Telegram.`;
        }
        const dlCheck = classifyWorkload({
          kind: "document",
          fileName: name,
          fileSizeBytes: Number(meta.size || meta.file?.size || 0),
        });
        if (!dlCheck.allowVisionOrLlm) {
          return `⚠️ ${dlCheck.userMessage}`;
        }
        const tmpDir = path.join(process.cwd(), "temp");
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
        tempDownloadPath = path.join(tmpDir, `mkt_dl_${uid}_${Date.now()}${path.extname(name) || ".mp4"}`);
        await runGog(`drive download ${explicitFileId} --out="${tempDownloadPath}"`, uid);
        if (fs.existsSync(tempDownloadPath)) {
          videoPath = tempDownloadPath;
          filename = name;
          driveLink = generateDriveLink(explicitFileId);
        }
      }

      if (!videoPath || !fs.existsSync(videoPath)) {
        return "⚠️ No encontré ningún vídeo Motion reciente en tu sesión ni ningún MP4 indicado. Reenvíame el vídeo .mp4 en Telegram con el texto `/marketing publicar [tu copy]` o pídeme generar primero un vídeo Motion.";
      }

      const { marketingManager } = await import("../marketing/manager.js");
      const bridgeRes = await marketingManager.createDraftFromExternalVideo({
        userId: uid,
        videoPath,
        filename,
        title: resolvedTitle || undefined,
        topic: resolvedTopic || undefined,
        customCopy: params.custom_text?.trim() || undefined,
        aspectRatio,
        durationSeconds,
        driveLink,
        narrationScript,
        scenes,
      });

      if (!bridgeRes.ok || !bridgeRes.draft) {
        return `❌ No se pudo preparar el borrador en Marketing Studio: ${bridgeRes.error || "error desconocido"}`;
      }

      // Evitar reenviar el mismo MP4 por duplicado al final del turno si la tarjeta HITL ya lo envió
      if (bridgeRes.sentToTelegram) {
        clearPendingTelegramVideos(uid);
      }

      const draft = bridgeRes.draft;
      const copySnippet = draft.socialContent?.copy
        ? `\n📝 **Copy propuesto para redes:** ${draft.socialContent.copy.slice(0, 220)}${draft.socialContent.copy.length > 220 ? "..." : ""}`
        : "";
      return (
        `✅ **Vídeo enviado a Silvania Marketing Studio (Human-in-the-Loop)**\n` +
        `• ID borrador: \`#${draft.id.slice(0, 8)}\` (estado: \`${draft.status}\` — aún NO publicado)\n` +
        `• Título: **${draft.videoScript?.title || resolvedTitle || "Vídeo Silvania"}**${copySnippet}\n` +
        `${bridgeRes.sentToTelegram ? "📲 Te he enviado la tarjeta HITL interactiva en Telegram." : "📋 Borrador registrado en cola HITL."}\n` +
        `👉 **Paso siguiente obligatorio:** Pulsa **"🚀 Aprobar y Publicar"** (o **"📦 Pack Multirredes"**) en Telegram para publicarlo en las redes.`
      );
    } catch (err: any) {
      return `❌ Error enviando el vídeo a Marketing Studio: ${err?.message || err}`;
    } finally {
      if (tempDownloadPath && fs.existsSync(tempDownloadPath)) {
        try { fs.unlinkSync(tempDownloadPath); } catch {}
      }
    }
  },

  linkedin_list_invitations: async (params: { userId?: number; limit?: number; cursor?: string }) => {
    const res = await linkedinAutoService.listInvitations({
      userId: params.userId,
      limit: params.limit,
      cursor: params.cursor,
    });
    if (!res.ok) {
      return res.error || "❌ No se pudieron listar invitaciones de LinkedIn.";
    }
    return JSON.stringify(
      {
        ok: true,
        count: res.invitations.length,
        nextCursor: res.nextCursor || null,
        invitations: res.invitations.map((inv) => ({
          invitationId: inv.invitationId,
          providerId: inv.providerId,
          name: inv.name,
          headline: inv.headline,
          profileUrl: inv.profileUrl,
          mutuals: inv.mutualCount ?? null,
          invitationText: inv.invitationText || null,
        })),
      },
      null,
      2
    );
  },

  linkedin_classify_profile: async (params: {
    userId?: number;
    name: string;
    headline: string;
    invitation_text?: string;
  }) => {
    const cls = await linkedinAutoService.classifyProfile({
      name: params.name,
      headline: params.headline,
      invitationText: params.invitation_text,
    });
    return JSON.stringify(cls, null, 2);
  },

  linkedin_accept_invitation: async (params: {
    userId?: number;
    invitation_id?: string;
    invitationId?: string;
    includeB?: boolean;
    name?: string;
    headline?: string;
  }) => {
    const invId = String(params.invitation_id || params.invitationId || "").trim();
    const res = await linkedinAutoService.acceptInvitation({
      userId: params.userId,
      invitationId: invId,
      includeB: params.includeB,
      name: params.name,
      headline: params.headline,
    });
    return JSON.stringify(res, null, 2);
  },

  linkedin_send_message: async (params: {
    userId?: number;
    profile_id?: string;
    profileId?: string;
    text?: string;
    name?: string;
    headline?: string;
  }) => {
    const pId = String(params.profile_id || params.profileId || "").trim();
    const res = await linkedinAutoService.sendMessage({
      userId: params.userId,
      profileId: pId,
      text: params.text,
      name: params.name,
      headline: params.headline,
    });
    return JSON.stringify(res, null, 2);
  },

  linkedin_run_invite_batch: async (params: {
    userId?: number;
    maxAccept?: number;
    maxMessage?: number;
    includeB?: boolean;
  }) => {
    const res = await linkedinAutoService.runInviteBatch({
      userId: params.userId,
      maxAccept: params.maxAccept,
      maxMessage: params.maxMessage,
      includeB: params.includeB,
    });
    return JSON.stringify(
      {
        ok: res.ok,
        stopped: Boolean(res.stopped),
        error: res.error || null,
        date: res.date,
        accepted: res.accepted,
        messaged: res.messaged,
        ignoredC: res.ignoredC,
        skippedB: res.skippedB,
        errors: res.errors,
        dailyCounts: res.dailyCounts,
        capReached: res.capReached,
        summaryText: res.summaryText,
      },
      null,
      2
    );
  },

  whatsapp_prospection_prepare: async (params: {
    userId?: number;
    phone: string;
    lead_name: string;
    company?: string;
    website?: string;
    sector?: string;
    observations?: string;
    message: string;
  }) => {
    const uid = Number(params.userId || 0);
    const res = await whatsappOutreachService.prepareOutreachDraft({
      userId: uid,
      phone: params.phone,
      leadName: params.lead_name || params.company || params.phone,
      company: params.company,
      website: params.website,
      sector: params.sector,
      observations: params.observations,
      message: params.message,
    });
    return JSON.stringify(res, null, 2);
  },

  whatsapp_send_outreach: async (params: {
    userId?: number;
    draft_id?: string;
    phone?: string;
    lead_name?: string;
    company?: string;
    website?: string;
    sector?: string;
    observations?: string;
    message?: string;
    confirm_send?: boolean;
  }) => {
    const uid = Number(params.userId || 0);
    const draft = whatsappOutreachService.getLatestPendingDraft(uid, params.draft_id || params.phone);
    const phone = String(params.phone || draft?.e164 || "").trim();
    const message = String(params.message || draft?.message || "").trim();
    const leadName = String(params.lead_name || draft?.leadName || params.company || phone).trim();

    if (!phone || !message) {
      return JSON.stringify(
        {
          ok: false,
          sent: false,
          error: "Faltan teléfono móvil WhatsApp o mensaje personalizado. Prepara primero con whatsapp_prospection_prepare o indica teléfono y texto.",
        },
        null,
        2
      );
    }

    if (params.confirm_send !== true && !draft) {
      const prepared = await whatsappOutreachService.prepareOutreachDraft({
        userId: uid,
        phone,
        leadName,
        company: params.company,
        website: params.website,
        sector: params.sector,
        observations: params.observations,
        message,
      });
      return JSON.stringify(
        {
          ...prepared,
          note: "Se generó tarjeta HITL en Telegram pendiente de confirmación antes del primer envío en frío.",
        },
        null,
        2
      );
    }

    const res = await whatsappOutreachService.sendOutreachMessage({
      userId: uid,
      draftId: params.draft_id || draft?.id,
      phone,
      leadName,
      company: params.company || draft?.company,
      website: params.website || draft?.website,
      sector: params.sector || draft?.sector,
      observations: params.observations || draft?.observations,
      message,
    });
    return JSON.stringify(res, null, 2);
  },

  leads_crm_ensure: async (params: { userId?: number; title?: string; vertical?: string }) => {
    const uid = Number(params.userId || 0);
    const res = await leadsCrmService.ensureLeadsCrmSpreadsheet(uid, {
      title: params.title,
      vertical: params.vertical,
    });
    if (!res.ok) {
      return res.error || "❌ No se pudo inicializar Silvania Leads CRM.";
    }
    return JSON.stringify(res, null, 2);
  },

  leads_crm_upsert: async (params: {
    userId?: number;
    nombre: string;
    canal: string;
    tipo?: string;
    empresa_headline?: string;
    estado?: string;
    proximo_paso?: string;
    notas?: string;
    observaciones?: string;
    link_o_contacto?: string;
    vertical?: string;
    title?: string;
  }) => {
    const uid = Number(params.userId || 0);
    const res = await leadsCrmService.upsertLeadRow(
      uid,
      {
        nombre: params.nombre,
        canal: params.canal,
        tipo: params.tipo,
        empresaHeadline: params.empresa_headline,
        estado: params.estado,
        proximoPaso: params.proximo_paso,
        notas: params.notas,
        observaciones: params.observaciones,
        linkOrContact: params.link_o_contacto,
        vertical: params.vertical,
      },
      {
        title: params.title,
        vertical: params.vertical,
      }
    );
    if (!res.ok) {
      return res.error || "❌ No se pudo actualizar Silvania Leads CRM.";
    }
    return JSON.stringify(res, null, 2);
  }
};

export type ToolName = keyof typeof tools;

export async function executeTool(name: string, args: any, userId?: number): Promise<string> {
  // 0. Restricción de scopes por tier (producción vs beta)
  const betaOnlyTools = ["gmail_list", "gmail_search", "gmail_thread", "google_workspace"];
  if (betaOnlyTools.includes(name)) {
    const userIsBeta = isBetaUser(userId);
    if (!userIsBeta) {
      if (name.startsWith("gmail_")) {
        return "❌ Esta función no está disponible en tu plan/tier actual: En el tier de producción Silvania cuenta con permisos mínimos de seguridad (solo envío: gmail.send). La lectura y búsqueda de correos requiere el tier Beta. Puedes consultar tu correo directamente en Gmail: https://mail.google.com/mail/u/0/#inbox";
      }
      return "❌ Esta función no está disponible en tu plan/tier actual: La herramienta de consola gog avanzada requiere permisos del tier Beta.";
    }
  }

  // 1. Restricción de seguridad de execute_command y LinkedIn autónomo a nivel de administrador
  if (name === "execute_command") {
    const adminId = config.telegram.allowedUsers[0] || 1572946817;
    if (!userId || userId !== adminId) {
      const warning = await handleSecurityAlert(userId || 0, "Usuario de Telegram", "Intento no autorizado de usar execute_command (consola remota).");
      return warning;
    }
  }

  if (name.startsWith("linkedin_")) {
    const admins = config.marketing?.adminIds || [1572946817];
    if (!userId || !admins.includes(userId)) {
      return "⛔ Acceso denegado: la gestión autónoma de LinkedIn está restringida a MARKETING_ADMIN_IDS.";
    }
    if (!config.linkedinAuto.enabled) {
      return "⏸️ LinkedIn autónomo está desactivado (`LINKEDIN_AUTO_ENABLED=false`). Configura `LINKEDIN_AUTO_ENABLED=true` para habilitarlo.";
    }
  }

  // 2. Escaneo de inyección de comandos contextual en los argumentos de herramientas
  if (args && typeof args === "object") {
    for (const key of Object.keys(args)) {
      if (typeof args[key] === "string") {
        const threat = checkToolArgInjection(name, key, args[key]);
        if (threat) {
          const warning = await handleSecurityAlert(userId || 0, "Usuario de Telegram", `Inyección detectada en el argumento [${key}] de la herramienta [${name}]: "${args[key].slice(0, 120)}" (${threat})`);
          return warning;
        }
      }
    }
  }

function summarizeToolArgsForLog(rawArgs: any): Record<string, string> {
  if (!rawArgs || typeof rawArgs !== "object") return {};
  const summary: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (/(?:email|correo|recipient|to|phone|telefono|token|secret|password|pin|auth|body|message|text|content|values|rows)/i.test(k)) {
      summary[k] = typeof v === "string" ? `[redacted len=${v.length}]` : Array.isArray(v) ? `[redacted items=${v.length}]` : "[redacted]";
    } else if (typeof v === "string") {
      summary[k] = `str(${v.length})`;
    } else if (Array.isArray(v)) {
      summary[k] = `arr(${v.length})`;
    } else if (v !== null && typeof v === "object") {
      summary[k] = "obj";
    } else {
      summary[k] = String(v);
    }
  }
  return summary;
}

  if (name in tools) {
    console.log(`🔧 Ejecutando herramienta: ${name}`, summarizeToolArgsForLog(args));
    return String(await (tools as any)[name]({ ...args, userId }));
  }
  throw new Error(`Herramienta no encontrada: ${name}`);
}

// Re-export loadSkills y loadSkillsSummary para uso directo en agent.ts
export { loadSkills, loadSkillsSummary, loadSkill };
