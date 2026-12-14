import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { google } from "googleapis";
import { getGoogleAuthForUser } from "./googleAuth.js";
import { resolveOrCreateParentId } from "./drive.js";
import { generateDriveLink } from "../services/linkGenerator.js";
import { dbService } from "../database/db.js";
import { CAPACITY_LIMITS, classifyWorkload, inspectPdfBufferQuick } from "../services/capacityManager.js";
import { userContextStore } from "../services/context.js";

export interface DocumentTable {
  headers: string[];
  rows: string[][];
}

export interface DocumentSection {
  heading?: string;
  body?: string;
  bullets?: string[];
  table?: DocumentTable;
}

export interface CreateDocumentParams {
  title: string;
  subtitle?: string;
  format?: "pdf" | "gdoc" | "docx" | "md";
  sections?: DocumentSection[];
  content?: string;
  filename?: string;
  parent_id?: string;
  send_telegram?: boolean;
  userId?: number;
}

export interface SlideMetric {
  label: string;
  value: string;
}

export interface PresentationSlideInput {
  title: string;
  subtitle?: string;
  bullets?: string[];
  metrics?: SlideMetric[];
  table?: DocumentTable;
  notes?: string;
  layout?: "bullets" | "two_column" | "metrics" | "closing";
}

export interface CreatePresentationParams {
  title: string;
  subtitle?: string;
  slides: PresentationSlideInput[];
  theme?: "dark_executive" | "clean_light";
  also_google_slides?: boolean;
  filename?: string;
  parent_id?: string;
  send_telegram?: boolean;
  userId?: number;
}

export interface DocumentReplacementRule {
  find: string;
  replace: string;
  case_sensitive?: boolean;
}

export interface ConvertOrEditDocumentParams {
  file_id: string;
  output_format?: "gdoc" | "pdf" | "docx" | "md";
  replacements?: DocumentReplacementRule[];
  append_text?: string;
  new_title?: string;
  parent_id?: string;
  send_telegram?: boolean;
  userId?: number;
}

export interface PendingTelegramDocument {
  filePath: string;
  filename: string;
  caption?: string;
  kind?: "document" | "video";
  channel?: "telegram" | "whatsapp";
  createdAt: number;
}

export const MAX_SOURCE_DOCUMENT_BYTES = CAPACITY_LIMITS.MAX_DOCUMENT_BYTES;
export const MAX_EXTRACTED_CHARS = CAPACITY_LIMITS.MAX_EXTRACTED_CHARS;
export const MAX_SECTIONS = 45;
export const MAX_TABLE_ROWS = 60;
export const MAX_SLIDES = 25;
const TEMP_DOC_TTL_MS = 10 * 60 * 1000;

const pendingTelegramDocsByUser = new Map<number, PendingTelegramDocument[]>();

function pruneStalePendingTelegramDocuments(): void {
  const cutoff = Date.now() - TEMP_DOC_TTL_MS;
  for (const [uid, items] of pendingTelegramDocsByUser.entries()) {
    const keep: PendingTelegramDocument[] = [];
    for (const item of items) {
      if (item.createdAt < cutoff) {
        try {
          if (fs.existsSync(item.filePath)) fs.unlinkSync(item.filePath);
        } catch {}
      } else {
        keep.push(item);
      }
    }
    if (keep.length > 0) pendingTelegramDocsByUser.set(uid, keep);
    else pendingTelegramDocsByUser.delete(uid);
  }
}

export function queuePendingTelegramDocument(
  userId: number,
  filePath: string,
  filename: string,
  caption?: string,
  kind: "document" | "video" = "document"
): void {
  if (!userId || !filePath) return;
  pruneStalePendingTelegramDocuments();
  const activeChannel: "telegram" | "whatsapp" =
    userContextStore.getStore()?.channel === "whatsapp" ? "whatsapp" : "telegram";
  const list = pendingTelegramDocsByUser.get(userId) || [];
  list.push({ filePath, filename, caption, kind, channel: activeChannel, createdAt: Date.now() });
  pendingTelegramDocsByUser.set(userId, list.slice(-5));
}

function consumePendingDocumentsByChannel(
  userId: number,
  channel: "telegram" | "whatsapp"
): PendingTelegramDocument[] {
  pruneStalePendingTelegramDocuments();
  if (!userId) return [];
  const all = pendingTelegramDocsByUser.get(userId) || [];
  if (all.length === 0) return [];
  const matched: PendingTelegramDocument[] = [];
  const remaining: PendingTelegramDocument[] = [];
  for (const item of all) {
    const itemCh = item.channel === "whatsapp" ? "whatsapp" : "telegram";
    if (itemCh === channel) matched.push(item);
    else remaining.push(item);
  }
  if (remaining.length > 0) pendingTelegramDocsByUser.set(userId, remaining);
  else pendingTelegramDocsByUser.delete(userId);
  return matched;
}

export function consumePendingTelegramDocuments(userId: number): PendingTelegramDocument[] {
  return consumePendingDocumentsByChannel(userId, "telegram");
}

export function consumePendingWhatsAppDocuments(userId: number): PendingTelegramDocument[] {
  return consumePendingDocumentsByChannel(userId, "whatsapp");
}

export interface CachedGeneratedDocument {
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  driveFileId?: string;
  createdAt: number;
}

const LAST_DOC_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CACHED_DOC_BYTES = 18 * 1024 * 1024;
const lastGeneratedDocumentByUser = new Map<number, CachedGeneratedDocument>();

export function recordLastGeneratedDocument(
  userId: number,
  doc: Omit<CachedGeneratedDocument, "createdAt">
): void {
  if (!userId || !doc?.buffer || doc.buffer.length === 0 || doc.buffer.length > MAX_CACHED_DOC_BYTES) {
    return;
  }
  lastGeneratedDocumentByUser.set(userId, {
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    buffer: doc.buffer,
    driveFileId: doc.driveFileId,
    createdAt: Date.now(),
  });
}

export function getLastGeneratedDocumentForUser(userId: number): CachedGeneratedDocument | null {
  if (!userId) return null;
  const entry = lastGeneratedDocumentByUser.get(userId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > LAST_DOC_TTL_MS) {
    lastGeneratedDocumentByUser.delete(userId);
    return null;
  }
  return entry;
}

export function clearPendingTelegramVideos(userId: number): number {
  pruneStalePendingTelegramDocuments();
  if (!userId) return 0;
  const all = pendingTelegramDocsByUser.get(userId) || [];
  if (all.length === 0) return 0;
  let removed = 0;
  const keep = all.filter((item) => {
    const ch = item.channel === "whatsapp" ? "whatsapp" : "telegram";
    if (ch === "telegram" && item.kind === "video") {
      removed++;
      return false;
    }
    return true;
  });
  if (keep.length > 0) pendingTelegramDocsByUser.set(userId, keep);
  else pendingTelegramDocsByUser.delete(userId);
  return removed;
}

export function ensureTempDir(): string {
  const dir = path.join(process.cwd(), "temp");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sanitizeSafeSlug(raw: string, fallback: string = "documento"): string {
  const clean = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 72);
  return clean || fallback;
}

export function ensureExt(baseName: string, extWithDot: string): string {
  const lower = baseName.toLowerCase();
  return lower.endsWith(extWithDot.toLowerCase()) ? baseName : `${baseName}${extWithDot}`;
}

/** Limpia caracteres Unicode fuera de WinAnsi (ej. emojis) para evitar cuadraditos en fuentes estándar de PDFKit. */
export function sanitizePdfText(raw: string): string {
  return String(raw || "")
    .replace(/\r\n/g, "\n")
    .replace(/[✅✔️]/g, "[OK]")
    .replace(/[❌✖️]/g, "[X]")
    .replace(/[⚠️]/g, "[!]")
    .replace(/[•▪◦▸►]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[→⇒]/g, "->")
    .replace(/[←⇐]/g, "<-")
    .replace(/€/g, "EUR ")
    // Mantener ASCII imprimible, saltos, tabuladores y Latin-1 extendido (áéíóúñüàèéêëîïôùûçäöß¡¿°«»—–)
    .replace(/[^\x09\x0A\x20-\x7E\xA0-\xFF\u2013\u2014\u00AB\u00BB]/g, "")
    .replace(/EUR \s+/g, "EUR ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatInlineMarkdownToHtml(text: string): string {
  let s = escapeHtml(text);
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  return s;
}

/** Convierte texto Markdown/plano en secciones estructuradas sin gastar llamadas al LLM. */
export function parseContentIntoSections(content: string): DocumentSection[] {
  const lines = String(content || "").replace(/\r\n/g, "\n").split("\n");
  const sections: DocumentSection[] = [];
  let current: DocumentSection = {};
  let bodyLines: string[] = [];

  const flushBody = () => {
    const joined = bodyLines.join("\n").trim();
    if (joined) {
      current.body = current.body ? `${current.body}\n\n${joined}` : joined;
    }
    bodyLines = [];
  };

  const pushCurrent = () => {
    flushBody();
    if (current.heading || current.body || (current.bullets && current.bullets.length > 0)) {
      sections.push(current);
    }
    current = {};
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      pushCurrent();
      current.heading = headingMatch[1].trim();
      continue;
    }
    const bulletMatch = line.match(/^(?:[-*•]|(?:\d+\.))\s+(.+)$/);
    if (bulletMatch) {
      flushBody();
      if (!current.bullets) current.bullets = [];
      current.bullets.push(bulletMatch[1].trim());
      continue;
    }
    if (!line) {
      flushBody();
      continue;
    }
    bodyLines.push(line);
  }
  pushCurrent();
  return sections;
}

export function buildDocumentHtml(
  title: string,
  subtitle: string | undefined,
  sections: DocumentSection[]
): string {
  const todayEs = new Date().toLocaleDateString("es-ES", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const sectionsHtml = sections
    .map((sec) => {
      const parts: string[] = [];
      if (sec.heading) {
        parts.push(`<h2>${escapeHtml(sec.heading)}</h2>`);
      }
      if (sec.body) {
        const paras = sec.body.split(/\n{2,}/);
        for (const p of paras) {
          const t = p.trim();
          if (t) parts.push(`<p>${formatInlineMarkdownToHtml(t).replace(/\n/g, "<br/>")}</p>`);
        }
      }
      if (sec.bullets && sec.bullets.length > 0) {
        parts.push(
          `<ul>${sec.bullets.map((b) => `<li>${formatInlineMarkdownToHtml(b)}</li>`).join("")}</ul>`
        );
      }
      if (sec.table && sec.table.headers?.length) {
        const ths = sec.table.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
        const trs = (sec.table.rows || [])
          .map(
            (r) =>
              `<tr>${sec.table!.headers.map((_, idx) => `<td>${escapeHtml(String(r?.[idx] ?? ""))}</td>`).join("")}</tr>`
          )
          .join("");
        parts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      }
      return parts.join("\n");
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8" />
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #1e293b; line-height: 1.55; font-size: 11pt; }
  h1 { color: #0f172a; font-size: 20pt; margin-bottom: 4pt; border-bottom: 2px solid #0284c7; padding-bottom: 6pt; }
  .meta { color: #475569; font-size: 10pt; margin-bottom: 16pt; }
  h2 { color: #0369a1; font-size: 13.5pt; margin-top: 16pt; margin-bottom: 6pt; }
  p { margin: 0 0 9pt 0; }
  ul { margin: 4pt 0 10pt 18pt; }
  li { margin-bottom: 4pt; }
  table { border-collapse: collapse; width: 100%; margin: 10pt 0 14pt 0; font-size: 9.5pt; }
  th { background-color: #0f172a; color: #ffffff; text-align: left; padding: 6pt 8pt; border: 1px solid #cbd5e1; }
  td { padding: 6pt 8pt; border: 1px solid #cbd5e1; }
  tr:nth-child(even) td { background-color: #f8fafc; }
</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <div class="meta">${subtitle ? `${escapeHtml(subtitle)} &middot; ` : ""}${escapeHtml(todayEs)}</div>
  ${sectionsHtml}
</body>
</html>`;
}

export function buildDocumentMarkdown(
  title: string,
  subtitle: string | undefined,
  sections: DocumentSection[]
): string {
  const lines: string[] = [`# ${title}`];
  if (subtitle) lines.push(`*${subtitle}*`);
  lines.push("");
  for (const sec of sections) {
    if (sec.heading) lines.push(`## ${sec.heading}`, "");
    if (sec.body) lines.push(sec.body, "");
    if (sec.bullets?.length) {
      for (const b of sec.bullets) lines.push(`- ${b}`);
      lines.push("");
    }
    if (sec.table?.headers?.length) {
      lines.push(`| ${sec.table.headers.join(" | ")} |`);
      lines.push(`| ${sec.table.headers.map(() => "---").join(" | ")} |`);
      for (const r of sec.table.rows || []) {
        lines.push(`| ${sec.table.headers.map((_, idx) => String(r?.[idx] ?? "")).join(" | ")} |`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}

export async function buildPdfBuffer(
  title: string,
  subtitle: string | undefined,
  sections: DocumentSection[]
): Promise<Buffer> {
  const pdfMod: any = await import("pdfkit");
  const PDFDocument = pdfMod.default || pdfMod;

  return await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 52,
      bufferPages: true,
      info: {
        Title: sanitizePdfText(title),
        Author: "Silvania CoreAgent",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("error", (err: any) => reject(err));
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftX = doc.page.margins.left;
    const bottomLimit = doc.page.height - doc.page.margins.bottom - 30;

    const ensureSpace = (neededHeight: number) => {
      if (doc.y + neededHeight > bottomLimit) {
        doc.addPage();
      }
    };

    // Cabecera ejecutiva limpia
    doc.rect(leftX, 40, pageWidth, 4).fill("#0284c7");
    doc.y = 54;
    doc
      .fillColor("#0284c7")
      .font("Helvetica-Bold")
      .fontSize(9)
      .text("SILVANIA COREAGENT  |  DOCUMENTO EJECUTIVO", leftX, doc.y);

    doc.moveDown(0.35);
    doc
      .fillColor("#0f172a")
      .font("Helvetica-Bold")
      .fontSize(20)
      .text(sanitizePdfText(title), leftX, doc.y, { width: pageWidth });

    const dateStr = sanitizePdfText(
      new Date().toLocaleDateString("es-ES", {
        timeZone: "Europe/Madrid",
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    );
    const metaLine = subtitle ? `${sanitizePdfText(subtitle)}  |  ${dateStr}` : dateStr;
    doc.moveDown(0.25);
    doc.fillColor("#475569").font("Helvetica").fontSize(10).text(metaLine, leftX, doc.y, { width: pageWidth });

    doc.moveDown(0.6);
    doc
      .moveTo(leftX, doc.y)
      .lineTo(leftX + pageWidth, doc.y)
      .strokeColor("#cbd5e1")
      .lineWidth(1)
      .stroke();
    doc.moveDown(0.9);

    for (const sec of sections) {
      if (sec.heading) {
        ensureSpace(36);
        doc
          .fillColor("#0369a1")
          .font("Helvetica-Bold")
          .fontSize(13)
          .text(sanitizePdfText(sec.heading), leftX, doc.y, { width: pageWidth });
        doc.moveDown(0.35);
      }

      if (sec.body) {
        const cleanBody = sanitizePdfText(sec.body.replace(/\*\*(.+?)\*\*/g, "$1"));
        const paragraphs = cleanBody.split(/\n{2,}/);
        for (const p of paragraphs) {
          const txt = p.trim();
          if (!txt) continue;
          const h = doc.heightOfString(txt, { width: pageWidth, align: "left" });
          ensureSpace(Math.min(h + 8, 90));
          doc
            .fillColor("#1e293b")
            .font("Helvetica")
            .fontSize(10.5)
            .text(txt, leftX, doc.y, { width: pageWidth, lineGap: 3 });
          doc.moveDown(0.45);
        }
      }

      if (sec.bullets && sec.bullets.length > 0) {
        for (const bullet of sec.bullets) {
          const cleanB = sanitizePdfText(bullet.replace(/\*\*(.+?)\*\*/g, "$1"));
          const line = `-  ${cleanB}`;
          const bh = doc.heightOfString(line, { width: pageWidth - 14 });
          ensureSpace(bh + 6);
          doc
            .fillColor("#1e293b")
            .font("Helvetica")
            .fontSize(10.5)
            .text(line, leftX + 12, doc.y, { width: pageWidth - 14, lineGap: 2.5 });
          doc.moveDown(0.25);
        }
        doc.moveDown(0.35);
      }

      if (sec.table && sec.table.headers?.length) {
        const colCount = sec.table.headers.length;
        const colW = pageWidth / colCount;

        const drawTableRow = (cells: string[], isHeader: boolean, isAlt: boolean) => {
          doc.font(isHeader ? "Helvetica-Bold" : "Helvetica").fontSize(9.5);
          const cleanCells = sec.table!.headers.map((_, i) => sanitizePdfText(String(cells?.[i] ?? "")));
          let maxH = 18;
          for (const c of cleanCells) {
            const ch = doc.heightOfString(c, { width: colW - 12 });
            if (ch + 10 > maxH) maxH = ch + 10;
          }
          ensureSpace(maxH + 4);
          const rowY = doc.y;
          if (isHeader) {
            doc.rect(leftX, rowY, pageWidth, maxH).fill("#0f172a");
          } else if (isAlt) {
            doc.rect(leftX, rowY, pageWidth, maxH).fill("#f8fafc");
          }
          doc.rect(leftX, rowY, pageWidth, maxH).strokeColor("#cbd5e1").lineWidth(0.5).stroke();

          cleanCells.forEach((cellText, idx) => {
            doc
              .fillColor(isHeader ? "#ffffff" : "#1e293b")
              .font(isHeader ? "Helvetica-Bold" : "Helvetica")
              .fontSize(9.5)
              .text(cellText, leftX + idx * colW + 6, rowY + 5, {
                width: colW - 12,
                lineGap: 1.5,
              });
          });
          doc.y = rowY + maxH;
        };

        drawTableRow(sec.table.headers, true, false);
        (sec.table.rows || []).forEach((row, rIdx) => {
          drawTableRow(row, false, rIdx % 2 === 1);
        });
        doc.moveDown(0.7);
      }
    }

    // Pies de página enumerados (sin provocar salto a una página en blanco extra)
    const range = doc.bufferedPageRange();
    for (let p = 0; p < range.count; p++) {
      doc.switchToPage(range.start + p);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .fillColor("#64748b")
        .font("Helvetica")
        .fontSize(8.5)
        .text(
          `Silvania CoreAgent  |  Página ${p + 1} de ${range.count}`,
          leftX,
          doc.page.height - savedBottom - 14,
          { width: pageWidth, align: "right", lineBreak: false }
        );
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}

export async function buildPptxBuffer(params: {
  title: string;
  subtitle?: string;
  slides: PresentationSlideInput[];
  theme?: "dark_executive" | "clean_light";
}): Promise<Buffer> {
  const pptxMod: any = await import("pptxgenjs");
  const PptxGenJS = pptxMod.default || pptxMod;
  const pptx = new PptxGenJS();

  pptx.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 in
  pptx.author = "Silvania CoreAgent";
  pptx.title = params.title;

  const isDark = params.theme !== "clean_light";
  const palette = isDark
    ? {
        bg: "0B1220",
        cardBg: "131D31",
        accent: "38BDF8",
        accent2: "F59E0B",
        title: "F8FAFC",
        text: "E2E8F0",
        muted: "94A3B8",
        border: "27354F",
      }
    : {
        bg: "F8FAFC",
        cardBg: "FFFFFF",
        accent: "0284C7",
        accent2: "0F172A",
        title: "0F172A",
        text: "1E293B",
        muted: "475569",
        border: "CBD5E1",
      };

  const todayStr = new Date().toLocaleDateString("es-ES", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  // 1. Portada
  const cover = pptx.addSlide();
  cover.background = { color: palette.bg };
  cover.addShape(pptx.ShapeType.rect, { x: 0.75, y: 1.5, w: 0.14, h: 4.1, fill: { color: palette.accent } });
  cover.addText("SILVANIA COREAGENT  ·  PRESENTACIÓN EJECUTIVA", {
    x: 1.15,
    y: 1.55,
    w: 11,
    h: 0.4,
    fontSize: 11,
    bold: true,
    color: palette.accent,
    fontFace: "Arial",
  });
  cover.addText(params.title, {
    x: 1.15,
    y: 2.15,
    w: 11.2,
    h: 2.1,
    fontSize: 34,
    bold: true,
    color: palette.title,
    fontFace: "Arial",
    valign: "top",
  });
  cover.addText(params.subtitle ? `${params.subtitle}  ·  ${todayStr}` : todayStr, {
    x: 1.15,
    y: 4.5,
    w: 11,
    h: 0.65,
    fontSize: 16,
    color: palette.muted,
    fontFace: "Arial",
  });
  cover.addText("Silvania.ai", {
    x: 1.15,
    y: 6.7,
    w: 4,
    h: 0.35,
    fontSize: 11,
    color: palette.muted,
    fontFace: "Arial",
  });

  // 2. Diapositivas de contenido
  const totalSlides = (params.slides || []).length + 1;
  (params.slides || []).forEach((s, idx) => {
    const slide = pptx.addSlide();
    slide.background = { color: palette.bg };

    // Franja superior sutil
    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.33, h: 0.08, fill: { color: palette.accent } });
    slide.addText(s.title || `Diapositiva ${idx + 2}`, {
      x: 0.75,
      y: 0.42,
      w: 11.8,
      h: 0.65,
      fontSize: 24,
      bold: true,
      color: palette.title,
      fontFace: "Arial",
    });

    let topY = 1.18;
    if (s.subtitle) {
      slide.addText(s.subtitle, {
        x: 0.75,
        y: 1.1,
        w: 11.8,
        h: 0.4,
        fontSize: 13.5,
        color: palette.muted,
        fontFace: "Arial",
      });
      topY = 1.62;
    }

    // KPIs / métricas destacadas si existen
    if (Array.isArray(s.metrics) && s.metrics.length > 0) {
      const mList = s.metrics.slice(0, 4);
      const gap = 0.25;
      const availW = 11.83;
      const cardW = (availW - gap * (mList.length - 1)) / mList.length;
      mList.forEach((m, mi) => {
        const cx = 0.75 + mi * (cardW + gap);
        slide.addShape(pptx.ShapeType.roundRect, {
          x: cx,
          y: topY,
          w: cardW,
          h: 1.35,
          fill: { color: palette.cardBg },
          line: { color: palette.border, width: 1 },
        });
        const valStr = String(m.value);
        const valFontSize = valStr.length > 12 ? 15 : valStr.length > 7 ? 19 : 24;
        slide.addText(valStr, {
          x: cx + 0.18,
          y: topY + 0.16,
          w: cardW - 0.36,
          h: 0.58,
          fontSize: valFontSize,
          bold: true,
          color: palette.accent,
          fontFace: "Arial",
        });
        slide.addText(String(m.label), {
          x: cx + 0.18,
          y: topY + 0.76,
          w: cardW - 0.36,
          h: 0.45,
          fontSize: 11.5,
          color: palette.muted,
          fontFace: "Arial",
        });
      });
      topY += 1.6;
    }

    // Tabla si existe
    if (s.table && s.table.headers?.length) {
      const rowsForPptx: any[][] = [
        s.table.headers.map((h) => ({
          text: String(h),
          options: { bold: true, fill: { color: palette.accent }, color: "0B1220", fontSize: 12 },
        })),
        ...(s.table.rows || []).slice(0, 8).map((r) =>
          s.table!.headers.map((_, ci) => ({
            text: String(r?.[ci] ?? ""),
            options: { fill: { color: palette.cardBg }, color: palette.text, fontSize: 11.5 },
          }))
        ),
      ];
      slide.addTable(rowsForPptx, {
        x: 0.75,
        y: topY,
        w: 11.83,
        border: { pt: 0.8, color: palette.border },
        margin: 0.08,
      });
      topY += 2.6;
    }

    // Viñetas (soporta 2 columnas automáticas si layout === 'two_column' o >= 6 puntos)
    if (Array.isArray(s.bullets) && s.bullets.length > 0 && topY < 6.4) {
      const bullets = s.bullets;
      const useTwoCols = s.layout === "two_column" || (bullets.length >= 6 && !s.table);
      const maxAvailH = Math.max(1.5, 6.55 - topY);
      const boxH =
        !useTwoCols && !s.table && !s.metrics?.length && bullets.length <= 4
          ? Math.min(maxAvailH, Math.max(2.4, bullets.length * 0.95 + 0.65))
          : maxAvailH;

      const renderBulletCol = (items: string[], x: number, w: number) => {
        slide.addShape(pptx.ShapeType.roundRect, {
          x,
          y: topY,
          w,
          h: boxH,
          fill: { color: palette.cardBg },
          line: { color: palette.border, width: 1 },
        });
        slide.addText(
          items.map((txt) => ({
            text: txt,
            options: { bullet: { indent: 16 }, breakLine: true, paraSpaceAfter: items.length <= 3 ? 12 : 8 },
          })),
          {
            x: x + 0.25,
            y: topY + 0.24,
            w: w - 0.5,
            h: boxH - 0.44,
            fontSize: items.length <= 3 ? 18 : items.length > 5 ? 14 : 16,
            color: palette.text,
            fontFace: "Arial",
            valign: "top",
          }
        );
      };

      if (useTwoCols) {
        const mid = Math.ceil(bullets.length / 2);
        renderBulletCol(bullets.slice(0, mid), 0.75, 5.75);
        renderBulletCol(bullets.slice(mid), 6.8, 5.75);
      } else {
        renderBulletCol(bullets, 0.75, 11.83);
      }
    }

    if (s.notes) {
      slide.addNotes(String(s.notes));
    }

    slide.addText(`${params.title}  ·  ${idx + 2} / ${totalSlides}`, {
      x: 0.75,
      y: 6.9,
      w: 11.83,
      h: 0.3,
      fontSize: 9.5,
      color: palette.muted,
      align: "right",
      fontFace: "Arial",
    });
  });

  const out = await pptx.write({ outputType: "nodebuffer" });
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}

export async function uploadBufferToDrive(opts: {
  userId: number;
  name: string;
  targetMimeType: string;
  sourceMimeType: string;
  buffer: Buffer;
  parentId?: string;
}): Promise<{ ok: true; fileId: string; name: string; link: string } | { ok: false; error: string }> {
  const auth = await getGoogleAuthForUser(opts.userId);
  if (!auth) {
    return { ok: false, error: "Cuenta de Google no vinculada (/auth)." };
  }
  const drive = google.drive({ version: "v3", auth });
  const parentFolderId = await resolveOrCreateParentId(opts.parentId || "silvania/documentos", opts.userId);

  const requestBody: any = {
    name: opts.name,
    mimeType: opts.targetMimeType,
  };
  if (parentFolderId && parentFolderId !== "root") {
    requestBody.parents = [parentFolderId];
  }

  const res = await drive.files.create({
    requestBody,
    media: {
      mimeType: opts.sourceMimeType,
      body: Readable.from(opts.buffer),
    },
    fields: "id, name, webViewLink",
  });

  const fileId = res.data.id || "";
  if (!fileId) return { ok: false, error: "Google Drive no devolvió ID del archivo creado." };
  const link = res.data.webViewLink || generateDriveLink(fileId, false);
  return {
    ok: true,
    fileId,
    name: res.data.name || opts.name,
    link,
  };
}

async function createAndExportWordFromHtml(opts: {
  userId: number;
  title: string;
  html: string;
  parentId?: string;
}): Promise<{ ok: true; docxBuffer: Buffer; gdocId: string; gdocLink: string } | { ok: false; error: string }> {
  const auth = await getGoogleAuthForUser(opts.userId);
  if (!auth) return { ok: false, error: "Cuenta de Google no vinculada (/auth)." };
  const drive = google.drive({ version: "v3", auth });
  const uploaded = await uploadBufferToDrive({
    userId: opts.userId,
    name: opts.title,
    targetMimeType: "application/vnd.google-apps.document",
    sourceMimeType: "text/html",
    buffer: Buffer.from(opts.html, "utf8"),
    parentId: opts.parentId,
  });
  if (!uploaded.ok) return uploaded;

  const exported = await drive.files.export(
    {
      fileId: uploaded.fileId,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    { responseType: "arraybuffer" }
  );
  return {
    ok: true,
    docxBuffer: Buffer.from(exported.data as ArrayBuffer),
    gdocId: uploaded.fileId,
    gdocLink: uploaded.link,
  };
}

export async function createDocumentTool(params: CreateDocumentParams): Promise<string> {
  const userId = params.userId || 0;
  const title = String(params.title || "").trim() || "Documento Ejecutivo";
  const format = (params.format || "pdf").toLowerCase() as "pdf" | "gdoc" | "docx" | "md";
  const sendToTelegram = params.send_telegram !== false;

  const rawSections: DocumentSection[] =
    Array.isArray(params.sections) && params.sections.length > 0
      ? params.sections
      : params.content
        ? parseContentIntoSections(String(params.content).slice(0, MAX_EXTRACTED_CHARS))
        : [{ body: title }];
  const sections = rawSections.slice(0, MAX_SECTIONS).map((sec) =>
    sec.table?.rows && sec.table.rows.length > MAX_TABLE_ROWS
      ? { ...sec, table: { ...sec.table, rows: sec.table.rows.slice(0, MAX_TABLE_ROWS) } }
      : sec
  );

  const baseName = sanitizeSafeSlug(params.filename || title, "documento");
  const hasGoogle = userId ? Boolean(await dbService.getUserToken(userId).catch(() => null)) : false;

  if (format === "gdoc") {
    if (!hasGoogle) {
      return "❌ Para crear un Google Doc editable en Drive primero vincula tu cuenta con `/auth` (o pídeme generarlo en `pdf` o `md` directo en el chat).";
    }
    const html = buildDocumentHtml(title, params.subtitle, sections);
    const up = await uploadBufferToDrive({
      userId,
      name: title,
      targetMimeType: "application/vnd.google-apps.document",
      sourceMimeType: "text/html",
      buffer: Buffer.from(html, "utf8"),
      parentId: params.parent_id || "silvania/documentos",
    });
    if (!up.ok) return `❌ No se pudo crear el Google Doc: ${up.error}`;
    return (
      `✅ **Google Doc creado con éxito**\n\n` +
      `📄 **${up.name}** · 🔗 [Abrir en Google Docs](${up.link})\n` +
      `> 🆔 ID: \`${up.fileId}\` | 🌐 Enlace: ${up.link}`
    );
  }

  if (format === "docx") {
    if (!hasGoogle) {
      return "❌ Para exportar un archivo Word `.docx` necesito vincular Google Drive con `/auth` (o pídeme generarlo en `pdf` directo al chat).";
    }
    const html = buildDocumentHtml(title, params.subtitle, sections);
    const conv = await createAndExportWordFromHtml({
      userId,
      title,
      html,
      parentId: params.parent_id || "silvania/documentos",
    });
    if (!conv.ok) return `❌ No se pudo generar el documento Word: ${conv.error}`;

    const fileName = ensureExt(baseName, ".docx");
    recordLastGeneratedDocument(userId, {
      fileName,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: conv.docxBuffer,
      driveFileId: conv.gdocId,
    });
    if (sendToTelegram && userId) {
      const outPath = path.join(ensureTempDir(), `${Date.now()}_${fileName}`);
      fs.writeFileSync(outPath, conv.docxBuffer);
      queuePendingTelegramDocument(userId, outPath, fileName, `📄 ${title} (.docx)`);
    }
    return (
      `✅ **Documento Word (.docx) y Google Doc listos**\n\n` +
      `📄 **${fileName}** ${sendToTelegram ? "(enviado como adjunto a Telegram)" : ""}\n` +
      `🔗 [Editar versión en Google Docs](${conv.gdocLink})\n` +
      `> 🆔 ID Drive: \`${conv.gdocId}\``
    );
  }

  if (format === "md") {
    const md = buildDocumentMarkdown(title, params.subtitle, sections);
    const buf = Buffer.from(md, "utf8");
    const fileName = ensureExt(baseName, ".md");
    let mdDriveId: string | undefined;
    if (sendToTelegram && userId) {
      const outPath = path.join(ensureTempDir(), `${Date.now()}_${fileName}`);
      fs.writeFileSync(outPath, buf);
      queuePendingTelegramDocument(userId, outPath, fileName, `📝 ${title} (.md)`);
    }
    if (hasGoogle) {
      const up = await uploadBufferToDrive({
        userId,
        name: fileName,
        targetMimeType: "text/markdown",
        sourceMimeType: "text/markdown",
        buffer: buf,
        parentId: params.parent_id || "silvania/documentos",
      });
      if (up.ok) {
        mdDriveId = up.fileId;
        recordLastGeneratedDocument(userId, {
          fileName: up.name || fileName,
          mimeType: "text/markdown",
          buffer: buf,
          driveFileId: mdDriveId,
        });
        return `✅ **Documento Markdown creado**\n\n📄 **${up.name}** · 🔗 [Abrir en Drive](${up.link})\n> 🆔 ID: \`${up.fileId}\``;
      }
    }
    recordLastGeneratedDocument(userId, { fileName, mimeType: "text/markdown", buffer: buf });
    return `✅ **Documento Markdown creado** (${fileName})${sendToTelegram ? " y adjuntado en el chat." : "."}`;
  }

  // Default: PDF ejecutivo limpio
  const pdfBuf = await buildPdfBuffer(title, params.subtitle, sections);
  const pdfName = ensureExt(baseName, ".pdf");
  if (sendToTelegram && userId) {
    const outPath = path.join(ensureTempDir(), `${Date.now()}_${pdfName}`);
    fs.writeFileSync(outPath, pdfBuf);
    queuePendingTelegramDocument(userId, outPath, pdfName, `📕 ${title}`);
  }

  if (hasGoogle) {
    const up = await uploadBufferToDrive({
      userId,
      name: pdfName,
      targetMimeType: "application/pdf",
      sourceMimeType: "application/pdf",
      buffer: pdfBuf,
      parentId: params.parent_id || "silvania/documentos",
    });
    if (up.ok) {
      recordLastGeneratedDocument(userId, {
        fileName: up.name || pdfName,
        mimeType: "application/pdf",
        buffer: pdfBuf,
        driveFileId: up.fileId,
      });
      return (
        `✅ **PDF ejecutivo generado y guardado en Drive**\n\n` +
        `📕 **${up.name}** · 🔗 [Abrir PDF en Drive](${up.link})\n` +
        `> 🆔 ID: \`${up.fileId}\` | 📎 Enviado también al chat.`
      );
    }
  }

  recordLastGeneratedDocument(userId, {
    fileName: pdfName,
    mimeType: "application/pdf",
    buffer: pdfBuf,
  });

  return `✅ **PDF ejecutivo generado** (**${pdfName}**)${sendToTelegram ? " y adjuntado directamente al chat." : "."} _(Usa \`/auth\` si además quieres guardarlo en Google Drive.)_`;
}

export async function createPresentationTool(params: CreatePresentationParams): Promise<string> {
  const userId = params.userId || 0;
  const title = String(params.title || "").trim() || "Presentación Ejecutiva";
  const slides = (
    Array.isArray(params.slides) && params.slides.length > 0
      ? params.slides
      : [{ title: "Resumen Ejecutivo", bullets: [title] }]
  ).slice(0, MAX_SLIDES);
  const sendToTelegram = params.send_telegram !== false;
  const alsoSlides = params.also_google_slides !== false;

  const pptxBuf = await buildPptxBuffer({
    title,
    subtitle: params.subtitle,
    slides,
    theme: params.theme || "dark_executive",
  });

  const fileName = ensureExt(sanitizeSafeSlug(params.filename || title, "presentacion"), ".pptx");
  if (sendToTelegram && userId) {
    const outPath = path.join(ensureTempDir(), `${Date.now()}_${fileName}`);
    fs.writeFileSync(outPath, pptxBuf);
    queuePendingTelegramDocument(
      userId,
      outPath,
      fileName,
      `📊 ${title} (${slides.length + 1} diapositivas)`
    );
  }

  const hasGoogle = userId ? Boolean(await dbService.getUserToken(userId).catch(() => null)) : false;
  if (hasGoogle) {
    const folder = params.parent_id || "silvania/presentaciones";
    const pptxUp = await uploadBufferToDrive({
      userId,
      name: fileName,
      targetMimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      sourceMimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      buffer: pptxBuf,
      parentId: folder,
    });

    let slidesLine = "";
    if (alsoSlides) {
      const gSlidesUp = await uploadBufferToDrive({
        userId,
        name: `${title} (Presentaciones)`,
        targetMimeType: "application/vnd.google-apps.presentation",
        sourceMimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        buffer: pptxBuf,
        parentId: folder,
      }).catch(() => null);
      if (gSlidesUp && gSlidesUp.ok) {
        slidesLine = `\n🎞️ **Editable en Google Slides:** [Abrir presentación](${gSlidesUp.link})`;
      }
    }

    if (pptxUp.ok) {
      recordLastGeneratedDocument(userId, {
        fileName: pptxUp.name || fileName,
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        buffer: pptxBuf,
        driveFileId: pptxUp.fileId,
      });
      return (
        `✅ **Presentación PowerPoint (.pptx) generada (${slides.length + 1} diapositivas)**\n\n` +
        `📊 **${pptxUp.name}** · 🔗 [Ver .pptx en Drive](${pptxUp.link})${slidesLine}\n` +
        `> 🆔 ID: \`${pptxUp.fileId}\` | 📎 Enviada al chat.`
      );
    }
  }

  recordLastGeneratedDocument(userId, {
    fileName,
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    buffer: pptxBuf,
  });

  return `✅ **Presentación PowerPoint (.pptx) generada (${slides.length + 1} diapositivas)** (**${fileName}**) y adjuntada al chat. _(Usa \`/auth\` si además quieres guardarla en Drive / Google Slides.)_`;
}

export async function convertOrEditDriveDocumentTool(params: ConvertOrEditDocumentParams): Promise<string> {
  const userId = params.userId || 0;
  const rawFileRef = String(params.file_id || "").trim();
  const urlIdMatch = rawFileRef.match(/\/d\/([a-zA-Z0-9_-]{12,128})/i);
  const fileId = urlIdMatch?.[1] || rawFileRef;
  if (!fileId) return "❌ Falta el `file_id` del documento de Google Drive.";

  const auth = await getGoogleAuthForUser(userId);
  if (!auth) {
    return "❌ Necesitas vincular tu cuenta de Google con `/auth` para leer y convertir documentos de tu Drive.";
  }

  const drive = google.drive({ version: "v3", auth });
  const metaRes = await drive.files.get({ fileId, fields: "id, name, mimeType, size" });
  const mimeType = metaRes.data.mimeType || "";
  const originalName = metaRes.data.name || "documento";
  const reportedSize = Number(metaRes.data.size || 0);

  if (reportedSize > MAX_SOURCE_DOCUMENT_BYTES) {
    const sizeMb = (reportedSize / (1024 * 1024)).toFixed(1);
    return `⚠️ El archivo "${originalName}" pesa ${sizeMb} MB y supera el límite seguro de 10 MB para evitar consumo excesivo de memoria y cómputo en el servidor.`;
  }

  const requestedFormat = params.output_format || (params.replacements?.length || params.append_text ? "pdf" : "gdoc");
  const hasTextMutations = Boolean((params.replacements && params.replacements.length > 0) || (params.append_text && params.append_text.trim()));

  // Conversión directa de Google Sheets / Docs / Slides a PDF oficial manteniendo diseño y fórmulas
  if (
    requestedFormat === "pdf" &&
    !hasTextMutations &&
    (
      mimeType === "application/vnd.google-apps.spreadsheet" ||
      mimeType === "application/vnd.google-apps.document" ||
      mimeType === "application/vnd.google-apps.presentation"
    )
  ) {
    const expPdf = await drive.files.export(
      { fileId, mimeType: "application/pdf" },
      { responseType: "arraybuffer" }
    );
    const pdfBuf = Buffer.from(expPdf.data as ArrayBuffer);
    const cleanBase = sanitizeSafeSlug(params.new_title || originalName, "documento");
    const pdfName = ensureExt(cleanBase, ".pdf");
    const sendToTelegram = params.send_telegram !== false;

    if (sendToTelegram && userId) {
      const outPath = path.join(ensureTempDir(), `${Date.now()}_${pdfName}`);
      fs.writeFileSync(outPath, pdfBuf);
      queuePendingTelegramDocument(userId, outPath, pdfName, `📕 ${params.new_title || originalName}`);
    }

    const up = await uploadBufferToDrive({
      userId,
      name: pdfName,
      targetMimeType: "application/pdf",
      sourceMimeType: "application/pdf",
      buffer: pdfBuf,
      parentId: params.parent_id || "silvania/documentos",
    });
    if (up.ok) {
      recordLastGeneratedDocument(userId, {
        fileName: up.name || pdfName,
        mimeType: "application/pdf",
        buffer: pdfBuf,
        driveFileId: up.fileId,
      });
      return (
        `✅ **PDF oficial exportado desde Google Workspace y guardado en Drive**\n\n` +
        `📕 **${up.name}** · 🔗 [Abrir PDF en Drive](${up.link})\n` +
        `> 🆔 ID: \`${up.fileId}\`${sendToTelegram ? " | 📎 Enviado también al chat." : ""}\n` +
        `🔄 **Conversión nativa directa:** formato y tabla originales preservados sin reescritura LLM.`
      );
    }

    recordLastGeneratedDocument(userId, {
      fileName: pdfName,
      mimeType: "application/pdf",
      buffer: pdfBuf,
      driveFileId: fileId,
    });
    return `✅ **PDF oficial generado** (**${pdfName}**)${sendToTelegram ? " y adjuntado al chat." : "."}`;
  }

  let extractedText = "";
  if (mimeType === "application/vnd.google-apps.document" || mimeType === "application/vnd.google-apps.presentation") {
    const exp = await drive.files.export({ fileId, mimeType: "text/plain" }, { responseType: "arraybuffer" });
    extractedText = Buffer.from(exp.data as ArrayBuffer).toString("utf8");
  } else if (mimeType === "application/vnd.google-apps.spreadsheet") {
    const exp = await drive.files.export({ fileId, mimeType: "text/csv" }, { responseType: "arraybuffer" });
    extractedText = Buffer.from(exp.data as ArrayBuffer).toString("utf8");
  } else {
    const dl = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
    const buf = Buffer.from(dl.data as ArrayBuffer);
    if (buf.length > MAX_SOURCE_DOCUMENT_BYTES) {
      const sizeMb = (buf.length / (1024 * 1024)).toFixed(1);
      return `⚠️ El archivo "${originalName}" pesa ${sizeMb} MB y supera el límite seguro de 10 MB para conversión ligera.`;
    }
    const isPdf = mimeType === "application/pdf" || /\.pdf$/i.test(originalName);
    if (isPdf) {
      const inspected = await inspectPdfBufferQuick(buf);
      extractedText = inspected.text;
      const pdfCheck = classifyWorkload({
        kind: "pdf",
        fileName: originalName,
        fileSizeBytes: buf.length,
        pageCount: inspected.pageCount,
        extractableChars: inspected.trimmedChars,
      });
      if (!pdfCheck.allowVisionOrLlm) {
        return `⚠️ ${pdfCheck.userMessage}`;
      }
    } else if (/^text\/|\.(txt|md|csv|json|html)$/i.test(`${mimeType} ${originalName}`)) {
      extractedText = buf.toString("utf8");
    } else {
      return `⚠️ El archivo "${originalName}" (${mimeType || "formato desconocido"}) no es PDF con texto ni texto plano editable directamente.`;
    }
  }

  const rawTrimmed = extractedText.replace(/\r\n/g, "\n").trim();
  const truncatedByLimit = rawTrimmed.length > MAX_EXTRACTED_CHARS;
  const trimmed = rawTrimmed.slice(0, MAX_EXTRACTED_CHARS);
  if (trimmed.length < 15) {
    return (
      `⚠️ "${originalName}" parece ser un PDF escaneado sin capa de texto digital extraíble (0 caracteres útiles). ` +
      `No se ha convertido automáticamente para evitar costes elevados de OCR; si necesitas transcribir una página concreta, indícalo.`
    );
  }

  let updatedText = trimmed;
  let totalReplacements = 0;
  if (Array.isArray(params.replacements) && params.replacements.length > 0) {
    for (const rule of params.replacements) {
      if (!rule?.find) continue;
      const escaped = rule.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escaped, rule.case_sensitive ? "g" : "gi");
      const matches = updatedText.match(regex);
      if (matches?.length) {
        totalReplacements += matches.length;
        updatedText = updatedText.replace(regex, String(rule.replace ?? ""));
      }
    }
  }
  if (params.append_text && params.append_text.trim()) {
    updatedText = `${updatedText}\n\n${params.append_text.trim()}`;
  }

  const outputFormat = params.output_format || (params.replacements?.length || params.append_text ? "pdf" : "gdoc");
  const cleanBase = originalName.replace(/\.[a-z0-9]{2,5}$/i, "");
  const outTitle = params.new_title || `${cleanBase} (editado)`;
  const sections = parseContentIntoSections(updatedText);

  const createdMsg = await createDocumentTool({
    userId,
    title: outTitle,
    format: outputFormat,
    sections,
    parent_id: params.parent_id || "silvania/documentos",
    send_telegram: params.send_telegram,
  });

  const replInfo = params.replacements?.length
    ? `\n✏️ **Cambios aplicados sin reescritura LLM:** ${totalReplacements} coincidencia(s) actualizada(s).`
    : `\n🔄 **Conversión directa local:** texto extraído de "${originalName}" con coste mínimo.`;
  const truncNote = truncatedByLimit
    ? `\n⚠️ _Texto acotado al límite seguro de ${MAX_EXTRACTED_CHARS.toLocaleString("es-ES")} caracteres para mantener bajo consumo computacional._`
    : "";

  return `${createdMsg}${replInfo}${truncNote}`;
}
