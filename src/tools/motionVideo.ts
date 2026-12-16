import { exec, spawn } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { google } from "googleapis";
import { getGoogleAuthForUser } from "./googleAuth.js";
import { CAPACITY_LIMITS, inspectPdfBufferQuick } from "../services/capacityManager.js";
import { dbService } from "../database/db.js";
import { resolveVoiceName, saveEdgeTts } from "../marketing/services/edgeTtsHelper.js";
import { getAudioDuration, getFfmpegBinary } from "../marketing/services/videoAssembler.js";
import {
  ensureExt,
  ensureTempDir,
  PresentationSlideInput,
  queuePendingTelegramDocument,
  sanitizeSafeSlug,
  SlideMetric,
  uploadBufferToDrive,
} from "./documents.js";

const execAsync = promisify(exec);

export const MOTION_LIMITS = {
  MAX_SCENES: 12,
  MIN_SCENES: 2,
  MIN_DURATION_SEC: 10,
  MAX_DURATION_SEC: 330,
  DEFAULT_DURATION_SEC: 25,
  MAX_NARRATION_CHARS: 5400,
  STREAM_FPS: 18, // Tasa fluida en Canvas pipe -> codificada por FFmpeg a 24 fps
  FPS: 24,
  LOCK_STALE_MS: 360_000,
} as const;

export interface MotionSummarySceneInput {
  title: string;
  subtitle?: string;
  on_screen_text?: string;
  bullets?: string[];
  metrics?: SlideMetric[];
  narration?: string;
}

export interface CreateMotionSummaryVideoParams {
  title?: string;
  subtitle?: string;
  aspect_ratio?: "16:9" | "9:16";
  theme?: "dark_executive" | "clean_light";
  scenes?: MotionSummarySceneInput[];
  narration_script?: string;
  include_voiceover?: boolean;
  include_music?: boolean;
  target_duration_seconds?: number;
  filename?: string;
  parent_id?: string;
  send_telegram?: boolean;
  source_last_motion?: boolean;
  source_drive_file_id?: string;
  userId?: number;
}

interface ActiveMotionRender {
  userId: number;
  title: string;
  startedAt: number;
}

let activeMotionRender: ActiveMotionRender | null = null;
let fontsRegistered = false;

function ensureMotionFonts(): void {
  if (fontsRegistered) return;
  try {
    const boldPath = path.resolve(process.cwd(), "src/marketing/assets/fonts/Silvania-Bold.ttf");
    const regPath = path.resolve(process.cwd(), "src/marketing/assets/fonts/Silvania-Regular.ttf");
    if (fs.existsSync(boldPath)) GlobalFonts.registerFromPath(boldPath, "SilvaniaBold");
    if (fs.existsSync(regPath)) GlobalFonts.registerFromPath(regPath, "SilvaniaRegular");
    fontsRegistered = true;
  } catch {}
}

export function isMotionRenderActive(): boolean {
  if (!activeMotionRender) return false;
  if (Date.now() - activeMotionRender.startedAt > MOTION_LIMITS.LOCK_STALE_MS) {
    activeMotionRender = null;
    return false;
  }
  return true;
}

export interface LastMotionVideoRecord {
  userId: number;
  filePath: string;
  filename: string;
  title: string;
  subtitle?: string;
  aspectRatio: "16:9" | "9:16";
  durationSeconds: number;
  narrationScript: string;
  scenes: Array<{ title: string; subtitle?: string; narration?: string }>;
  driveFileId?: string;
  driveLink?: string;
  createdAt: string;
}

const lastMotionVideoByUser = new Map<number, LastMotionVideoRecord>();

function persistLastMotionVideoSnapshot(
  userId: number,
  sourceMp4Path: string,
  meta: Omit<LastMotionVideoRecord, "userId" | "filePath" | "createdAt">
): void {
  try {
    if (!userId || !sourceMp4Path || !fs.existsSync(sourceMp4Path)) return;
    const snapDir = path.join(process.cwd(), "temp_media");
    if (!fs.existsSync(snapDir)) fs.mkdirSync(snapDir, { recursive: true });
    // Mantener como máximo 1 snapshot reciente por usuario para no llenar disco en Railway
    const prefix = `motion_last_${userId}_`;
    for (const f of fs.readdirSync(snapDir)) {
      if (f.startsWith(prefix)) {
        try { fs.unlinkSync(path.join(snapDir, f)); } catch {}
      }
    }
    const snapPath = path.join(snapDir, `${prefix}${Date.now()}.mp4`);
    fs.copyFileSync(sourceMp4Path, snapPath);
    lastMotionVideoByUser.set(userId, {
      userId,
      filePath: snapPath,
      ...meta,
      createdAt: new Date().toISOString(),
    });
  } catch (err: any) {
    console.warn("⚠️ [Motion] No se pudo guardar snapshot local para puente Marketing:", err?.message || err);
  }
}

export function getLastMotionVideoForUser(userId: number): LastMotionVideoRecord | null {
  const rec = lastMotionVideoByUser.get(userId);
  if (rec) {
    if (rec.filePath && fs.existsSync(rec.filePath)) return rec;
    if (rec.driveFileId) return rec;
  }
  // Fallback tras reinicio rápido mientras siga el snapshot en temp_media
  try {
    const snapDir = path.join(process.cwd(), "temp_media");
    if (fs.existsSync(snapDir)) {
      const prefix = `motion_last_${userId}_`;
      const matches = fs.readdirSync(snapDir)
        .filter((f) => f.startsWith(prefix) && f.endsWith(".mp4"))
        .sort()
        .reverse();
      if (matches.length > 0) {
        return {
          userId,
          filePath: path.join(snapDir, matches[0]),
          filename: matches[0],
          title: "Video Motion Silvania",
          aspectRatio: "16:9",
          durationSeconds: 0,
          narrationScript: "",
          scenes: [],
          createdAt: new Date().toISOString(),
        };
      }
    }
  } catch {}
  return null;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function easeOutCubic(p: number): number {
  const x = clamp01(p);
  return 1 - Math.pow(1 - x, 3);
}

function easeOutBack(p: number): number {
  const x = clamp01(p);
  const c1 = 1.4;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

function windowProgress(tSec: number, startSec: number, durationSec: number): number {
  if (durationSec <= 0) return 1;
  return clamp01((tSec - startSec) / durationSec);
}

function drawRoundedRect(ctx: any, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function wrapCanvasText(ctx: any, text: string, maxW: number): string[] {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let curr = "";
  for (const word of words) {
    const candidate = curr ? `${curr} ${word}` : word;
    if (ctx.measureText(candidate).width > maxW && curr) {
      lines.push(curr);
      curr = word;
    } else {
      curr = candidate;
    }
  }
  if (curr) lines.push(curr);
  return lines;
}

/** Anima numéricamente valores KPI (ej. "12 h/semana" -> "0..12 h/semana", "24/7" -> "0..24/7"). */
export function formatAnimatedKpiValue(rawValue: string, progress: number): string {
  const raw = String(rawValue || "-").trim();
  const p = clamp01(progress);
  if (p >= 0.995) return raw;

  const match = raw.match(/^(.*?)(\d+(?:[.,]\d+)?)(.*)$/);
  if (!match) return raw;

  const [, prefix, numStr, suffix] = match;
  const usesComma = numStr.includes(",") && !numStr.includes(".");
  const normalizedNum = parseFloat(numStr.replace(",", "."));
  if (!Number.isFinite(normalizedNum)) return raw;

  const currentVal = normalizedNum * easeOutCubic(p);
  const hasDecimals = /[.,]\d+/.test(numStr);
  const formatted = hasDecimals
    ? currentVal.toFixed(1).replace(".", usesComma ? "," : ".")
    : String(Math.round(currentVal));

  return `${prefix}${formatted}${suffix}`;
}

/** Extrae píldoras/ítems visuales automáticos si la escena no envió `bullets` ni `metrics`. */
function deriveVisualHighlights(scene: MotionSummarySceneInput): string[] {
  if (Array.isArray(scene.bullets) && scene.bullets.length > 0) {
    return scene.bullets.slice(0, 5);
  }
  const source = String(scene.subtitle || scene.on_screen_text || scene.narration || "").trim();
  if (!source) return [];
  const parts = source
    .split(/[,;·•\n]+|\s+y\s+/i)
    .map((s) => s.trim().replace(/^[.:\-\s]+|[.:\-\s]+$/g, ""))
    .filter((s) => s.length >= 4);
  if (parts.length >= 2) return parts.slice(0, 4);
  return source.length > 10 ? [source] : [];
}

function buildStaticBackgroundLayer(
  width: number,
  height: number,
  isLight: boolean
) {
  const bgCanvas = createCanvas(width, height);
  const ctx = bgCanvas.getContext("2d");

  const grad = ctx.createLinearGradient(0, 0, width, height);
  if (isLight) {
    grad.addColorStop(0, "#F8FAFC");
    grad.addColorStop(1, "#E2E8F0");
  } else {
    grad.addColorStop(0, "#050A14");
    grad.addColorStop(1, "#0F1B33");
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Rejilla sutil de fondo ejecutivo
  ctx.strokeStyle = isLight ? "rgba(15, 23, 42, 0.045)" : "rgba(56, 189, 248, 0.055)";
  ctx.lineWidth = 1;
  const step = 64;
  for (let x = step; x < width; x += step) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = step; y < height; y += step) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  return bgCanvas;
}

/**
 * Dibuja un frame específico (`tSec` de `sceneDur`) con animaciones Motion Graphics reales:
 * desplazamiento ease-out, KPI count-up, barras de progreso crecientes y tarjetas escalonadas.
 */
function drawAnimatedSceneFrame(opts: {
  ctx: any;
  bgCanvas: any;
  width: number;
  height: number;
  isLight: boolean;
  deckTitle: string;
  scene: MotionSummarySceneInput;
  highlights: string[];
  sceneIndex: number;
  totalScenes: number;
  tSec: number;
  sceneDur: number;
  sceneOffsetSec: number;
  totalVideoDur: number;
}): void {
  const { ctx, bgCanvas, width, height, isLight, scene, highlights, sceneIndex, totalScenes, tSec, sceneDur } = opts;
  const isVertical = height > width;
  const sceneU = clamp01(tSec / Math.max(0.2, sceneDur));
  const totalU = clamp01((opts.sceneOffsetSec + tSec) / Math.max(0.2, opts.totalVideoDur));

  const palette = isLight
    ? {
        card: "rgba(255, 255, 255, 0.93)",
        innerCard: "#F1F5F9",
        accent: "#0284C7",
        accent2: "#0EA5E9",
        accentSoft: "rgba(2, 132, 199, 0.14)",
        border: "rgba(15, 23, 42, 0.12)",
        title: "#0F172A",
        text: "#1E293B",
        muted: "#475569",
      }
    : {
        card: "rgba(11, 18, 34, 0.88)",
        innerCard: "rgba(26, 39, 64, 0.78)",
        accent: "#38BDF8",
        accent2: "#22D3EE",
        accentSoft: "rgba(56, 189, 248, 0.16)",
        border: "rgba(148, 163, 184, 0.22)",
        title: "#F8FAFC",
        text: "#E2E8F0",
        muted: "#94A3B8",
      };

  // 1. Blit fondo precomputado + halo ambiental móvil continuo
  ctx.drawImage(bgCanvas, 0, 0);
  const orbX = width * (0.28 + 0.36 * Math.sin(sceneU * Math.PI + sceneIndex));
  const orbY = height * (0.22 + 0.12 * Math.cos(sceneU * Math.PI * 1.2));
  const glow = ctx.createRadialGradient(orbX, orbY, 24, orbX, orbY, width * 0.75);
  glow.addColorStop(0, isLight ? "rgba(2, 132, 199, 0.15)" : "rgba(56, 189, 248, 0.22)");
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  // Transición suave de entrada/salida de escena
  const enterFade = easeOutCubic(windowProgress(tSec, 0, 0.28));
  const exitFade = sceneDur > 1.0 ? clamp01((sceneDur - tSec) / 0.24) : 1;
  const masterAlpha = Math.min(enterFade, exitFade);

  const padOuter = isVertical ? 40 : 60;
  const cardX = padOuter;
  const cardY = isVertical ? 60 : 44;
  const cardW = width - padOuter * 2;
  const cardH = height - cardY * 2;
  const cardShiftY = (1 - enterFade) * 18;

  ctx.save();
  ctx.globalAlpha = masterAlpha;
  ctx.translate(0, cardShiftY);

  // 2. Tarjeta principal glassmorphic
  ctx.fillStyle = palette.card;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.fill();
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1.5;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 24);
  ctx.stroke();

  // Franja acento animada que crece al inicio
  const accentSweep = easeOutCubic(windowProgress(tSec, 0.04, 0.55));
  const barMaxW = isVertical ? 140 : 180;
  ctx.fillStyle = palette.accent;
  drawRoundedRect(ctx, cardX + 34, cardY + 26, Math.max(14, barMaxW * accentSweep), 6, 3);
  ctx.fill();

  // 3. Pill superior con entrada escalonada
  const pillP = easeOutCubic(windowProgress(tSec, 0.06, 0.36));
  const pillY = cardY + 48 + (1 - pillP) * 12;
  const pillText = `BLOQUE ${String(sceneIndex).padStart(2, "0")} / ${String(totalScenes).padStart(2, "0")}  ·  SILVANIA COREAGENT`;
  ctx.save();
  ctx.globalAlpha = masterAlpha * pillP;
  ctx.font = `bold ${isVertical ? 14 : 15}px SilvaniaBold, sans-serif`;
  const pillW = Math.min(cardW - 68, ctx.measureText(pillText).width + 32);
  ctx.fillStyle = palette.accentSoft;
  drawRoundedRect(ctx, cardX + 34, pillY, pillW, 34, 17);
  ctx.fill();
  ctx.fillStyle = palette.accent;
  ctx.textBaseline = "middle";
  ctx.fillText(pillText, cardX + 50, pillY + 17);
  ctx.restore();

  let cursorY = cardY + 104;
  const contentW = cardW - 68;

  // 4. Título principal con desplazamiento hacia arriba
  const titleP = easeOutCubic(windowProgress(tSec, 0.12, 0.42));
  const headline = (scene.on_screen_text || scene.title || opts.deckTitle).trim();
  ctx.save();
  ctx.globalAlpha = masterAlpha * titleP;
  ctx.font = `bold ${isVertical ? 36 : 38}px SilvaniaBold, sans-serif`;
  ctx.fillStyle = palette.title;
  ctx.textBaseline = "top";
  const headlineLines = wrapCanvasText(ctx, headline, contentW).slice(0, 3);
  const titleOffset = (1 - titleP) * 20;
  for (const line of headlineLines) {
    ctx.fillText(line, cardX + 34, cursorY + titleOffset);
    cursorY += isVertical ? 44 : 46;
  }
  ctx.restore();

  // Subtítulo si aporta texto extra distinto de highlights ya extraídos
  const metrics = Array.isArray(scene.metrics) ? scene.metrics.slice(0, 4) : [];
  const hasExplicitBullets = Array.isArray(scene.bullets) && scene.bullets.length > 0;
  const showSubtitle =
    scene.subtitle &&
    scene.subtitle.trim().toLowerCase() !== headline.toLowerCase() &&
    (hasExplicitBullets || metrics.length > 0 || highlights.length <= 1);

  if (showSubtitle && scene.subtitle) {
    cursorY += 6;
    const subP = easeOutCubic(windowProgress(tSec, 0.22, 0.45));
    ctx.save();
    ctx.globalAlpha = masterAlpha * subP;
    ctx.font = `${isVertical ? 20 : 19}px SilvaniaRegular, sans-serif`;
    ctx.fillStyle = palette.muted;
    const subLines = wrapCanvasText(ctx, scene.subtitle.trim(), contentW).slice(0, 2);
    for (const sl of subLines) {
      ctx.fillText(sl, cardX + 34, cursorY + (1 - subP) * 12);
      cursorY += isVertical ? 28 : 26;
    }
    ctx.restore();
  }

  cursorY += 20;

  // 5. KPIs animados con pop escalonado + COUNT-UP numérico + barra creciente
  if (metrics.length > 0) {
    const cols = isVertical ? Math.min(2, metrics.length) : metrics.length;
    const rows = Math.ceil(metrics.length / cols);
    const gap = 18;
    const tileW = (contentW - gap * (cols - 1)) / cols;
    const tileH = isVertical ? 164 : 154;

    metrics.forEach((m, idx) => {
      const startAt = 0.26 + idx * 0.16;
      const enterP = easeOutBack(windowProgress(tSec, startAt, 0.46));
      const fadeP = easeOutCubic(windowProgress(tSec, startAt, 0.34));
      const countP = easeOutCubic(windowProgress(tSec, startAt + 0.08, 1.05));
      const barFillP = easeOutCubic(windowProgress(tSec, startAt + 0.12, 1.1));

      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const tx = cardX + 34 + c * (tileW + gap);
      const ty = cursorY + r * (tileH + gap) + (1 - fadeP) * 24;

      ctx.save();
      ctx.globalAlpha = masterAlpha * fadeP;
      const centerX = tx + tileW / 2;
      const centerY = ty + tileH / 2;
      const sc = 0.88 + 0.12 * enterP;
      ctx.translate(centerX, centerY);
      ctx.scale(sc, sc);
      ctx.translate(-centerX, -centerY);

      ctx.fillStyle = palette.innerCard;
      drawRoundedRect(ctx, tx, ty, tileW, tileH, 16);
      ctx.fill();
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, tx, ty, tileW, tileH, 16);
      ctx.stroke();

      const animVal = formatAnimatedKpiValue(String(m.value || "-"), countP);
      const kpiPx = animVal.length > 12 ? 22 : animVal.length > 8 ? 27 : 34;
      ctx.font = `bold ${kpiPx}px SilvaniaBold, sans-serif`;
      ctx.fillStyle = palette.accent;
      ctx.textBaseline = "top";
      ctx.fillText(animVal, tx + 20, ty + 20);

      ctx.font = `${isVertical ? 16 : 15}px SilvaniaRegular, sans-serif`;
      ctx.fillStyle = palette.text;
      const lblLines = wrapCanvasText(ctx, String(m.label || ""), tileW - 40).slice(0, 2);
      lblLines.forEach((ll, li) => {
        ctx.fillText(ll, tx + 20, ty + 68 + li * 22);
      });

      // Barra de progreso animada dentro de la tarjeta KPI
      const barTrackY = ty + tileH - 22;
      const barTrackW = tileW - 40;
      ctx.fillStyle = palette.accentSoft;
      drawRoundedRect(ctx, tx + 20, barTrackY, barTrackW, 6, 3);
      ctx.fill();

      const targetRatio = 0.65 + ((idx * 17) % 30) / 100; // 0.65 .. 0.94
      const activeBarW = Math.max(8, barTrackW * targetRatio * barFillP);
      ctx.fillStyle = palette.accent;
      drawRoundedRect(ctx, tx + 20, barTrackY, activeBarW, 6, 3);
      ctx.fill();

      ctx.restore();
    });

    cursorY += rows * (tileH + gap) + 12;
  }

  // 6. Tarjetas/Bullets escalonados con barra de progreso individual animada
  if (highlights.length > 0 && cursorY < cardY + cardH - 120) {
    const availH = cardY + cardH - 86 - cursorY;
    const count = Math.min(highlights.length, isVertical ? 5 : 4);
    const gap = isVertical ? 14 : 12;
    const rowH = Math.min(isVertical ? 88 : 68, Math.max(54, Math.floor((availH - gap * (count - 1)) / count)));

    for (let bi = 0; bi < count; bi++) {
      const startAt = (metrics.length > 0 ? 0.55 : 0.25) + bi * 0.22;
      const rowP = easeOutCubic(windowProgress(tSec, startAt, 0.42));
      const barP = easeOutCubic(windowProgress(tSec, startAt + 0.08, 0.68));
      if (rowP <= 0.01) continue;

      const rx = cardX + 34 + (1 - rowP) * 28;
      const ry = cursorY + bi * (rowH + gap);

      ctx.save();
      ctx.globalAlpha = masterAlpha * rowP;

      ctx.fillStyle = palette.innerCard;
      drawRoundedRect(ctx, rx, ry, contentW, rowH, 14);
      ctx.fill();
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, rx, ry, contentW, rowH, 14);
      ctx.stroke();

      // Barra lateral animada creciente vertical
      const accentH = Math.max(10, (rowH - 24) * barP);
      ctx.fillStyle = palette.accent;
      drawRoundedRect(ctx, rx + 14, ry + (rowH - accentH) / 2, 5, accentH, 2.5);
      ctx.fill();

      // Índice circular animado
      const badgeX = rx + 42;
      const badgeY = ry + rowH / 2;
      ctx.fillStyle = palette.accentSoft;
      ctx.beginPath();
      ctx.arc(badgeX, badgeY, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "bold 12px SilvaniaBold, sans-serif";
      ctx.fillStyle = palette.accent;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`0${bi + 1}`, badgeX, badgeY);

      ctx.textAlign = "left";
      ctx.font = `${isVertical ? 19 : 18}px SilvaniaRegular, sans-serif`;
      ctx.fillStyle = palette.text;
      const bLines = wrapCanvasText(ctx, highlights[bi], contentW - 92).slice(0, 2);
      const textStartY = bLines.length === 1 ? badgeY : badgeY - 12;
      bLines.forEach((bl, li) => {
        ctx.fillText(bl, rx + 72, textStartY + li * 23);
      });

      ctx.restore();
    }
  }

  // 7. Pie corporativo + pulso visual de ondas + barra de progreso continua global
  const footerY = cardY + cardH - 42;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cardX + 34, footerY - 22);
  ctx.lineTo(cardX + cardW - 34, footerY - 22);
  ctx.stroke();

  // Barras dinámicas sutiles de ecualizador junto al título del footer (vida continua toda la escena)
  for (let b = 0; b < 4; b++) {
    const wave = 0.35 + 0.65 * Math.abs(Math.sin(tSec * 4.5 + b * 1.1));
    const bh = 6 + wave * 14;
    ctx.fillStyle = palette.accent;
    drawRoundedRect(ctx, cardX + 34 + b * 8, footerY - bh / 2, 4, bh, 2);
    ctx.fill();
  }

  ctx.font = `bold ${isVertical ? 15 : 16}px SilvaniaBold, sans-serif`;
  ctx.fillStyle = palette.title;
  ctx.textBaseline = "middle";
  ctx.fillText(opts.deckTitle.slice(0, 42), cardX + 76, footerY);

  ctx.fillStyle = palette.accent;
  const site = "silvania.ai";
  const siteW = ctx.measureText(site).width;
  ctx.fillText(site, cardX + cardW - 34 - siteW, footerY);

  // Barra de avance global abajo del todo
  const progY = cardY + cardH - 14;
  const progW = cardW - 68;
  ctx.fillStyle = palette.accentSoft;
  drawRoundedRect(ctx, cardX + 34, progY, progW, 5, 2.5);
  ctx.fill();
  ctx.fillStyle = palette.accent;
  drawRoundedRect(ctx, cardX + 34, progY, Math.max(8, progW * totalU), 5, 2.5);
  ctx.fill();

  ctx.restore();
}

async function renderAnimatedSceneClip(opts: {
  ffmpegBin: string;
  clipPath: string;
  canvas: any;
  ctx: any;
  bgCanvas: any;
  width: number;
  height: number;
  isLight: boolean;
  deckTitle: string;
  scene: MotionSummarySceneInput;
  highlights: string[];
  sceneIndex: number;
  totalScenes: number;
  sceneDur: number;
  sceneOffsetSec: number;
  totalVideoDur: number;
}): Promise<void> {
  const streamFps = MOTION_LIMITS.STREAM_FPS;
  const totalFrames = Math.max(streamFps, Math.ceil(opts.sceneDur * streamFps));
  const { canvas, ctx } = opts;

  const args = [
    "-y",
    "-f", "rawvideo",
    "-pix_fmt", "rgba",
    "-s", `${opts.width}x${opts.height}`,
    "-r", String(streamFps),
    "-i", "pipe:0",
    "-r", String(MOTION_LIMITS.FPS),
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-crf", "22",
    "-t", opts.sceneDur.toFixed(3),
    opts.clipPath,
  ];

  const ff = spawn(opts.ffmpegBin, args, { stdio: ["pipe", "ignore", "pipe"] });
  let stderrTail = "";
  let exited = false;

  const exitPromise = new Promise<void>((resolve, reject) => {
    ff.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1000);
    });
    ff.on("error", (err) => {
      exited = true;
      reject(err);
    });
    ff.on("close", (code) => {
      exited = true;
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg clip ${opts.sceneIndex} falló (${code}): ${stderrTail.slice(-260)}`));
    });
  });

  try {
    for (let f = 0; f < totalFrames; f++) {
      if (exited) break;
      const tSec = f / streamFps;
      drawAnimatedSceneFrame({
        ctx,
        bgCanvas: opts.bgCanvas,
        width: opts.width,
        height: opts.height,
        isLight: opts.isLight,
        deckTitle: opts.deckTitle,
        scene: opts.scene,
        highlights: opts.highlights,
        sceneIndex: opts.sceneIndex,
        totalScenes: opts.totalScenes,
        tSec,
        sceneDur: opts.sceneDur,
        sceneOffsetSec: opts.sceneOffsetSec,
        totalVideoDur: opts.totalVideoDur,
      });

      const rawFrame = canvas.data();
      if (!ff.stdin.write(rawFrame)) {
        await new Promise<void>((res) => {
          if (exited) return res();
          const onDone = () => {
            ff.stdin.removeListener("drain", onDone);
            ff.removeListener("close", onDone);
            res();
          };
          ff.stdin.once("drain", onDone);
          ff.once("close", onDone);
        });
      }
    }
    if (!exited) ff.stdin.end();
  } catch (writeErr) {
    try { ff.kill("SIGKILL"); } catch {}
    throw writeErr;
  }

  await exitPromise;
}

function clampNarrationScript(raw: string): string {
  const clean = String(raw || "")
    .replace(/[*_`#>\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= MOTION_LIMITS.MAX_NARRATION_CHARS) return clean;
  const slice = clean.slice(0, MOTION_LIMITS.MAX_NARRATION_CHARS);
  const lastPunct = Math.max(slice.lastIndexOf("."), slice.lastIndexOf("!"));
  if (lastPunct > MOTION_LIMITS.MAX_NARRATION_CHARS * 0.65) {
    return slice.slice(0, lastPunct + 1).trim();
  }
  return `${slice.replace(/\s+\S*$/, "").trim()}.`;
}

export function resolveMotionNarration(
  explicitScriptRaw: string | undefined,
  scenes: MotionSummarySceneInput[]
): string {
  const explicitScript = String(explicitScriptRaw || "").trim();
  const joinedSceneNarrations = scenes
    .map((s) => s.narration || [s.title, s.subtitle, ...(s.bullets || []).slice(0, 2)].filter(Boolean).join(". "))
    .join(". ")
    .trim();
  // Si las narraciones por escena son más ricas/largas que un resumen en narration_script, conservarlas íntegras
  const chosen =
    explicitScript && explicitScript.length >= joinedSceneNarrations.length * 0.85
      ? explicitScript
      : joinedSceneNarrations || explicitScript;
  return clampNarrationScript(chosen);
}

export function splitTextIntoTtsChunks(text: string, maxChunkLen = 1350): string[] {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChunkLen) return [clean];

  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const s of sentences) {
    if (s.length > maxChunkLen) {
      if (current) {
        chunks.push(current.trim());
        current = "";
      }
      const words = s.split(/\s+/);
      let part = "";
      for (const w of words) {
        if (part && part.length + 1 + w.length > maxChunkLen) {
          chunks.push(part.trim());
          part = w;
        } else {
          part = part ? `${part} ${w}` : w;
        }
      }
      if (part) chunks.push(part.trim());
      continue;
    }

    if (current && current.length + 1 + s.length > maxChunkLen) {
      chunks.push(current.trim());
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }
  if (current) chunks.push(current.trim());
  return chunks;
}

async function createAudioBedForMotion(opts: {
  narrationText: string;
  targetDurationSec: number;
  includeVoiceover: boolean;
  includeMusic: boolean;
  audioOutPath: string;
  userId: number;
}): Promise<{ audioPath: string; voiceUsed: boolean; musicTrackPath?: string }> {
  const ffmpegBin = getFfmpegBinary();
  const musicCandidate = path.resolve(
    process.cwd(),
    "src/marketing/assets/music/productividad_corporativa/flujo_ejecutivo_01.mp3"
  );
  const hasCorpMusic = opts.includeMusic && fs.existsSync(musicCandidate);

  if (opts.includeVoiceover && opts.narrationText.length >= 12) {
    const tempChunkFiles: string[] = [];
    try {
      const dbVoice = opts.userId ? await dbService.getUserVoice(opts.userId).catch(() => null) : null;
      const resolvedVoice = resolveVoiceName(dbVoice || "Alvaro");
      const chunks = splitTextIntoTtsChunks(opts.narrationText, 1350);

      if (chunks.length <= 1) {
        await saveEdgeTts(opts.narrationText, opts.audioOutPath, { voice: resolvedVoice, rate: "+3%" });
      } else {
        const chunkListFile = `${opts.audioOutPath}.concat.txt`;
        tempChunkFiles.push(chunkListFile);
        const validParts: string[] = [];
        for (let idx = 0; idx < chunks.length; idx++) {
          const partPath = `${opts.audioOutPath}.part_${idx}.mp3`;
          tempChunkFiles.push(partPath);
          await saveEdgeTts(chunks[idx], partPath, { voice: resolvedVoice, rate: "+1%" });
          if (fs.existsSync(partPath) && fs.statSync(partPath).size > 512) {
            validParts.push(partPath);
          }
        }
        if (validParts.length === 1) {
          fs.copyFileSync(validParts[0], opts.audioOutPath);
        } else if (validParts.length > 1) {
          fs.writeFileSync(
            chunkListFile,
            validParts.map((p) => `file '${path.resolve(p).replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"),
            "utf8"
          );
          const concatCmd = `"${ffmpegBin}" -y -f concat -safe 0 -i "${chunkListFile}" -c:a libmp3lame -q:a 5 "${opts.audioOutPath}"`;
          await execAsync(concatCmd, { timeout: 60_000 });
        }
      }

      if (fs.existsSync(opts.audioOutPath) && fs.statSync(opts.audioOutPath).size > 512) {
        return {
          audioPath: opts.audioOutPath,
          voiceUsed: true,
          musicTrackPath: hasCorpMusic ? musicCandidate : undefined,
        };
      }
    } catch (ttsErr: any) {
      console.warn("⚠️ [MotionVideo] Edge-TTS no disponible, usando pista de audio alternativa:", ttsErr?.message || ttsErr);
    } finally {
      for (const tmp of tempChunkFiles) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      }
    }
  }

  const dur = Math.max(MOTION_LIMITS.MIN_DURATION_SEC, Math.min(MOTION_LIMITS.MAX_DURATION_SEC, opts.targetDurationSec));
  if (hasCorpMusic) {
    const trimCmd = `"${ffmpegBin}" -y -stream_loop -1 -i "${musicCandidate}" -t ${dur} -af "volume=0.22,afade=t=in:st=0:d=0.8,afade=t=out:st=${Math.max(1, dur - 1.2).toFixed(2)}:d=1.2" -c:a libmp3lame -q:a 6 "${opts.audioOutPath}"`;
    await execAsync(trimCmd, { timeout: 30_000 });
    return { audioPath: opts.audioOutPath, voiceUsed: false };
  }

  const silenceCmd = `"${ffmpegBin}" -y -f lavfi -i anullsrc=r=44100:cl=stereo -t ${dur} -c:a libmp3lame -q:a 9 "${opts.audioOutPath}"`;
  await execAsync(silenceCmd, { timeout: 30_000 });
  return { audioPath: opts.audioOutPath, voiceUsed: false };
}

function decodeXmlEntities(raw: string): string {
  return String(raw || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractPptxParagraphs(xml: string): string[] {
  const out: string[] = [];
  const pMatches = String(xml || "").match(/<a:p\b[\s\S]*?<\/a:p>/g) || [];
  for (const pXml of pMatches) {
    const tMatches = pXml.match(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g) || [];
    const line = tMatches
      .map((t) => decodeXmlEntities(t.replace(/<\/?a:t[^>]*>/g, "")))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (line) out.push(line);
  }
  return out;
}

function extractDriveFileIdFromRef(rawRef: string): string {
  const clean = String(rawRef || "").trim();
  const match = clean.match(/\/(?:file|presentation|document|spreadsheets)\/d\/([a-zA-Z0-9_-]{12,128})/i);
  if (match?.[1]) return match[1];
  const openMatch = clean.match(/[?&]id=([a-zA-Z0-9_-]{12,128})/i);
  return openMatch?.[1] || clean;
}

function isSlideFooterNoise(line: string): boolean {
  const clean = line.trim();
  if (!clean) return true;
  if (/^\d{1,2}$/.test(clean)) return true;
  if (/^Silvania\.ai$/i.test(clean)) return true;
  if (/·\s*\d+\s*\/\s*\d+\s*$/.test(clean)) return true;
  if (/^SILVANIA COREAGENT\s*·\s*PRESENTACI[ÓO]N EJECUTIVA$/i.test(clean)) return true;
  return false;
}

function isSlideTableHeaderNoise(line: string): boolean {
  return /^(?:concepto|cant\.?|cantidad|p\.?\s*unitario|precio\s*unit\.?|importe|descuento|subtotal|total(?:\s*estimado)?)$/i.test(
    line.trim()
  );
}

/**
 * Detecta notas internas de apoyo al ponente ("Slide 2: Abre conectando...", "Remarca que...")
 * para no leerlas literalmente al espectador cuando se convierte la presentación en vídeo.
 */
export function isStageDirectionSpeakerNote(noteRaw: string): boolean {
  const clean = String(noteRaw || "").replace(/\s+/g, " ").trim();
  if (!clean) return true;
  if (/^(?:slide|diapositiva|l[aá]mina)\s*\d*\s*[:.\-–]/i.test(clean)) return true;
  if (
    /^(?:abre|arranca|empieza|conecta|marca la diferencia|destaca|explica|remarca|subraya|enfoca|cierra|cierre|sirve de puente|recuerda|menciona|indica|muestra|haz hincapi[eé]|en el directo\b|nota al ponente\b|tip\s*:|ojo\s*:)/i.test(
      clean
    )
  ) {
    return true;
  }
  return false;
}

function cleanSlideTextForVoice(raw: string): string {
  return String(raw || "")
    .replace(/\*\*/g, "")
    .replace(/^[•\-–—*]\s*/, "")
    .replace(/\s*(?:->|→)\s*/g, " hacia ")
    .replace(/https?:\/\/silvania\.ai[^\s]*/gi, "silvania.ai")
    .replace(/https?:\/\/[^\s)]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function lowercaseInitialForJoin(text: string): string {
  const t = text.trim();
  if (!t) return "";
  if (/^[A-ZÁÉÍÓÚÑ]{2,}/.test(t)) return t;
  return t.charAt(0).toLowerCase() + t.slice(1);
}

function isMetricValueToken(line: string): boolean {
  const clean = String(line || "").trim();
  if (!clean || clean.length > 26) return false;
  return /^[~<>+€$]?\d[\d.,/\-+%]*(\s+(?:min|horas?|h|d[ií]as?|apps?|citas?|scopes?|carpeta|lectura|clics?|segs?|s|€|%|x))?$/i.test(
    clean
  );
}

function trimToSentenceLimit(text: string, maxLen: number): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastStop = Math.max(sliced.lastIndexOf("."), sliced.lastIndexOf("!"), sliced.lastIndexOf("?"));
  if (lastStop > maxLen * 0.55) {
    return sliced.slice(0, lastStop + 1).trim();
  }
  return `${sliced.replace(/\s+\S*$/, "").replace(/[,;:\-]+$/, "").trim()}.`;
}

function buildAudienceNarrationFromSlide(opts: {
  title: string;
  subtitle?: string;
  metrics: SlideMetric[];
  bullets: string[];
  coverTitle?: string;
  coverSubtitle?: string;
  isFirstSlide: boolean;
}): string {
  const parts: string[] = [];
  if (opts.isFirstSlide && opts.coverTitle) {
    const covTitle = cleanSlideTextForVoice(opts.coverTitle);
    const covSub = opts.coverSubtitle ? cleanSlideTextForVoice(opts.coverSubtitle) : "";
    parts.push(
      covSub ? `Te presentamos ${covTitle}, ${lowercaseInitialForJoin(covSub)}.` : `Te presentamos ${covTitle}.`
    );
  }

  const spokenTitle = cleanSlideTextForVoice(opts.title);
  const spokenSub = opts.subtitle ? cleanSlideTextForVoice(opts.subtitle) : "";
  if (spokenTitle) {
    parts.push(spokenSub && spokenSub.toLowerCase() !== spokenTitle.toLowerCase() ? `${spokenTitle}: ${spokenSub}.` : `${spokenTitle}.`);
  }

  if (opts.metrics.length > 0) {
    const metricPhrases = opts.metrics
      .slice(0, 3)
      .map((m) => `${cleanSlideTextForVoice(String(m.value))} ${lowercaseInitialForJoin(cleanSlideTextForVoice(String(m.label)))}`);
    parts.push(`En cifras clave: ${metricPhrases.join("; ")}.`);
  }

  for (const b of opts.bullets.slice(0, 5)) {
    const cleaned = cleanSlideTextForVoice(b);
    if (!cleaned || isSlideTableHeaderNoise(cleaned)) continue;
    const ended = /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
    parts.push(ended);
  }

  return trimToSentenceLimit(parts.join(" ").replace(/\.\./g, "."), 760);
}

export async function extractSlidesFromPptxBuffer(
  buf: Buffer
): Promise<{ slides: MotionSummarySceneInput[]; coverTitle?: string; coverSubtitle?: string }> {
  const jszipMod: any = await import("jszip" as any);
  const JSZip = jszipMod.default || jszipMod;
  const zip = await JSZip.loadAsync(buf);

  const slideNames = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return na - nb;
    });

  if (slideNames.length === 0) {
    throw new Error("El archivo .pptx no contiene diapositivas legibles.");
  }

  const parsedRaw: Array<{ lines: string[]; notes: string }> = [];
  for (const slideName of slideNames) {
    const slideNum = slideName.match(/slide(\d+)\.xml/i)?.[1] || "";
    const slideXml = await zip.files[slideName].async("text");
    const lines = extractPptxParagraphs(slideXml).filter((l) => !isSlideFooterNoise(l));

    let notes = "";
    let noteTargetPath = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    const relPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
    if (zip.files[relPath]) {
      const relXml = await zip.files[relPath].async("text");
      const m = relXml.match(/Target=["']([^"']*notesSlide\d+\.xml)["']/i);
      if (m?.[1]) {
        const cleanTarget = m[1].replace(/^\.\.\//, "ppt/");
        if (zip.files[cleanTarget]) noteTargetPath = cleanTarget;
      }
    }
    if (zip.files[noteTargetPath]) {
      const notesXml = await zip.files[noteTargetPath].async("text");
      const noteLines = extractPptxParagraphs(notesXml).filter((l) => !/^\d{1,3}$/.test(l));
      notes = noteLines.join(" ").trim();
    }

    parsedRaw.push({ lines, notes });
  }

  let coverTitle: string | undefined;
  let coverSubtitle: string | undefined;
  let startIdx = 0;

  if (parsedRaw.length > 1 && parsedRaw[0].lines.length >= 1 && parsedRaw[0].lines.length <= 3) {
    coverTitle = parsedRaw[0].lines[0];
    if (parsedRaw[0].lines[1]) {
      coverSubtitle = parsedRaw[0].lines.slice(1).join(" · ").replace(/\s*·\s*\d{1,2}\s+de\s+\w+\s+de\s+\d{4}$/i, "").trim();
    }
    startIdx = 1;
  }

  const scenes: MotionSummarySceneInput[] = [];
  for (let i = startIdx; i < parsedRaw.length; i++) {
    const item = parsedRaw[i];
    if (!item.lines.length && !item.notes) continue;
    const sTitle = (item.lines[0] || `Diapositiva ${i + 1}`).slice(0, 95);
    const hasSub = item.lines.length >= 3 && item.lines[1].length <= 120;
    const sSub = hasSub ? item.lines[1] : undefined;
    const bodyItems = item.lines
      .slice(hasSub ? 2 : 1)
      .filter((b) => b.length > 1 && !isSlideTableHeaderNoise(b));

    const extractedMetrics: SlideMetric[] = [];
    const regularBullets: string[] = [];
    for (let j = 0; j < bodyItems.length; j++) {
      const curr = bodyItems[j];
      const next = bodyItems[j + 1];
      if (isMetricValueToken(curr) && next && !isMetricValueToken(next) && next.length <= 105) {
        extractedMetrics.push({ value: curr, label: next });
        j++;
      } else {
        regularBullets.push(curr);
      }
    }

    const validNotes = !isStageDirectionSpeakerNote(item.notes) ? cleanSlideTextForVoice(item.notes) : "";
    const isFirstSlide = scenes.length === 0;
    let spokenText = "";
    if (validNotes.length >= 45) {
      const coverPrefix =
        isFirstSlide && coverTitle && !validNotes.toLowerCase().includes(cleanSlideTextForVoice(coverTitle).slice(0, 14).toLowerCase())
          ? `Te presentamos ${cleanSlideTextForVoice(coverTitle)}. `
          : "";
      spokenText = trimToSentenceLimit(`${coverPrefix}${validNotes}`, 760);
    } else {
      spokenText = buildAudienceNarrationFromSlide({
        title: sTitle,
        subtitle: sSub,
        metrics: extractedMetrics,
        bullets: regularBullets,
        coverTitle,
        coverSubtitle,
        isFirstSlide,
      });
    }

    const visualMetrics = extractedMetrics.slice(0, 3);
    const visualBullets = regularBullets
      .slice(0, visualMetrics.length > 0 ? 2 : 4)
      .map((b) => b.slice(0, 130));

    scenes.push({
      title: sTitle,
      subtitle: sSub,
      metrics: visualMetrics.length > 0 ? visualMetrics : undefined,
      bullets: visualBullets,
      narration: spokenText,
    });
  }

  if (scenes.length > MOTION_LIMITS.MAX_SCENES) {
    const kept = [...scenes.slice(0, MOTION_LIMITS.MAX_SCENES - 1), scenes[scenes.length - 1]];
    return { slides: kept, coverTitle, coverSubtitle };
  }
  return { slides: scenes, coverTitle, coverSubtitle };
}

async function loadMotionScenesFromDriveFile(
  userId: number,
  driveRef: string
): Promise<{ title?: string; subtitle?: string; scenes: MotionSummarySceneInput[] }> {
  const fileId = extractDriveFileIdFromRef(driveRef);
  const auth = await getGoogleAuthForUser(userId);
  if (!auth) {
    throw new Error("Necesitas vincular Google con `/auth` antes de convertir archivos de tu Drive en vídeo.");
  }

  const drive = google.drive({ version: "v3", auth });
  const metaRes = await drive.files.get({ fileId, fields: "id, name, mimeType, size" });
  const mime = String(metaRes.data.mimeType || "");
  const name = String(metaRes.data.name || "presentacion");
  const cleanTitle = name.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/\s*\(Presentaciones\)\s*$/i, "").trim();

  if (
    mime === "application/vnd.google-apps.presentation" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    /\.pptx$/i.test(name)
  ) {
    let pptxBuf: Buffer;
    if (mime === "application/vnd.google-apps.presentation") {
      const exp = await drive.files.export(
        { fileId, mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
        { responseType: "arraybuffer" }
      );
      pptxBuf = Buffer.from(exp.data as ArrayBuffer);
    } else {
      const dl = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
      pptxBuf = Buffer.from(dl.data as ArrayBuffer);
      if (pptxBuf.length > CAPACITY_LIMITS.MAX_DOCUMENT_BYTES) {
        throw new Error("El archivo .pptx supera el límite seguro de 10 MB.");
      }
    }
    const parsed = await extractSlidesFromPptxBuffer(pptxBuf);
    if (parsed.slides.length === 0) {
      throw new Error(`La presentación "${name}" no contiene diapositivas con texto.`);
    }
    return {
      title: parsed.coverTitle || cleanTitle,
      subtitle: parsed.coverSubtitle,
      scenes: parsed.slides,
    };
  }

  let textContent = "";
  if (mime === "application/vnd.google-apps.document") {
    const exp = await drive.files.export({ fileId, mimeType: "text/plain" }, { responseType: "arraybuffer" });
    textContent = Buffer.from(exp.data as ArrayBuffer).toString("utf8");
  } else {
    const dl = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
    const rawBuf = Buffer.from(dl.data as ArrayBuffer);
    if (mime === "application/pdf" || /\.pdf$/i.test(name)) {
      const inspected = await inspectPdfBufferQuick(rawBuf);
      textContent = inspected.text;
    } else if (/^text\/|\.(txt|md)$/i.test(`${mime} ${name}`)) {
      textContent = rawBuf.toString("utf8");
    }
  }

  const blocks = textContent
    .split(/\n{2,}/)
    .map((b) => b.replace(/\s+/g, " ").trim())
    .filter((b) => b.length >= 20)
    .slice(0, MOTION_LIMITS.MAX_SCENES);

  if (blocks.length === 0) {
    throw new Error(`El archivo "${name}" (${mime}) no es una presentación compatible ni contiene texto extraíble para convertir a vídeo.`);
  }

  return {
    title: cleanTitle,
    scenes: blocks.map((blk, i) => ({
      title: `${cleanTitle} · Parte ${i + 1}`,
      bullets: [blk.slice(0, 140)],
      narration: blk.slice(0, 420),
    })),
  };
}

/**
 * Genera un vídeo resumen ejecutivo corto en MP4 con **Motion Graphics 2D reales**
 * (`@napi-rs/canvas` en streaming raw -> `FFmpeg` sin Chrome ni PNGs temporales en disco):
 * KPI count-up numérico, barras crecientes, tarjetas/bullets escalonados y cola única (1 render a la vez).
 */
export async function createMotionSummaryVideoTool(
  params: CreateMotionSummaryVideoParams
): Promise<string> {
  const userId = params.userId || 0;
  let driveLoaded: { title?: string; subtitle?: string; scenes: MotionSummarySceneInput[] } | null = null;
  if (params.source_drive_file_id && String(params.source_drive_file_id).trim()) {
    if (!userId) {
      return "❌ Error: No se pudo identificar el usuario para leer la presentación de Drive.";
    }
    try {
      driveLoaded = await loadMotionScenesFromDriveFile(userId, String(params.source_drive_file_id).trim());
    } catch (err: any) {
      return `❌ No se pudo convertir el archivo de Drive a vídeo: ${err?.message || err}`;
    }
  }

  const sourceLast = params.source_last_motion && userId && !driveLoaded ? getLastMotionVideoForUser(userId) : null;
  const title =
    String(params.title || "").trim() ||
    driveLoaded?.title ||
    (sourceLast?.title ? `${sourceLast.title} (9:16)` : "") ||
    "Resumen Ejecutivo Silvania";

  if (isMotionRenderActive()) {
    return (
      `⏳ **Cola única ocupada:** ahora mismo se está renderizando "${activeMotionRender?.title}". ` +
      `Para proteger CPU y RAM en el servidor, solo ejecutamos 1 render FFmpeg a la vez. Inténtalo de nuevo en unos 20–30 segundos.`
    );
  }

  const tempDir = ensureTempDir();
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const aspectRatio: "16:9" | "9:16" = params.aspect_ratio === "9:16" ? "9:16" : "16:9";
  const width = aspectRatio === "9:16" ? 720 : 1280;
  const height = aspectRatio === "9:16" ? 1280 : 720;
  const theme = params.theme === "clean_light" ? "clean_light" : "dark_executive";
  const isLight = theme === "clean_light";
  const sendToTelegram = params.send_telegram !== false;
  const estimatedAutoDur = driveLoaded?.scenes?.length
    ? Math.max(75, Math.min(300, driveLoaded.scenes.length * 20))
    : undefined;
  const requestedDur = Number(params.target_duration_seconds || 0);
  const resolvedDurInput =
    driveLoaded?.scenes?.length && driveLoaded.scenes.length >= 4 && (!requestedDur || requestedDur <= 75)
      ? estimatedAutoDur
      : requestedDur || estimatedAutoDur || sourceLast?.durationSeconds || MOTION_LIMITS.DEFAULT_DURATION_SEC;
  const targetDur = Math.max(
    MOTION_LIMITS.MIN_DURATION_SEC,
    Math.min(MOTION_LIMITS.MAX_DURATION_SEC, Number(resolvedDurInput))
  );

  const paramScenes = Array.isArray(params.scenes)
    ? params.scenes.filter((s) => s && (s.title || s.on_screen_text || s.metrics?.length || s.bullets?.length))
    : [];
  const rawScenes: MotionSummarySceneInput[] =
    paramScenes.length > 0
      ? paramScenes
      : driveLoaded?.scenes?.length
        ? driveLoaded.scenes
        : sourceLast?.scenes?.length
          ? sourceLast.scenes.map((s) => ({ title: s.title, subtitle: s.subtitle, narration: s.narration }))
          : [];
  const normalizedScenes: MotionSummarySceneInput[] =
    rawScenes.length === 0
      ? [
          { title, subtitle: params.subtitle || driveLoaded?.subtitle || "Resumen Ejecutivo", narration: title },
          { title: "Siguiente paso", bullets: ["Revisar propuesta en Drive", "Confirmar próximos hitos"], narration: "Accede al resumen completo para revisar los siguientes pasos." },
        ]
      : rawScenes.length === 1
        ? [
            { title, subtitle: params.subtitle || driveLoaded?.subtitle || "Presentación Ejecutiva", narration: params.subtitle ? `${title}. ${params.subtitle}.` : title },
            rawScenes[0],
          ]
        : rawScenes.slice(0, MOTION_LIMITS.MAX_SCENES);

  const combinedNarration = resolveMotionNarration(
    params.narration_script || sourceLast?.narrationScript,
    normalizedScenes
  );

  const intermediatePaths: string[] = [];
  let outputMp4Path = "";

  activeMotionRender = { userId, title, startedAt: Date.now() };
  const tStart = Date.now();
  try {
    ensureMotionFonts();
    const ffmpegBin = getFfmpegBinary();

    // 1. Generar audio primero para conocer la duración exacta real del montaje
    const rawAudioPath = path.join(tempDir, `motion_audio_${stamp}.mp3`);
    intermediatePaths.push(rawAudioPath);
    const audioBed = await createAudioBedForMotion({
      narrationText: combinedNarration,
      targetDurationSec: targetDur,
      includeVoiceover: params.include_voiceover !== false,
      includeMusic: params.include_music !== false,
      audioOutPath: rawAudioPath,
      userId,
    });

    const realAudioDur = Math.max(
      MOTION_LIMITS.MIN_DURATION_SEC,
      Math.min(MOTION_LIMITS.MAX_DURATION_SEC + 15, await getAudioDuration(audioBed.audioPath, ffmpegBin))
    );

    // 2. Repartir duración entre escenas proporcionalmente al texto narrado
    const weights = normalizedScenes.map((s) =>
      Math.max(20, (s.narration || s.subtitle || s.title || "").trim().length + (s.metrics?.length ? 25 : 0))
    );
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const sceneDurations: number[] = [];
    let usedSec = 0;
    for (let i = 0; i < normalizedScenes.length; i++) {
      if (i === normalizedScenes.length - 1) {
        sceneDurations.push(Math.max(2.2, parseFloat((realAudioDur - usedSec).toFixed(2))));
      } else {
        const d = Math.max(2.4, parseFloat(((weights[i] / totalWeight) * realAudioDur).toFixed(2)));
        sceneDurations.push(d);
        usedSec += d;
      }
    }
    const totalVideoDur = sceneDurations.reduce((a, b) => a + b, 0);

    // 3. Renderizar cada escena reutilizando un único Canvas (mínima huella RAM nativa)
    const bgCanvas = buildStaticBackgroundLayer(width, height, isLight);
    const frameCanvas = createCanvas(width, height);
    const frameCtx = frameCanvas.getContext("2d");
    const clipPaths: string[] = [];
    let offsetAcc = 0;

    for (let i = 0; i < normalizedScenes.length; i++) {
      const clipPath = path.join(tempDir, `motion_clip_${stamp}_${i + 1}.mp4`);
      intermediatePaths.push(clipPath);
      clipPaths.push(clipPath);

      const scene = normalizedScenes[i];
      const highlights = deriveVisualHighlights(scene);

      await renderAnimatedSceneClip({
        ffmpegBin,
        clipPath,
        canvas: frameCanvas,
        ctx: frameCtx,
        bgCanvas,
        width,
        height,
        isLight,
        deckTitle: title,
        scene,
        highlights,
        sceneIndex: i + 1,
        totalScenes: normalizedScenes.length,
        sceneDur: sceneDurations[i],
        sceneOffsetSec: offsetAcc,
        totalVideoDur,
      });

      offsetAcc += sceneDurations[i];
    }

    // 4. Ensamblado final ultrarrápido (-c:v copy) con voz + música ducked opcional
    const concatPath = path.join(tempDir, `motion_concat_${stamp}.txt`);
    intermediatePaths.push(concatPath);
    fs.writeFileSync(
      concatPath,
      clipPaths.map((cp) => `file '${path.resolve(cp).replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"),
      "utf8"
    );

    const slug = sanitizeSafeSlug(params.filename || title, "resumen_motion");
    const outFileName = ensureExt(slug, ".mp4");
    outputMp4Path = path.join(tempDir, `${stamp}_${outFileName}`);

    let audioArgs = `-map 1:a`;
    let musicInput = "";
    let audioFilter = "";
    if (audioBed.musicTrackPath && fs.existsSync(audioBed.musicTrackPath)) {
      const safeMusic = path.resolve(audioBed.musicTrackPath).replace(/\\/g, "/");
      const fadeOutStart = Math.max(0.5, totalVideoDur - 1.5).toFixed(2);
      musicInput = `-stream_loop -1 -i "${safeMusic}"`;
      audioFilter = `-filter_complex "[2:a]volume=0.10,afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart}:d=1.5[mduck];[1:a][mduck]amix=inputs=2:duration=first:dropout_transition=2[aout]"`;
      audioArgs = `-map "[aout]"`;
    }

    const mergeCmd = `"${ffmpegBin}" -y -f concat -safe 0 -i "${concatPath}" -i "${audioBed.audioPath}" ${musicInput} ${audioFilter} -map 0:v -c:v copy ${audioArgs} -c:a aac -b:a 128k -shortest -movflags +faststart "${outputMp4Path}"`;
    await execAsync(mergeCmd, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });

    if (!fs.existsSync(outputMp4Path) || fs.statSync(outputMp4Path).size < 1000) {
      throw new Error("El archivo MP4 generado está vacío o incompleto.");
    }

    const renderElapsedSec = ((Date.now() - tStart) / 1000).toFixed(1);
    const sizeBytes = fs.statSync(outputMp4Path).size;
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
    console.log(
      `✅ [MotionVideo v2] MP4 animado generado en ${renderElapsedSec}s (${sizeMb} MB, ${normalizedScenes.length} escenas, ${totalVideoDur.toFixed(1)}s, ${width}x${height})`
    );

    const hasGoogle = userId ? Boolean(await dbService.getUserToken(userId).catch(() => null)) : false;
    let driveLine = "";
    let driveFileId: string | undefined;
    let driveLink: string | undefined;
    if (hasGoogle) {
      const mp4Buffer = fs.readFileSync(outputMp4Path);
      const up = await uploadBufferToDrive({
        userId,
        name: outFileName,
        targetMimeType: "video/mp4",
        sourceMimeType: "video/mp4",
        buffer: mp4Buffer,
        parentId: params.parent_id || "silvania/presentaciones",
      }).catch(() => null);
      if (up && up.ok) {
        driveFileId = up.fileId;
        driveLink = up.link;
        driveLine = `\n☁️ **Copia en Google Drive:** [${up.name}](${up.link}) (ID: \`${up.fileId}\`)`;
      }
    }

    if (userId) {
      persistLastMotionVideoSnapshot(userId, outputMp4Path, {
        filename: outFileName,
        title,
        subtitle: params.subtitle ? String(params.subtitle).trim() : undefined,
        aspectRatio,
        durationSeconds: totalVideoDur,
        narrationScript: combinedNarration,
        scenes: normalizedScenes.map((s) => ({
          title: s.title,
          subtitle: s.subtitle,
          narration: s.narration,
        })),
        driveFileId,
        driveLink,
      });
    }

    if (sendToTelegram && userId) {
      queuePendingTelegramDocument(
        userId,
        outputMp4Path,
        outFileName,
        `🎬 ${title} (${normalizedScenes.length} escenas · ${aspectRatio} · ${totalVideoDur.toFixed(0)}s)`,
        "video"
      );
      outputMp4Path = ""; // propiedad transferida a la cola Telegram
    }

    return (
      `✅ **Vídeo Motion Graphics 2D generado en ${renderElapsedSec}s (${normalizedScenes.length} escenas · ${aspectRatio} · ${totalVideoDur.toFixed(1)}s · ${sizeMb} MB)**\n\n` +
      `🎬 **${outFileName}** (${width}x${height} @ ${MOTION_LIMITS.FPS}fps · KPIs animados y tarjetas dinámicas · ${audioBed.voiceUsed ? "con locución neural" : "pista musical/silencio"})\n` +
      `${sendToTelegram && userId ? "📎 Adjuntado como vídeo MP4 en el chat." : "Renderizado local completado."}${driveLine}`
    );
  } finally {
    activeMotionRender = null;
    for (const tmp of intermediatePaths) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    if (outputMp4Path) {
      try { if (fs.existsSync(outputMp4Path)) fs.unlinkSync(outputMp4Path); } catch {}
    }
  }
}

export type { PresentationSlideInput };
