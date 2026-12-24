import { Bot, InputFile, InlineKeyboard } from "grammy";
import Stripe from "stripe";
import { spawn, execSync } from "child_process";
import { config } from "./config/config.js";
import { runAgent } from "./agent/agent.js";
import { dbService } from "./database/db.js";
import { audioService } from "./services/audio.js";
import { voiceService, cleanTextForTTS, correctTranscription, buildVoiceSpeechSummary } from "./services/voice.js";
import { llmService } from "./services/llm.js";
import { fileManager } from "./services/fileManager.js";
import express from "express";
import path from "path";
import { userContextStore } from "./services/context.js";
import { executeTool } from "./tools/index.js";
import { consumePendingTelegramDocuments, consumePendingWhatsAppDocuments } from "./tools/documents.js";
import { classifyWorkload, registerTelegramImageTurn } from "./services/capacityManager.js";
import { 
  checkMaliciousPattern, 
  checkMaliciousFilename, 
  checkWebWidgetThreat,
  formatSafeErrorForLog,
  formatSafeOpaqueRef,
  formatSafeUserAlias,
  sanitizeControlChars,
  sanitizeWidgetHistory,
  handleSecurityAlert, 
  setAdminTelegramNotifier, 
  logRateLimitEvent, 
  logCspViolation 
} from "./services/security.js";
import axios from "axios";
import fs from "fs";
import crypto from "crypto";
import { criticalLogService } from "./services/criticalLog.js";
import { generateDriveLink } from "./services/linkGenerator.js";
import {
  getAuthUrl,
  getGoogleCredentials,
  generateSecureState,
  verifySecureState,
  verifyYouTubeState,
  getYouTubeOAuthCredentials,
  safeTimingEqual,
  signScopedToken,
  verifyScopedToken,
} from "./services/authHelper.js";
import { checkCourtesyGreeting } from "./services/courtesyHelper.js";
import {
  EVA_EXERCISES_DATABASE,
  EVA_LESSONS,
  getEvaCatalogForMode,
  type EvaUserMode,
} from "./config/evaExercises.js";
import {
  buildEvaSystemPrompt,
  evaluateSpeechAndLipAttempt,
  transcribeEvaAudioBuffer,
  synthesizeEvaSpeechBuffer,
} from "./services/eva/evaEngine.js";
import { clearUserGogCredentials } from "./tools/gogWrapper.js";
import { configManager } from "./services/configManager.js";
import {
  buildMinimizedAdminAuthSummary,
  buildOwnerMorningBriefing,
  getPrimaryAdminUserId,
} from "./services/morningBriefing.js";
import { folderCacheService } from "./services/folderCache.js";
import { skillLoader } from "./services/skillLoader.js";
import { startMarketingAdminCron } from "./marketing/cron.js";
import { registerMarketingBot } from "./marketing/manager.js";
import {
  ANALYTICS_EVENTS,
  buildAnalyticsCsv,
  buildWebActorId,
  formatTelegramMetricsReport,
  normalizeRange,
  trackEvent,
  trackWebPageView,
} from "./services/analytics.js";
import {
  resolveUserCapabilities,
  hasExecutiveToolsAccess,
  hasExternalChannelsAccess,
  isMetricsAdminUser,
  arePublicPricesVisible,
  getPlanTierDisplayLabel,
  buildAuthOnboardingGuide,
  buildTelegramCommandsForCapabilities,
  SILVANIA_PLAN_TIERS,
  formatPriceEur,
  parseRequestedPaidPlanKey,
  isLiveCheckoutEnabled,
  buildPlanCheckoutUrl,
  type PaidPlanKey,
  type UserPlanCapabilities,
} from "./services/planCapabilities.js";
import {
  dispatchProactiveBusinessEvent,
  evaluateMorningBriefingEligibility,
  formatOwnerTasksSummary,
  handleOwnerBackgroundControlMessage,
  sanitizeBackgroundError,
  startBackgroundTaskSystem,
  stopBackgroundTaskSystem,
  type BackgroundTaskDeps,
} from "./services/backgroundTasks.js";

async function syncTelegramCommandMenuForUser(
  userId: number,
  caps?: Parameters<typeof buildTelegramCommandsForCapabilities>[0]
): Promise<void> {
  try {
    await bot.api.setMyCommands(buildTelegramCommandsForCapabilities(caps), {
      scope: { type: "chat", chat_id: userId },
    });
  } catch {}
}

async function adminSetUserSubscriptionPlan(
  targetUserId: number,
  action: "activate" | "deactivate",
  planKey: PaidPlanKey = "pro_setter",
  notifyUser: boolean = true
): Promise<UserPlanCapabilities> {
  if (action === "activate") {
    await dbService.createOrUpdateSubscription(
      targetUserId,
      "active",
      `manual_${targetUserId}`,
      `sub_manual_${planKey}_${targetUserId}`,
      null,
      planKey
    );
    const caps = await resolveUserCapabilities(targetUserId);
    await syncTelegramCommandMenuForUser(targetUserId, caps).catch(() => {});
    const tok = await dbService.getUserToken(targetUserId).catch(() => null);
    if (tok?.refresh_token) {
      bootstrapUserDriveFolders(targetUserId, caps).catch(() => {});
    }
    if (notifyUser) {
      const tier = SILVANIA_PLAN_TIERS[planKey];
      const extras = hasExternalChannelsAccess(caps)
        ? `\n\n🔓 Ya tienes habilitados:\n• \`/whatsapp\` — Conectar tu WhatsApp por QR\n• \`/widget\` — Tu script web conectado a Drive y Calendar\n• \`/setter\` — Configuración de oferta y leads${caps.modules.marketing ? "\n• `/marketing` — Marketing Studio" : ""}`
        : "";
      await safeSendMessage(
        bot,
        targetUserId,
        `🎉 **¡Tu plan ${tier.shortLabel} ha sido activado!**\n\nYa puedes utilizar todas las funciones de tu suscripción.${extras}`
      ).catch(() => {});
    }
    return caps;
  }

  await dbService.createOrUpdateSubscription(targetUserId, "canceled", null, null, null);
  const caps = await resolveUserCapabilities(targetUserId);
  await syncTelegramCommandMenuForUser(targetUserId, caps).catch(() => {});
  if (notifyUser) {
    await safeSendMessage(
      bot,
      targetUserId,
      `⏸️ **Tu suscripción ha sido desactivada / pausada.**\n\nSi quieres volver a activarla o cambiar de plan, escribe \`/plan\`.`
    ).catch(() => {});
  }
  return caps;
}

async function notifyAdminPlanRequest(
  userId: number,
  planKey: PaidPlanKey,
  originLabel: string
): Promise<void> {
  const adminId = config.marketing?.adminIds?.[0] || 1572946817;
  const tier = SILVANIA_PLAN_TIERS[planKey];
  const tierLabel = getPlanTierDisplayLabel(planKey);
  const coreAdminLabel = getPlanTierDisplayLabel("coreagent");
  const kb = new InlineKeyboard()
    .text(`✅ Activar ${tierLabel}`, `admin_plan_on_${userId}_${planKey}`)
    .row()
    .text(`🔧 Activar ${coreAdminLabel}`, `admin_plan_on_${userId}_coreagent`)
    .text("⛔ Desactivar", `admin_plan_off_${userId}`);
  try {
    await bot.api.sendMessage(
      adminId,
      `💳 Solicitud / Cambio de Plan (Modo Asistido)\n` +
        `• Usuario TG: ${userId}\n` +
        `• Plan solicitado: ${tierLabel} (${tier.title})\n` +
        `• Origen: ${originLabel}\n\n` +
        `Pulsa un botón para activarlo o desconectarlo al instante:`,
      { reply_markup: kb, link_preview_options: { is_disabled: true } }
    );
  } catch {}
}

function renderAssistedActivationHtml(params: {
  baseUrl: string;
  userId: number;
  planKey: PaidPlanKey;
}): string {
  const { baseUrl, userId, planKey } = params;
  const tier = SILVANIA_PLAN_TIERS[planKey];
  const showPrices = arePublicPricesVisible();
  const tierLabel = getPlanTierDisplayLabel(planKey, showPrices);
  const cleanBase = baseUrl.replace(/\/$/, "");
  const officialWa = String(process.env.SILVANIA_WHATSAPP_E164 || "34617524809").replace(/\D/g, "") || "34617524809";
  const waMsg = encodeURIComponent(`Hola Silvania, acabo de solicitar activación manual del ${tierLabel} (ID ${userId}).`);
  const makeLink = (k: PaidPlanKey) => `${cleanBase}/checkout?userId=${userId}&plan=${k}`;
  const isChosen = (k: PaidPlanKey) => k === planKey;
  const priceBlockHtml = showPrices
    ? `<div class="price">${formatPriceEur(tier.priceEur, false)} €<span>/mes</span></div>`
    : `<div class="badge" style="background: rgba(56,189,248,0.14); color: #38bdf8; border-color: rgba(56,189,248,0.32);">🚀 ACCESO ANTICIPADO · SIN TARIFA PÚBLICA</div>`;

  return `<!DOCTYPE html>
<html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Solicitud ${tierLabel} — Silvania AI</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0a0e17; color: #f3f4f6; margin: 0; padding: 24px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
      .card { background: rgba(17, 24, 39, 0.9); border: 1px solid rgba(56,189,248,0.22); border-radius: 22px; padding: 34px 28px; max-width: 520px; width: 100%; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }
      .badge { display: inline-block; background: rgba(16,185,129,0.14); color: #34d399; border: 1px solid rgba(16,185,129,0.3); border-radius: 999px; padding: 5px 12px; font-size: 0.78rem; font-weight: 700; margin-bottom: 16px; }
      h1 { margin: 0 0 8px; font-size: 1.55rem; color: #fff; }
      .price { font-size: 2.2rem; font-weight: 800; color: #38bdf8; margin: 10px 0; }
      .price span { font-size: 1rem; color: #9ca3af; font-weight: 400; }
      .desc { color: #cbd5e1; line-height: 1.55; font-size: 0.95rem; margin-bottom: 20px; }
      .note { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 14px; font-size: 0.88rem; color: #9ca3af; margin-bottom: 22px; line-height: 1.5; }
      .plans { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 20px; }
      .pill { flex: 1; min-width: 120px; text-align: center; padding: 9px 10px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.14); color: #cbd5e1; text-decoration: none; font-size: 0.84rem; font-weight: 600; }
      .pill.active { background: rgba(56,189,248,0.18); border-color: #38bdf8; color: #fff; }
      .btn { display: block; text-align: center; background: linear-gradient(135deg, #06b6d4, #2563eb); color: #fff; text-decoration: none; padding: 14px 18px; border-radius: 12px; font-weight: 700; margin-bottom: 10px; }
      .btn-sec { display: block; text-align: center; color: #9ca3af; text-decoration: none; padding: 10px; font-size: 0.9rem; }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="badge">🛡️ ACTIVACIÓN ASISTIDA · SIN COBRO AUTOMÁTICO</div>
      <h1>${tier.title}</h1>
      ${priceBlockHtml}
      <p class="desc">${tier.featuresSummary}</p>
      <div class="note">
        <strong>Solicitud registrada para tu cuenta (ID ${userId}).</strong><br>
        Actualmente estamos en fase de activación asistida (sin tarifas públicas ni cargos automáticos en tarjeta). Ya hemos notificado al equipo de Silvania para orientarte y habilitar tu acceso manualmente en cuanto confirmemos contigo.
      </div>
      <div class="plans">
        <a class="pill ${isChosen("coreagent") ? "active" : ""}" href="${makeLink("coreagent")}">${getPlanTierDisplayLabel("coreagent", showPrices)}</a>
        <a class="pill ${isChosen("pro_setter") ? "active" : ""}" href="${makeLink("pro_setter")}">${getPlanTierDisplayLabel("pro_setter", showPrices)}</a>
        <a class="pill ${isChosen("suite") ? "active" : ""}" href="${makeLink("suite")}">${getPlanTierDisplayLabel("suite", showPrices)}</a>
      </div>
      <a class="btn" href="https://wa.me/${officialWa}?text=${waMsg}">💬 Confirmar Activación por WhatsApp</a>
      <a class="btn-sec" href="https://t.me/${botUsername}">Volver al bot en Telegram (@${botUsername})</a>
    </div>
  </body>
</html>`;
}

async function replyFreeOcrPaywall(ctx: any, userId: number, ocrLabel: string): Promise<void> {
  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  const coreUrl = buildPlanCheckoutUrl(baseUrl, userId, "coreagent");
  const authUrl = getAuthUrl(userId);
  const coreLabel = getPlanTierDisplayLabel("coreagent");
  const kb = new InlineKeyboard();
  let hasKbBtns = false;
  if (authUrl && /^https:\/\//i.test(authUrl)) {
    kb.url("🔐 Conectar Google (/auth · 7 días gratis)", authUrl).row();
    hasKbBtns = true;
  }
  if (/^https:\/\//i.test(baseUrl)) {
    kb.url(`💼 Solicitar ${coreLabel}`, coreUrl);
    hasKbBtns = true;
  }
  const msg =
    `🔒 **${ocrLabel} no incluido en Modo Gratuito**\n\n` +
    `En el nivel **Free** puedes conversar conmigo libremente por texto o voz, pero analizar imágenes/PDFs con OCR y guardar en Google Drive se desbloquea al hacer \`/auth\` (7 días gratis en Básico / Oficina) o solicitar **${coreLabel}** (\`/plan\`).\n\n` +
    `${authUrl ? `👉 Conectar Google (/auth): ${authUrl}\n` : ""}👉 Ver/Solicitar ${coreLabel}: ${coreUrl}`;
  if (hasKbBtns) {
    await ctx.reply(msg.replace(/\*\*/g, ""), {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
    return;
  }
  await safeReply(ctx, msg);
}

async function replyChannelPaywall(
  ctx: any,
  userId: number,
  featureLabel: string,
  extraHint?: string
): Promise<void> {
  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  const proUrl = buildPlanCheckoutUrl(baseUrl, userId, "pro_setter");
  const live = isLiveCheckoutEnabled();
  const showPrices = arePublicPricesVisible();
  const proLabel = getPlanTierDisplayLabel("pro_setter", showPrices);
  const suiteLabel = getPlanTierDisplayLabel("suite", showPrices);
  const actionLabel = live
    ? `🚀 Activar ${proLabel}`
    : `📝 Solicitar ${proLabel}`;
  const msgLines = [
    `🔒 **Función incluida en ${proLabel} y ${suiteLabel}**`,
    ``,
    `El acceso a **${featureLabel}** se desbloquea desde **${proLabel}** (que añade WhatsApp QR, WhatsApp Jefe, Script Web 24/7 con voz y Setter IA sobre tu CoreAgent Básico / Oficina).`,
    ...(extraHint ? [extraHint] : []),
    live
      ? `👉 Mejora tu plan aquí: ${proUrl}`
      : `👉 Solicita aquí el alta asistida (sin cobro automático todavía): ${proUrl}`,
    `ℹ️ Escribe \`/plan\` para comparar todos los niveles disponibles.`,
  ];
  if (/^https:\/\//i.test(proUrl)) {
    const kb = new InlineKeyboard().url(actionLabel, proUrl);
    await ctx.reply(msgLines.join("\n").replace(/\*\*/g, ""), {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
    return;
  }
  await safeReply(ctx, msgLines.join("\n"));
}

async function sendPostAuthQuickActions(
  userId: number,
  caps: UserPlanCapabilities,
  checkoutUrl: string
): Promise<void> {
  const baseUrl = checkoutUrl ? checkoutUrl.split("?")[0].replace(/\/checkout$/, "") : (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  const proUrl = buildPlanCheckoutUrl(baseUrl, userId, "pro_setter");
  const live = isLiveCheckoutEnabled();
  const showPrices = arePublicPricesVisible();
  const coreLabel = getPlanTierDisplayLabel("coreagent", showPrices);
  const proLabel = getPlanTierDisplayLabel("pro_setter", showPrices);

  if (hasExternalChannelsAccess(caps)) {
    const kb = new InlineKeyboard()
      .text("📱 Conectar WhatsApp (QR)", "quick_connect_whatsapp")
      .row()
      .text("🌐 Obtener Script Web (/widget)", "quick_get_widget");
    await bot.api.sendMessage(
      userId,
      "⚡ Siguientes pasos en 1 clic — o escríbeme/mándame un audio contándome sobre tu negocio para rellenar tus carpetas de Drive:",
      { reply_markup: kb, link_preview_options: { is_disabled: true } }
    );
    return;
  }

  const isCorePaid = caps.planKey === "coreagent" && caps.billingStatus === "active";
  const statusHint = isCorePaid
    ? `✅ **${coreLabel}** activo con Workspace, YouTube, OCR, Research y Voz.\n🔒 Si quieres añadir WhatsApp QR (/whatsapp), WhatsApp Jefe (/whatsapp jefe), Script Web 24/7 (/widget) y Setter IA, puedes solicitar **${proLabel}** o ver todos los niveles en /plan.`
    : `💬 Ya puedes hablarme por texto o voz para llenar tu Drive y usar Workspace durante tus **7 días de prueba gratuita**.\n🔒 WhatsApp QR (/whatsapp), WhatsApp Jefe y Script Web (/widget) forman parte de **${proLabel}**. Usa /plan para ver todos los niveles.`;

  if (/^https:\/\//i.test(proUrl)) {
    const btnText = live
      ? `🚀 Ampliar a ${proLabel}`
      : `🚀 Ver / Solicitar ${proLabel}`;
    const kb = new InlineKeyboard().url(btnText, proUrl);
    await bot.api.sendMessage(userId, statusHint, {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
    return;
  }
  await safeSendMessage(bot, userId, `${statusHint}\n👉 Enlace ${proLabel}: ${proUrl}`);
}

if (process.env.GOOGLE_CREDS_JSON) {
  try {
    fs.writeFileSync("./service-account.json", process.env.GOOGLE_CREDS_JSON);
    console.log("🔑 service-account.json creado exitosamente desde variable de entorno.");
  } catch (err: any) {
    console.error("❌ Error creando service-account.json desde variable de entorno:", err.message);
  }
}

process.on("uncaughtException", (err) => {
  console.error("❌ Exception No Capturada Global:", err);
  criticalLogService.logCritical(
    "Uncaught Exception",
    `Error no capturado en el hilo de ejecución principal: ${err?.stack || err?.message || err}`
  ).catch(logErr => console.error("Error al registrar alerta crítica de uncaughtException:", logErr));
});

process.on("unhandledRejection", (reason: any, promise) => {
  console.error("❌ Rejection No Controlada en Promesa:", reason);
  criticalLogService.logCritical(
    "Unhandled Promise Rejection",
    `Promesa rechazada sin capturar: ${reason?.stack || reason?.message || reason || "Desconocido"}`
  ).catch(logErr => console.error("Error al registrar alerta crítica de unhandledRejection:", logErr));
});

if (process.env.GMAIL_CREDS_JSON) {
  try {
    const credsFolder = path.join(process.cwd(), "data");
    if (!fs.existsSync(credsFolder)) {
      fs.mkdirSync(credsFolder, { recursive: true });
    }
    fs.writeFileSync(path.join(credsFolder, "gmail-credentials.json"), process.env.GMAIL_CREDS_JSON);
    console.log("🔑 gmail-credentials.json creado exitosamente desde variable de entorno.");
  } catch (err: any) {
    console.error("❌ Error creando gmail-credentials.json desde variable de entorno:", err.message);
  }
}

// Sincronizar gmail-credentials.json desde el directorio raíz al volumen persistente si existe
const rootCredsPath = path.join(process.cwd(), "gmail-credentials.json");
const dataCredsPath = path.join(process.cwd(), "data", "gmail-credentials.json");

if (fs.existsSync(rootCredsPath)) {
  try {
    const dataFolder = path.dirname(dataCredsPath);
    if (!fs.existsSync(dataFolder)) {
      fs.mkdirSync(dataFolder, { recursive: true });
    }
    fs.copyFileSync(rootCredsPath, dataCredsPath);
    console.log("🔑 gmail-credentials.json sincronizado en el volumen persistente (data/).");
  } catch (err: any) {
    console.error("❌ Error sincronizando gmail-credentials.json al volumen:", err.message);
  }
}

// Inicializar credenciales en gog CLI
function initGogCredentials() {
  const credsPath = path.join(process.cwd(), "data", "gmail-credentials.json");
  if (fs.existsSync(credsPath)) {
    try {
      console.log("🔧 Inicializando credenciales de cliente OAuth en gog CLI...");
      const executable = path.join(process.cwd(), "bin", process.platform === "win32" ? "gog.exe" : "gog");
      const localDataPath = path.join(process.cwd(), "data");
      const customEnv = { 
        ...process.env, 
        APPDATA: localDataPath,
        HOME: localDataPath, 
        USERPROFILE: localDataPath,
        GOG_KEYRING_PASSWORD: process.env.GOG_KEYRING_PASSWORD || "silvaniacoreagent"
      };
      const cmd = `"${executable}" auth credentials "${credsPath}"`;
      execSync(cmd, { env: customEnv });
      console.log("✅ Credenciales de cliente OAuth registradas con éxito en gog CLI.");
    } catch (err: any) {
      console.error("❌ Error registrando credenciales en gog CLI:", err.message);
    }
  } else {
    console.warn("⚠️ Advertencia: No se encontró gmail-credentials.json. gog CLI no podrá inicializar credenciales.");
  }
}

initGogCredentials();

const bot = new Bot(config.telegram.token);
registerMarketingBot(bot);

// Registrar emisor Telegram para tarjetas HITL de prospección WhatsApp
import("./services/whatsappOutreach.js")
  .then(({ setWhatsAppOutreachTelegramSender }) => {
    setWhatsAppOutreachTelegramSender(async (targetUid, text, replyMarkup) => {
      try {
        await bot.api.sendMessage(targetUid, text, {
          parse_mode: "Markdown",
          reply_markup: replyMarkup,
          link_preview_options: { is_disabled: true },
        });
        return true;
      } catch {
        try {
          await bot.api.sendMessage(targetUid, text.replace(/([_*`\[])/g, ""), {
            reply_markup: replyMarkup,
            link_preview_options: { is_disabled: true },
          });
          return true;
        } catch (err2: any) {
          console.error("❌ Error enviando tarjeta WhatsApp outreach HITL:", err2?.message || err2);
          return false;
        }
      }
    });
  })
  .catch(() => {});

// Configurar el notificador de Telegram del administrador con fallback seguro
setAdminTelegramNotifier(async (message: string) => {
  const adminId = config.telegram.allowedUsers[0] || 1572946817;
  try {
    await bot.api.sendMessage(adminId, message, { parse_mode: "Markdown" });
  } catch (err: any) {
    // Fallback inmediato a texto plano para evitar Telegram 400 "can't parse entities"
    try {
      await bot.api.sendMessage(adminId, message.replace(/[*_`\[\]()]/g, ""));
    } catch (err2: any) {
      console.error("❌ Falló el envío de la alerta de Telegram al admin incluso en texto plano:", err2.message);
    }
  }
});

// Configurar el receptor de alertas críticas de Silvania CoreAgent con fallback seguro (solo adminIds)
criticalLogService.registerCallback(async (msg: string) => {
  const adminIds: number[] = (config.marketing?.adminIds && config.marketing.adminIds.length > 0)
    ? config.marketing.adminIds
    : [1572946817];

  for (const adminId of adminIds) {
    try {
      await bot.api.sendMessage(adminId, msg, { parse_mode: "Markdown" });
    } catch (err: any) {
      // Fallback inmediato a texto plano para evitar Telegram 400 "can't parse entities"
      try {
        await bot.api.sendMessage(adminId, msg.replace(/[*_`\[\]()]/g, ""));
      } catch (err2: any) {
        console.error(`❌ Falló el envío de alerta de Telegram de logs críticos al admin ${adminId} en texto plano:`, err2.message);
      }
    }
  }
});

// Manejador global de errores para Grammy
bot.catch(async (err) => {
  const ctx = err.ctx;
  const errorObj = err.error as any;
  const errMsg = errorObj?.message || String(errorObj);
  console.error(`❌ Error en el middleware de Grammy para el update ${ctx.update.update_id}:`, errorObj);
  try {
    const userId = ctx.from?.id || 0;
    await criticalLogService.logCritical(
      "Error Grammy Middleware",
      `Error procesando update para usuario ${userId}: ${errMsg}`
    );
    await ctx.reply("❌ Ocurrió un error inesperado al procesar tu solicitud. Por favor, inténtalo de nuevo.");
  } catch (replyErr: any) {
    console.error("Error intentando avisar al usuario del fallo:", replyErr.message);
  }
});

// Manejadores globales unificados al inicio del proceso (lines 349-363)

const IS_HTTP_TEST_MODE = process.env.SILVANIA_HTTP_TEST_MODE === "true";

let botUsername = process.env.TELEGRAM_BOT_USERNAME || "Silvania_Core_Agent_Bot";
if (!IS_HTTP_TEST_MODE) {
  try {
    console.log("⚙️ Inicializando bot y obteniendo información...");
    await bot.init();
    botUsername = bot.botInfo.username;
    console.log(`🤖 Bot conectado como: @${botUsername}`);
    bot.api.setMyCommands(buildTelegramCommandsForCapabilities(null)).catch((cmdErr: any) =>
      console.warn("⚠️ No se pudo actualizar menú de comandos:", cmdErr?.message || cmdErr)
    );
  } catch (err: any) {
    console.error("❌ Error inicializando bot:", err.message);
  }
}

export const app = express();

// --- HARDENING Y SEGURIDAD HTTP ---
app.disable("x-powered-by");

app.use((req: any, res: any, next: any) => {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Content-Security-Policy-Report-Only",
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; " +
    "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com; " +
    "img-src 'self' data: blob:; " +
    "media-src 'self' blob:; " +
    "worker-src 'self' blob: https://cdn.jsdelivr.net; " +
    "connect-src 'self' https://cdn.jsdelivr.net; " +
    "report-uri /api/security/csp-report;"
  );
  next();
});

// Limitador de tasa de peticiones simple en memoria por ruta (acotado para evitar fugas de RAM)
function rateLimiter(limit: number, windowMs: number) {
  const requestCounts = new Map<string, { count: number; resetTime: number }>();
  return (req: any, res: any, next: any) => {
    const ip = req.ip || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    if (requestCounts.size > 5000) {
      for (const [k, v] of requestCounts.entries()) {
        if (now > v.resetTime) requestCounts.delete(k);
      }
      if (requestCounts.size > 5000) requestCounts.clear();
    }
    const record = requestCounts.get(ip);

    if (!record) {
      requestCounts.set(ip, { count: 1, resetTime: now + windowMs });
      return next();
    }

    if (now > record.resetTime) {
      record.count = 1;
      record.resetTime = now + windowMs;
      return next();
    }

    record.count++;
    if (record.count > limit) {
      console.warn(`⚠️ [Rate Limit] IP bloqueada temporalmente: ${ip}`);
      logRateLimitEvent(ip, req.path);
      res.status(429).send("Demasiadas solicitudes. Por favor, inténtelo de nuevo más tarde.");
      return;
    }
    next();
  };
}

function isValidInboundWebhookSecret(req: any, envSecret?: string): boolean {
  const configured = String(envSecret || "").trim();
  if (!configured) return true;
  const authHeader = String(req.headers?.authorization || "").trim();
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const candidates = [
    String(req.headers?.["unipile-auth"] || "").trim(),
    bearer,
    String(req.headers?.["x-webhook-secret"] || "").trim(),
    String(req.headers?.["x-unipile-signature"] || "").trim(),
  ].filter(Boolean);
  return candidates.some((c) => safeTimingEqual(c, configured));
}

const PORT = process.env.PORT || 3000;
const publicUrlRaw = process.env.PUBLIC_URL || (process.env.RAILWAY_STATIC_URL ? `https://${process.env.RAILWAY_STATIC_URL}` : "");
const PUBLIC_URL = publicUrlRaw.endsWith("/") ? publicUrlRaw.slice(0, -1) : publicUrlRaw;

// Servir exclusivamente archivos multimedia públicos permitidos (audios TTS de widget e imágenes/vídeos de marketing)
const tempMediaDir = path.join(process.cwd(), "temp");
if (!fs.existsSync(tempMediaDir)) {
  try { fs.mkdirSync(tempMediaDir, { recursive: true }); } catch (_) {}
}
app.use("/marketing-media", (req: any, res: any, next: any) => {
  const rel = decodeURIComponent(String(req.path || "")).replace(/^\/+/, "");
  const isSafeMediaExt = /\.(?:mp3|mp4|jpg|jpeg|png|webp)$/i.test(rel);
  const isSafePrefix = /^(?:reply_|mkt_|raw_ai_|video_|reel_|post_)/i.test(path.basename(rel));
  if (!rel || rel.includes("..") || rel.includes("/") || rel.includes("\\") || !isSafeMediaExt || !isSafePrefix) {
    return res.status(403).send("Acceso no autorizado a recurso temporal.");
  }
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
}, express.static(tempMediaDir));

// Limpieza periódica en segundo plano de audios efímeros del widget/STT (>45 min)
if (!IS_HTTP_TEST_MODE) {
  const tempWidgetSweepTimer = setInterval(() => {
    try {
      if (!fs.existsSync(tempMediaDir)) return;
      const cutoff = Date.now() - 45 * 60 * 1000;
      for (const file of fs.readdirSync(tempMediaDir)) {
        if (!/^(?:reply_\d+_|widget_stt_)/i.test(file)) continue;
        const fullPath = path.join(tempMediaDir, file);
        const st = fs.statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      }
    } catch {}
  }, 30 * 60 * 1000);
  if (typeof (tempWidgetSweepTimer as any).unref === "function") {
    (tempWidgetSweepTimer as any).unref();
  }
}

function serveTemplatedPublicHtml(res: any, fileName: string, fallbackToIndex: boolean = false): void {
  const htmlPath = path.join(process.cwd(), "public", fileName);
  if (fs.existsSync(htmlPath)) {
    let html = fs.readFileSync(htmlPath, "utf8");
    html = html.replace(/{{BOT_USERNAME}}/g, botUsername);
    const customWa = String(process.env.SILVANIA_WHATSAPP_E164 || "").replace(/\D/g, "");
    if (customWa) html = html.replace(/34617524809/g, customWa);
    res.send(html);
    return;
  }
  if (fallbackToIndex) {
    serveTemplatedPublicHtml(res, "index.html", false);
    return;
  }
  res.status(404).send("Página no encontrada.");
}

// Servir Landing Page dinámica con Rate Limiting
app.get(["/", "/index.html"], rateLimiter(60, 60000), (req: any, res: any) => {
  trackWebPageView(req, "landing");
  try {
    serveTemplatedPublicHtml(res, "index.html");
  } catch (err: any) {
    console.error("Error sirviendo landing page:", err);
    res.status(500).send("Error interno.");
  }
});

// --- RUTAS DE FACTURACIÓN Y PASARELA DE PAGOS ---

// Redirección a pasarela de Stripe o activación asistida manual (hasta activar ENABLE_LIVE_CHECKOUT=true)
app.get("/checkout", rateLimiter(10, 60000), async (req: any, res: any) => {
  const userIdStr = req.query.userId;
  if (!userIdStr) {
    return res.status(400).send("Falta el parámetro userId.");
  }
  const userId = parseInt(userIdStr);
  if (isNaN(userId)) {
    return res.status(400).send("userId inválido.");
  }

  const requestedPlanKey = parseRequestedPaidPlanKey(req.query.plan as string);
  const tier = SILVANIA_PLAN_TIERS[requestedPlanKey];
  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

  trackEvent(ANALYTICS_EVENTS.CHECKOUT_STARTED, "stripe", userId, {
    plan: requestedPlanKey,
    liveCheckout: isLiveCheckoutEnabled(),
  });

  if (!isLiveCheckoutEnabled()) {
    notifyAdminPlanRequest(userId, requestedPlanKey, "Enlace /checkout (activación asistida)").catch(() => {});
    return res.send(renderAssistedActivationHtml({ baseUrl, userId, planKey: requestedPlanKey }));
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY!;
  try {
    const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" as any });
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "eur",
            product_data: {
              name: tier.title,
              description: tier.stripeDescription,
            },
            unit_amount: tier.unitAmountCents,
            recurring: {
              interval: "month",
            },
          },
          quantity: 1,
        },
      ],
      mode: "subscription",
      success_url: `${baseUrl}/success?userId=${userId}`,
      cancel_url: `${baseUrl}/cancel?userId=${userId}`,
      client_reference_id: userId.toString(),
      metadata: {
        userId: userId.toString(),
        plan: requestedPlanKey,
      },
    });

    res.redirect(session.url!);
  } catch (err: any) {
    console.error("❌ Error creando sesión de Stripe:", err.message);
    res.status(500).send(`Error iniciando checkout: ${err.message}`);
  }
});

// Simulador de pago interactivo (desactivado en público salvo ALLOW_MOCK_CHECKOUT=true)
app.get("/checkout-simulator", rateLimiter(30, 60000), (req: any, res: any) => {
  const userIdStr = req.query.userId;
  if (!userIdStr) {
    return res.status(400).send("Falta el parámetro userId.");
  }
  const userId = parseInt(userIdStr);
  if (isNaN(userId)) {
    return res.status(400).send("userId inválido.");
  }
  const simPlan = parseRequestedPaidPlanKey(req.query.plan as string);
  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  if (process.env.ALLOW_MOCK_CHECKOUT !== "true") {
    return res.send(renderAssistedActivationHtml({ baseUrl, userId, planKey: simPlan }));
  }
  const simTier = SILVANIA_PLAN_TIERS[simPlan];
  const simPlanTitle = simTier.title;
  const simPlanPrice = `${formatPriceEur(simTier.priceEur, true)} €`;

  res.send(`
    <html>
      <head>
        <title>Pasarela de Pago Segura (Simulador Stripe)</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&display=swap" rel="stylesheet">
        <style>
          :root {
            --bg-primary: #0a0e17;
            --bg-card: rgba(17, 24, 39, 0.7);
            --accent-cyan: #06b6d4;
            --accent-blue: #3b82f6;
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
            --border-color: rgba(255, 255, 255, 0.08);
          }
          body {
            font-family: 'Outfit', sans-serif;
            background-color: var(--bg-primary);
            color: var(--text-main);
            margin: 0;
            padding: 0;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            background: radial-gradient(circle at top right, rgba(59, 130, 246, 0.1), transparent),
                        radial-gradient(circle at bottom left, rgba(6, 182, 212, 0.1), transparent);
          }
          .card {
            background: var(--bg-card);
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            border: 1px solid var(--border-color);
            border-radius: 24px;
            padding: 40px;
            max-width: 450px;
            width: 90%;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
            text-align: center;
          }
          .logo {
            font-size: 2rem;
            font-weight: 800;
            background: linear-gradient(135deg, var(--accent-cyan), var(--accent-blue));
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            margin-bottom: 24px;
          }
          .amount {
            font-size: 3rem;
            font-weight: 800;
            color: var(--text-main);
            margin: 16px 0;
          }
          .amount span {
            font-size: 1.2rem;
            color: var(--text-muted);
            font-weight: 400;
          }
          .input-group {
            text-align: left;
            margin-bottom: 16px;
          }
          label {
            display: block;
            font-size: 0.85rem;
            color: var(--text-muted);
            margin-bottom: 6px;
            font-weight: 600;
          }
          input {
            width: 100%;
            box-sizing: border-box;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid var(--border-color);
            border-radius: 12px;
            padding: 12px 16px;
            color: var(--text-main);
            font-size: 1rem;
            transition: all 0.3s ease;
          }
          input:focus {
            outline: none;
            border-color: var(--accent-cyan);
            box-shadow: 0 0 10px rgba(6, 182, 212, 0.2);
          }
          .row {
            display: flex;
            gap: 16px;
          }
          .btn-pay {
            background: linear-gradient(135deg, var(--accent-cyan), var(--accent-blue));
            color: #ffffff;
            border: none;
            border-radius: 14px;
            padding: 16px;
            width: 100%;
            font-size: 1.1rem;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.3s ease;
            margin-top: 10px;
            box-shadow: 0 4px 15px rgba(6, 182, 212, 0.3);
          }
          .btn-pay:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 20px rgba(6, 182, 212, 0.5);
          }
          .btn-pay:active {
            transform: translateY(0);
          }
          .badge {
            background: rgba(234, 179, 8, 0.1);
            color: #eab308;
            border: 1px solid rgba(234, 179, 8, 0.2);
            border-radius: 20px;
            padding: 6px 12px;
            font-size: 0.8rem;
            display: inline-block;
            margin-bottom: 20px;
            font-weight: 600;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="badge">🛠️ MODO SIMULACIÓN ACTIVO</div>
          <div class="logo">SILVANIA AI</div>
          <div style="font-size: 1.1rem; font-weight: 600;">${simPlanTitle}</div>
          <div class="amount">${simPlanPrice}<span>/mes</span></div>
          <p style="color: var(--text-muted); font-size: 0.9rem; margin-bottom: 24px;">Esta es una pasarela de pago de simulación para desarrollo y pruebas. No se realizará ningún cargo real.</p>
          
          <form id="payment-form">
            <div class="input-group">
              <label>Número de Tarjeta (Ficticia)</label>
              <input type="text" value="4242 4242 4242 4242" disabled>
            </div>
            <div class="row">
              <div class="input-group" style="flex: 1;">
                <label>Vence</label>
                <input type="text" value="12 / 29" disabled>
              </div>
              <div class="input-group" style="flex: 1;">
                <label>CVC</label>
                <input type="text" value="123" disabled>
              </div>
            </div>
            <button type="submit" class="btn-pay" id="pay-btn">Confirmar Pago Simulado ⚡</button>
          </form>
        </div>
        
        <script>
          const form = document.getElementById('payment-form');
          const btn = document.getElementById('pay-btn');
          const userId = ${userId};
          const plan = "${simPlan}";
          
          form.addEventListener('submit', async (e) => {
            e.preventDefault();
            btn.disabled = true;
            btn.innerText = 'Procesando pago... ⏳';
            
            try {
              const res = await fetch('/api/mock-checkout-success', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ userId, plan })
              });
              
              const data = await res.json();
              if (data.success) {
                window.location.href = '/success?userId=' + userId;
              } else {
                alert('Error al simular el pago.');
                btn.disabled = false;
                btn.innerText = 'Confirmar Pago Simulado ⚡';
              }
            } catch (err) {
              alert('Error de conexión con el servidor.');
              btn.disabled = false;
              btn.innerText = 'Confirmar Pago Simulado ⚡';
            }
          });
        </script>
      </body>
    </html>
  `);
});

// Endpoint del simulador (solo activo si ALLOW_MOCK_CHECKOUT=true; evita auto-activación gratuita en producción)
app.post("/api/mock-checkout-success", rateLimiter(20, 60000), express.json(), async (req: any, res: any) => {
  if (process.env.ALLOW_MOCK_CHECKOUT !== "true") {
    return res.status(403).json({ success: false, error: "Simulador desactivado. Activación manual por el equipo Silvania." });
  }
  const { userId, plan } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: "Falta userId" });
  }
  const normalizedPlan = parseRequestedPaidPlanKey(plan);
  try {
    await dbService.createOrUpdateSubscription(userId, "active", "cus_mock_" + userId, "sub_mock_" + userId, null, normalizedPlan);
    const planText = SILVANIA_PLAN_TIERS[normalizedPlan].shortLabel;
    try {
      await bot.api.sendMessage(userId, `🎉 **¡Suscripción Activada!**\n\nGracias por suscribirte al ${planText}.\n\nTu cuenta ha sido desbloqueada por completo y ya puedes utilizar todas las herramientas incluidas en tu plan.`);
    } catch (err: any) {
      console.error("❌ Error enviando alerta de pago a Telegram:", err.message);
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error("❌ Error activando suscripción simulada:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Webhook de Stripe (Verificación estricta de firma en producción)
app.post("/stripe-webhook", express.raw({ type: "application/json" }), async (req: any, res: any) => {
  const sig = req.headers["stripe-signature"];
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  const stripeKey = String(process.env.STRIPE_SECRET_KEY || "").trim();
  const allowUnsignedLocalMock =
    process.env.ALLOW_MOCK_CHECKOUT === "true" &&
    process.env.NODE_ENV !== "production" &&
    !webhookSecret &&
    !sig;
  let event: any;

  try {
    if (webhookSecret && sig && stripeKey) {
      const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" as any });
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else if (allowUnsignedLocalMock) {
      event = JSON.parse(req.body.toString());
    } else {
      return res.status(400).send("Webhook Error: Firma stripe-signature o STRIPE_WEBHOOK_SECRET requerida.");
    }
  } catch (err: any) {
    console.error("❌ Error verificando firma de webhook de Stripe:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`🔔 Evento Stripe recibido: ${event.type}`);

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        const userIdStr = session.client_reference_id;
        const stripeCustomerId = session.customer;
        const stripeSubscriptionId = session.subscription;
        const contractedPlan = parseRequestedPaidPlanKey(session.metadata?.plan);

        if (userIdStr) {
          const userId = parseInt(userIdStr, 10);
          await dbService.createOrUpdateSubscription(userId, "active", stripeCustomerId, stripeSubscriptionId, null, contractedPlan);
          trackEvent(ANALYTICS_EVENTS.CHECKOUT_COMPLETED, "stripe", userId, { stripeCustomerId, plan: contractedPlan });
          const planLabel = SILVANIA_PLAN_TIERS[contractedPlan].shortLabel;
          const newCaps = await resolveUserCapabilities(userId).catch(() => null);
          if (newCaps) syncTelegramCommandMenuForUser(userId, newCaps).catch(() => {});
          try {
            await bot.api.sendMessage(userId, `🎉 **¡Suscripción Activada!**\n\nGracias por suscribirte al ${planLabel}.\n\nTu cuenta ha sido desbloqueada por completo y ya puedes interactuar de nuevo con todas tus capacidades.`);
          } catch (err: any) {
            console.error("❌ Error enviando alerta de pago a Telegram:", err.message);
          }
        }
        break;
      }
      case "invoice.payment_succeeded": {
        const invoice = event.data.object;
        const stripeCustomerId = invoice.customer;
        const stripeSubscriptionId = invoice.subscription;
        if (stripeCustomerId) {
          const userId = await dbService.getUserIdByStripeCustomerId(stripeCustomerId);
          if (userId) {
            await dbService.createOrUpdateSubscription(userId, "active", stripeCustomerId, stripeSubscriptionId, null);
            const newCaps = await resolveUserCapabilities(userId).catch(() => null);
            if (newCaps) syncTelegramCommandMenuForUser(userId, newCaps).catch(() => {});
            console.log(`✅ Suscripción de actor=${formatSafeUserAlias(userId)} confirmada/renovada.`);
          }
        }
        break;
      }
      case "invoice.payment_failed": {
        const invoice = event.data.object;
        const stripeCustomerId = invoice.customer;
        const stripeSubscriptionId = invoice.subscription;
        if (stripeCustomerId) {
          const userId = await dbService.getUserIdByStripeCustomerId(stripeCustomerId);
          if (userId) {
            await dbService.createOrUpdateSubscription(userId, "past_due", stripeCustomerId, stripeSubscriptionId, null);
            const newCaps = await resolveUserCapabilities(userId).catch(() => null);
            if (newCaps) syncTelegramCommandMenuForUser(userId, newCaps).catch(() => {});
            await bot.api.sendMessage(
              userId,
              "⚠️ **Problema con tu renovación**\n\nNo hemos podido completar el cobro de tu suscripción. Revisa tu método de pago para mantener activas las herramientas y canales."
            ).catch(() => {});
          }
        }
        break;
      }
      case "customer.subscription.updated": {
        const sub = event.data.object;
        const stripeSubscriptionId = sub.id;
        const stripeCustomerId = typeof sub.customer === "string" ? sub.customer : null;
        if (stripeSubscriptionId) {
          const userId = await dbService.getUserIdByStripeSubscriptionId(stripeSubscriptionId);
          if (userId) {
            const rawStatus = String(sub.status || "active").toLowerCase();
            const mappedStatus =
              rawStatus === "active" || rawStatus === "trialing" || rawStatus === "past_due" || rawStatus === "canceled"
                ? rawStatus
                : rawStatus === "unpaid" || rawStatus === "incomplete_expired"
                  ? "canceled"
                  : "past_due";
            await dbService.createOrUpdateSubscription(userId, mappedStatus, stripeCustomerId, stripeSubscriptionId, null);
            const newCaps = await resolveUserCapabilities(userId).catch(() => null);
            if (newCaps) syncTelegramCommandMenuForUser(userId, newCaps).catch(() => {});
          }
        }
        break;
      }
      case "customer.subscription.deleted": {
        const sub = event.data.object;
        const stripeSubscriptionId = sub.id;
        const stripeCustomerId = typeof sub.customer === "string" ? sub.customer : null;
        if (stripeSubscriptionId) {
          const userId = await dbService.getUserIdByStripeSubscriptionId(stripeSubscriptionId);
          if (userId) {
            await dbService.createOrUpdateSubscription(userId, "canceled", stripeCustomerId, stripeSubscriptionId, null);
            const newCaps = await resolveUserCapabilities(userId).catch(() => null);
            if (newCaps) syncTelegramCommandMenuForUser(userId, newCaps).catch(() => {});
            trackEvent(ANALYTICS_EVENTS.SUBSCRIPTION_CANCELED, "stripe", userId, { stripeSubscriptionId });
            try {
              await bot.api.sendMessage(userId, `⚠️ **Suscripción Cancelada**\n\nTu suscripción ha sido cancelada. Al expirar el periodo en curso tu cuenta pasará automáticamente al Modo Gratuito Conversacional (sin herramientas Workspace ni OCR) salvo que la reactives.\n\nSi crees que esto es un error, contacta con soporte.`);
            } catch (err: any) {
              console.error("❌ Error enviando alerta de cancelación a Telegram:", err.message);
            }
          }
        }
        break;
      }
    }
  } catch (err: any) {
    console.error("❌ Error de procesamiento en webhook:", err.message);
  }

  res.json({ received: true });
});

// Webhook Nivel 2: Ingesta de mensajes de prospectos de LinkedIn (SetterLink AI / Chrome Extension / Simulador)
app.post("/api/setter/incoming-message", rateLimiter(60, 60000), express.json(), async (req: any, res: any) => {
  try {
    if (!isValidInboundWebhookSecret(req, process.env.SETTER_WEBHOOK_SECRET || process.env.API_SHARED_SECRET)) {
      return res.status(401).json({ error: "No autorizado: secreto de webhook inválido." });
    }
    const rawBody = req.body || {};
    const leadName = sanitizeControlChars(rawBody.leadName, 120);
    const leadRole = sanitizeControlChars(rawBody.leadRole || "Profesional B2B", 120);
    const messageText = sanitizeControlChars(rawBody.messageText, 2500);
    const leadProfileUrl = rawBody.leadProfileUrl ? sanitizeControlChars(rawBody.leadProfileUrl, 300) : undefined;
    const personaKey = rawBody.personaKey ? sanitizeControlChars(rawBody.personaKey, 60) : undefined;
    const chatId = rawBody.chatId;
    if (!leadName || !messageText) {
      return res.status(400).json({ error: "leadName and messageText are required" });
    }
    const threat = checkMaliciousPattern(leadName) || checkMaliciousPattern(messageText);
    if (threat) {
      await handleSecurityAlert(0, `SetterWebhook:${leadName}`, threat, { skipEmail: true });
      return res.status(400).json({ error: "Contenido bloqueado por seguridad." });
    }
    const adminId = (typeof chatId === "number" && chatId > 0 ? chatId : 0) || config.marketing?.adminIds?.[0] || 1572946817;
    const { leadSetter } = await import("./services/leadSetter.js");
    const pending = await leadSetter.createPendingLeadReply({
      leadName,
      leadRole: leadRole || "Profesional B2B",
      leadProfileUrl,
      messageText,
      personaKey,
      chatId: adminId
    });
    await leadSetter.sendApprovalAlert(bot, adminId, pending);
    trackEvent(ANALYTICS_EVENTS.UNIPILE_LEAD_INBOUND, "modules", adminId, {
      source: "setter_incoming",
    });
    return res.json({ success: true, pendingId: pending.id });
  } catch (err: any) {
    console.error("❌ Error en webhook incoming-message:", err);
    return res.status(500).json({ error: "Error procesando mensaje entrante." });
  }
});

// Páginas de resultado tras vinculación Hosted Auth de Unipile (WhatsApp / LinkedIn)
app.get("/unipile/connected", (_req: any, res: any) => {
  res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Canal Conectado — Silvania AI</title></head>
  <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background: #0b0f19; color: #f3f4f6; margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
    <div style="background: rgba(17, 24, 39, 0.85); padding: 40px; border-radius: 20px; border: 1px solid rgba(16,185,129,0.3); max-width: 520px;">
      <h1 style="color: #10b981; margin-bottom: 16px;">✅ ¡Canal Conectado a Silvania!</h1>
      <p style="color: #cbd5e1; font-size: 1.05rem; margin-bottom: 16px;">Tu cuenta se ha vinculado correctamente de forma segura.</p>
      <p style="color: #94a3b8; font-size: 0.95rem;">Ya puedes cerrar esta ventana y volver a Telegram para usar <strong>/setter config</strong> y elegir modo <strong>/setter modo</strong>.</p>
    </div>
  </body></html>`);
});

app.get("/unipile/error", (_req: any, res: any) => {
  res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Error de Conexión — Silvania AI</title></head>
  <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background: #0b0f19; color: #f3f4f6; margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
    <div style="background: rgba(17, 24, 39, 0.85); padding: 40px; border-radius: 20px; border: 1px solid rgba(239,68,68,0.3); max-width: 520px;">
      <h1 style="color: #f87171; margin-bottom: 16px;">⚠️ No se completó la vinculación</h1>
      <p style="color: #cbd5e1; font-size: 1rem;">Vuelve a Telegram y solicita un nuevo enlace ejecutando <strong>/whatsapp</strong>.</p>
    </div>
  </body></html>`);
});

// Webhook Unipile (LinkedIn / Instagram / WhatsApp / Email):
// 1) Callback de vinculación / desconexión (`notify_url` / `account_status`) -> actualiza unipile_accounts y alerta por Telegram
// 2) Mensajes entrantes -> enrutado multi-cliente por `account_id` -> HITL/Auto en Telegram -> Envío + Google Calendar
app.post("/api/unipile/webhook", rateLimiter(120, 60000), express.json(), async (req: any, res: any) => {
  try {
    const { unipileService, evaluateUnipileWebhookPolicy } = await import("./services/unipileService.js");
    const rawEv = String(req.body?.event || req.body?.type || (req.body?.AccountStatus ? "account_status" : "") || "unknown");
    const rawAcc = String(req.body?.account_id || req.body?.accountId || req.body?.AccountStatus?.account_id || "");
    const rawStatus = String(req.body?.status || req.body?.AccountStatus?.message || "");
    console.log(`📩 [Unipile Webhook] event=${rawEv} account=${rawAcc || "-"} status=${rawStatus || "-"}`);

    // 1A. Callback de alta / reconexión Hosted Auth (QR WhatsApp o LinkedIn): autenticado vía firma HMAC independiente (verifyUnipileBindName)
    const hostedEv = unipileService.parseHostedAuthCallback(req.body);
    if (hostedEv) {
      const existingOwner = dbService.getUserIdByUnipileAccount(hostedEv.accountId);
      if (existingOwner && existingOwner !== hostedEv.userId) {
        console.warn(`🚨 [Unipile Webhook] Intento de reasignación de account=${hostedEv.accountId} rechazado.`);
        return res.status(403).json({ error: "Conflicto de propiedad de canal." });
      }
      dbService.upsertUnipileAccount(
        hostedEv.accountId,
        hostedEv.userId,
        hostedEv.provider,
        hostedEv.label || `${hostedEv.provider} (${hostedEv.userId})`,
        "active"
      );
      trackEvent(ANALYTICS_EVENTS.UNIPILE_ACCOUNT_LINKED, "modules", hostedEv.userId, {
        provider: hostedEv.provider,
        accountId: hostedEv.accountId,
        status: hostedEv.status
      });

      const maxSlots = Math.max(1, parseInt(process.env.UNIPILE_MAX_ACCOUNTS || "10", 10) || 10);
      const activeCount = dbService.countActiveUnipileAccounts();

      await safeSendMessage(
        bot,
        hostedEv.userId,
        `✅ **¡${hostedEv.provider} vinculado correctamente con Silvania!**\n\n` +
        `🔑 **ID de canal:** \`${hostedEv.accountId}\`\n` +
        `🤖 Los mensajes entrantes llegarán aquí a Telegram para que los apruebes en 1 clic (o en modo autónomo).\n\n` +
        `👉 **Siguientes pasos recomendados:**\n` +
        `1. Configura tu negocio/clínica con \`/setter config\`\n` +
        `2. Elige modo HITL o Autónomo con \`/setter modo\``
      ).catch(() => {});

      const primaryAdmin = config.marketing?.adminIds?.[0] || 1572946817;
      if (hostedEv.userId !== primaryAdmin) {
        await safeSendMessage(
          bot,
          primaryAdmin,
          `🆕 **Nueva cuenta Unipile vinculada**\n` +
          `👤 Usuario TG: \`${hostedEv.userId}\`\n` +
          `📡 Canal: \`${hostedEv.provider}\` (\`${hostedEv.accountId}\`)\n` +
          `📊 Cupo Unipile usado: **${activeCount} / ${maxSlots}**`
        ).catch(() => {});
      }

      return res.json({
        success: true,
        event: "account_linked",
        userId: hostedEv.userId,
        provider: hostedEv.provider,
        accountId: hostedEv.accountId
      });
    }

    const whPolicy = evaluateUnipileWebhookPolicy({
      headers: req.headers,
      envSecret: process.env.UNIPILE_WEBHOOK_SECRET,
      strictMode: String(process.env.UNIPILE_WEBHOOK_STRICT || "").trim().toLowerCase() === "true",
    });
    if (whPolicy.rejectWith401) {
      return res.status(401).json({ error: "No autorizado: firma Unipile inválida." });
    }

    // 1B. Callback de desconexión / QR caducado (CREDENTIALS, STOPPED, ERROR, DELETED)
    const disconnectEv = unipileService.parseAccountStatusDisconnect(req.body);
    if (disconnectEv) {
      const primaryAdmin = config.marketing?.adminIds?.[0] || 1572946817;
      const mappedOwner = dbService.getUserIdByUnipileAccount(disconnectEv.accountId);
      const ownerId = disconnectEv.userId || mappedOwner || 0;
      if (!ownerId) {
        console.warn(`ℹ️ [Unipile Webhook] Desconexión ignorada para account desconocido (${formatSafeOpaqueRef(disconnectEv.accountId, "acc")})`);
        return res.json({ ignored: true, reason: "unmapped_account_disconnect" });
      }
      dbService.upsertUnipileAccount(
        disconnectEv.accountId,
        ownerId,
        disconnectEv.provider,
        null,
        "disconnected"
      );
      console.warn(`⚠️ [Unipile Webhook] Cuenta desconectada: ${formatSafeOpaqueRef(disconnectEv.accountId, "acc")} (${disconnectEv.provider}) status=${disconnectEv.status}`);

      // Evento proactivo deduplicado (Fase C): recordatorio en cola si la desconexión persiste
      dispatchProactiveBusinessEvent(
        {
          userId: ownerId,
          eventType: "channel_error",
          entityId: disconnectEv.accountId,
          title: `Error o desconexión en canal ${disconnectEv.provider}`,
          details: `Tu sesión ${disconnectEv.provider} quedó en estado ${disconnectEv.status || "desconectado"}. Reconéctala con /whatsapp para no perder mensajes.`,
        },
        buildBackgroundTaskDeps()
      ).catch(() => {});

      const reconnectKb = new InlineKeyboard().text("🔄 Reconectar WhatsApp (QR)", "quick_connect_whatsapp");
      const alertText =
        `⚠️ Tu sesión de ${disconnectEv.provider} (${disconnectEv.accountId}) se ha desconectado [${disconnectEv.status}].\n\n` +
        `Es necesario volver a escanear el QR para seguir recibiendo y enviando mensajes.\n` +
        `Pulsa el botón de abajo o escribe /whatsapp.`;

      await bot.api.sendMessage(ownerId, alertText, { reply_markup: reconnectKb }).catch(() => {});
      if (ownerId !== primaryAdmin) {
        await safeSendMessage(
          bot,
          primaryAdmin,
          `⚠️ **Sesión Unipile desconectada**\n• Usuario: \`${ownerId}\`\n• Cuenta: \`${disconnectEv.accountId}\` (${disconnectEv.provider})\n• Estado: \`${disconnectEv.status}\``
        ).catch(() => {});
      }

      return res.json({
        success: true,
        event: "account_disconnected",
        accountId: disconnectEv.accountId,
        status: disconnectEv.status,
      });
    }

    // 2. Webhook de mensaje entrante (WhatsApp, LinkedIn, Instagram, Email — texto o nota de voz)
    const parsed = unipileService.parseWebhookPayload(req.body);
    if (!parsed) {
      console.log(`ℹ️ [Unipile Webhook] Evento ignorado (${rawEv})`);
      return res.json({ ignored: true, reason: "non_message_or_empty" });
    }
    if (parsed.isSelf) {
      console.log(`ℹ️ [Unipile Webhook] Auto-eco saliente ignorado (account=${formatSafeOpaqueRef(parsed.accountId, "acc")} chat=${formatSafeOpaqueRef(parsed.chatId, "wa")})`);
      return res.json({ ignored: true, reason: "self_echo" });
    }
    console.log(
      `💬 [Unipile Webhook] Inbound ${parsed.provider} chat=${formatSafeOpaqueRef(parsed.chatId, "wa")} sender=${formatSafeOpaqueRef(parsed.senderProviderId || parsed.senderId || "-", "snd")} voice=${Boolean(parsed.isVoiceMessage)}`
    );

    if (!parsed.accountId) {
      console.warn(`⚠️ [Unipile Webhook] Mensaje entrante sin account_id; ignorado.`);
      return res.json({ ignored: true, reason: "unmapped_account" });
    }
    const targetUserId = dbService.getUserIdByUnipileAccount(parsed.accountId);
    if (!targetUserId) {
      console.warn(`⚠️ [Unipile Webhook] account=${formatSafeOpaqueRef(parsed.accountId, "acc")} no mapeado en servidor; ignorado.`);
      return res.json({ ignored: true, reason: "unmapped_account" });
    }

    let effectiveText = parsed.messageText;
    let inboundWasAudio = false;

    if (parsed.isVoiceMessage && parsed.audioAttachment) {
      inboundWasAudio = true;
      const { whatsappVoiceService } = await import("./services/whatsappVoice.js");
      const sttRes = await whatsappVoiceService.transcribeInboundAudio({
        chatId: parsed.chatId,
        messageId: parsed.messageId,
        accountId: parsed.accountId,
        audioAttachment: parsed.audioAttachment,
      });

      if (!sttRes.ok || !sttRes.text) {
        const errReply = sttRes.userErrorMessage || "No he podido escuchar bien el audio, ¿me lo escribes o lo reenvías?";
        await unipileService.sendWhatsAppText(parsed.chatId, errReply, parsed.accountId).catch(() => {});
        await safeSendMessage(
          bot,
          targetUserId,
          `⚠️ **Nota de voz en WhatsApp no transcrita** (${parsed.senderName})\nMotivo: \`${sttRes.reason || "stt_error"}\`\nSe envió aviso automático pidiendo que lo escriba o reenvíe.`
        ).catch(() => {});
        return res.json({
          success: false,
          reason: sttRes.reason || "stt_error",
          channel: parsed.provider,
        });
      }

      effectiveText = parsed.messageText
        ? `${parsed.messageText}\n${sttRes.text}`
        : sttRes.text;
    }

    const recentInboundWaChats: Map<
      number,
      Array<{ chatId: string; senderName: string; senderProviderId?: string; at: number }>
    > = ((globalThis as any).__silvaniaRecentWaChats ||= new Map());

    if (parsed.provider === "WHATSAPP" && parsed.chatId && !parsed.chatId.startsWith("sim_")) {
      const list = recentInboundWaChats.get(targetUserId) || [];
      const filtered = list.filter((x) => x.chatId !== parsed.chatId);
      filtered.unshift({
        chatId: parsed.chatId,
        senderName: parsed.senderName,
        senderProviderId: parsed.senderProviderId,
        at: Date.now(),
      });
      recentInboundWaChats.set(targetUserId, filtered.slice(0, 10));
    }

    let isOwnerWa = false;
    if (parsed.provider === "WHATSAPP") {
      if (!whPolicy.allowPrivilegedOwner) {
        console.warn("🔒 [Unipile Webhook] Modo dueño / runAgent deshabilitado (UNIPILE_WEBHOOK_SECRET faltante o no validado).");
      } else {
        const allowEnvPhones = isMetricsAdminUser(targetUserId);
        isOwnerWa = dbService.isAuthorizedWhatsAppOwner(targetUserId, parsed.chatId, parsed.senderProviderId, [], {
          includeEnvPhones: allowEnvPhones,
        });
        if (!isOwnerWa) {
          const hasSavedOwners =
            dbService.listWhatsAppOwnerIdentifiers(targetUserId).length > 0 ||
            (allowEnvPhones && Boolean(String(process.env.WHATSAPP_OWNER_PHONES || "").trim()));
          if (hasSavedOwners) {
            const resolvedCandidates = await unipileService
              .resolveWhatsAppChatPhones(parsed.chatId, parsed.senderId)
              .catch(() => [] as string[]);
            if (
              resolvedCandidates.length > 0 &&
              dbService.isAuthorizedWhatsAppOwner(targetUserId, parsed.chatId, parsed.senderProviderId, resolvedCandidates, {
                includeEnvPhones: allowEnvPhones,
              })
            ) {
              dbService.addWhatsAppOwnerIdentifier(targetUserId, parsed.chatId, `Auto (${parsed.senderName})`);
              if (parsed.senderProviderId) {
                dbService.addWhatsAppOwnerIdentifier(targetUserId, parsed.senderProviderId, `LID (${parsed.senderName})`);
              }
              isOwnerWa = true;
              console.log(
                `👑 [Unipile Webhook] Chat @lid ${formatSafeOpaqueRef(parsed.chatId, "wa")} resuelto automáticamente como Dueño (actor=${formatSafeUserAlias(targetUserId)})`
              );
            }
          }
        }
        if (isOwnerWa && !allowEnvPhones) {
          const ownerCaps = await resolveUserCapabilities(targetUserId).catch(() => null);
          if (!ownerCaps || !hasExternalChannelsAccess(ownerCaps)) {
            isOwnerWa = false;
          }
        }
      }
    }

    if (isOwnerWa) {
      const [{ whatsappVoiceService, formatWhatsAppReplyText }] = await Promise.all([
        import("./services/whatsappVoice.js"),
      ]);
      const trimmedOwnerMsg = effectiveText.trim();
      const isWaSlashCmd = /^\/whatsapp\b/i.test(trimmedOwnerMsg);
      const waMktMatch = trimmedOwnerMsg.match(
        /(?:^|\s)\/(marketing|marketin|marketingstudio|campa[ñn]a|campaign)(?:\s+([\s\S]*))?$/i
      );

      let agentReply: string;
      let waForceReadAloud = false;
      const waReadAloud = !isWaSlashCmd && !waMktMatch ? parseReadAloudPreviousMessageIntent(trimmedOwnerMsg) : { matched: false, alsoText: false };
      if (waReadAloud.matched) {
        const lastAssistant = await dbService.getLastAssistantMessage(targetUserId);
        if (!lastAssistant) {
          agentReply = "ℹ️ No tengo una respuesta anterior reciente para leer en voz alta. Pídeme primero lo que necesites.";
        } else {
          agentReply = lastAssistant;
          waForceReadAloud = true;
        }
      } else {
        const waBgCtrl = !isWaSlashCmd && !waMktMatch
          ? await handleOwnerBackgroundControlMessage(
              {
                userId: targetUserId,
                text: trimmedOwnerMsg,
                channel: "whatsapp",
                chatId: parsed.chatId,
              },
              buildBackgroundTaskDeps()
            )
          : { handled: false };

        if (waBgCtrl.handled && waBgCtrl.replyText) {
          agentReply = waBgCtrl.replyText;
        } else if (isWaSlashCmd) {
          agentReply =
            "👑 Tu WhatsApp personal ya está vinculado y autorizado como Dueño de CoreAgent (no necesitas escanear QR ni ejecutar /whatsapp aquí).\n\n" +
            "Los comandos con barra (/) se configuran en Telegram (@Silvania_Core_Agent_Bot). Aquí en WhatsApp háblame directamente en lenguaje natural (texto o nota de voz).\n\n" +
            "Ejemplos que ya puedes pedirme aquí ahora mismo:\n" +
            "• \"Lista mis últimos correos\"\n" +
            "• \"Crea una cita mañana a las 10:00\"\n" +
            "• \"Hazme un presupuesto dental para Laura según mi tabla de leads\"";
        } else if (waMktMatch) {
          const mktCmdName = waMktMatch[1].toLowerCase();
          const rawMktArgs = (waMktMatch[2] || "").trim();
          const normalizedArgs = /^(?:campa[ñn]a|campaign)$/i.test(mktCmdName)
            ? (rawMktArgs ? `campaña ${rawMktArgs}` : "campaña")
            : rawMktArgs;
          agentReply = await dispatchOwnerMarketingFromWhatsApp(targetUserId, normalizedArgs);
        } else {
          agentReply = await runAgent(targetUserId, effectiveText, {
            inboundWasAudio,
            channel: "whatsapp",
            authorizedRecipient: parsed.chatId,
          });
        }
      }

      const formattedText = formatWhatsAppReplyText(agentReply || "Listo.");
      const forceVoice =
        waForceReadAloud ||
        /\b(?:con\s+voz|nota\s+de\s+voz|nota\s+de\s+audio|en\s+audio|por\s+audio|respuesta\s+hablada|en\s+voz\s+alta|por\s+voz|m[aá]ndame\s+(?:un\s+)?audio|env[ií]a(?:me)?\s+(?:un\s+)?audio|d[ií]melo\s+(?:por|con)\s+(?:voz|audio)|responde\s+con\s+(?:voz|audio)|l[eé]eme(?:lo|la)?|l[eé]e(?:lo|la)?(?:\s+en\s+voz\s+alta)?|rep[ií]telo\s+(?:por|con)\s+(?:voz|audio)|dame\s+(?:la\s+respuesta|eso|el\s+resumen)\s+(?:hablad[oa]|en\s+(?:voz|audio)))\b/i.test(
          effectiveText
        );
      const userVoice = await dbService.getUserVoice(targetUserId).catch(() => "Alvaro");
      const waRes = await whatsappVoiceService.sendReplyWithOptionalVoice({
        chatId: parsed.chatId,
        text: formattedText,
        channel: "WHATSAPP",
        accountId: parsed.accountId,
        inboundWasAudio,
        forceVoice,
        userId: targetUserId,
        voiceName: userVoice,
      });
      console.log(
        `👑 [Unipile Webhook] CoreAgent dueño respondió en WhatsApp actor=${formatSafeUserAlias(targetUserId)} chat=${formatSafeOpaqueRef(parsed.chatId, "wa")} textSent=${waRes.textSent} voiceSent=${waRes.voiceSent}`
      );
      await sendPendingWhatsAppGeneratedDocuments(targetUserId, parsed.chatId, parsed.accountId);
      if (!waRes.textSent) {
        await safeSendMessage(
          bot,
          targetUserId,
          `⚠️ **CoreAgent procesó tu orden de WhatsApp, pero falló el envío por Unipile (${waRes.textError}):**\n\n${agentReply}`
        ).catch(() => {});
      }
      return res.json({
        success: waRes.textSent,
        mode: "owner_coreagent",
        userId: targetUserId,
        channel: "WHATSAPP",
        inboundWasAudio,
        voiceSent: waRes.voiceSent,
      });
    }

    const cleanInboundText = sanitizeControlChars(effectiveText, 3000);
    const inboundThreat = checkMaliciousPattern(cleanInboundText);
    if (inboundThreat && !isOwnerWa) {
      await handleSecurityAlert(targetUserId, `Unipile:${parsed.senderName}`, inboundThreat, { skipEmail: true });
      return res.json({ ignored: true, reason: "security_blocked" });
    }

    if (!isMetricsAdminUser(targetUserId)) {
      const targetCaps = await resolveUserCapabilities(targetUserId).catch(() => null);
      if (!targetCaps || (!hasExternalChannelsAccess(targetCaps) && !targetCaps.modules.setter)) {
        console.log(`🔒 [Unipile Webhook] Setter bloqueado para actor=${formatSafeUserAlias(targetUserId)} (plan ${targetCaps?.planKey || "free"} sin Pro/Setter).`);
        return res.json({ ignored: true, reason: "plan_inactive" });
      }
    }

    const { leadSetter } = await import("./services/leadSetter.js");
    const pending = await leadSetter.createPendingLeadReply({
      leadName: sanitizeControlChars(parsed.senderName, 120),
      leadRole: sanitizeControlChars(parsed.senderRole || (parsed.provider === "WHATSAPP" ? "Contacto WhatsApp" : "Profesional B2B"), 120),
      leadProfileUrl: parsed.senderProfileUrl,
      messageText: cleanInboundText,
      chatId: targetUserId,
      unipileChatId: parsed.chatId,
      accountId: parsed.accountId,
      inboundWasAudio,
      channel: parsed.provider,
    });
    await leadSetter.processIncomingLeadMessage(bot, targetUserId, pending);
    trackEvent(ANALYTICS_EVENTS.UNIPILE_LEAD_INBOUND, "modules", targetUserId, {
      channel: parsed.provider,
      pilotAgentId: "silvania",
      inboundWasAudio,
    });
    return res.json({
      success: true,
      pendingId: pending.id,
      userId: targetUserId,
      channel: parsed.provider,
      pilotAgentId: "silvania",
      inboundWasAudio,
      mode: leadSetter.getSetterMode(targetUserId)
    });
  } catch (err: any) {
    console.error("❌ Error en webhook /api/unipile/webhook:", err);
    return res.status(500).json({ error: err.message });
  }
});

// CORS para Widget Web Embebible ("Habla con Silvania") y audios de voz
app.use(["/api/widget", "/widget.js", "/marketing-media"], (req: any, res: any, next: any) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Registro ligero al abrir el Widget Web ("Habla con Silvania")
app.post("/api/widget/open", rateLimiter(60, 60000), express.json({ limit: "8kb" }), (req: any, res: any) => {
  try {
    const { agentId, sessionId } = req.body || {};
    const rawAgent = sanitizeControlChars(agentId || "silvania", 40);
    const safeSession = sessionId && /^[a-zA-Z0-9_-]{6,64}$/.test(String(sessionId)) ? String(sessionId) : undefined;
    trackEvent(ANALYTICS_EVENTS.WEB_WIDGET_OPEN, "web", buildWebActorId(req, safeSession), {
      agentId: /^[a-zA-Z0-9_-]{1,40}$/.test(rawAgent) ? rawAgent : "invalid"
    });
  } catch {}
  return res.json({ ok: true });
});

// Transcripción STT de audio del Widget Web para navegadores sin Web SpeechRecognition (ej. iOS Safari)
app.post("/api/widget/stt", rateLimiter(30, 60000), express.json({ limit: "6mb" }), async (req: any, res: any) => {
  let tmpPath = "";
  try {
    const { audioBase64, mimeType } = req.body || {};
    const raw = String(audioBase64 || "").trim();
    if (!raw) {
      return res.status(400).json({ success: false, error: "Falta audio." });
    }
    const base64Body = raw.includes(",") ? raw.split(",")[1] || "" : raw;
    const buffer = Buffer.from(base64Body, "base64");
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ success: false, error: "Audio vacío o demasiado grande." });
    }

    const { resolveAudioExtension } = await import("./services/whatsappVoice.js");
    const ext = resolveAudioExtension(mimeType || "audio/webm");
    if (!fs.existsSync(config.tempDir)) fs.mkdirSync(config.tempDir, { recursive: true });
    tmpPath = path.join(config.tempDir, `widget_stt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
    fs.writeFileSync(tmpPath, buffer);

    const rawText = String((await llmService.transcribe(tmpPath)) || "").trim();
    const cleaned = sanitizeControlChars(correctTranscription(rawText), 1500);
    if (!cleaned || /^no pude entender el mensaje de voz\.?$/i.test(cleaned)) {
      return res.status(422).json({ success: false, error: "Audio no inteligible." });
    }
    const sttThreat = checkWebWidgetThreat(cleaned, "audio transcrito");
    if (sttThreat) {
      await handleSecurityAlert(0, "WidgetSTT", sttThreat, { skipEmail: true });
      return res.status(400).json({ success: false, error: "Audio bloqueado por motivos de seguridad." });
    }
    return res.json({ success: true, text: cleaned });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: "No se pudo transcribir el audio ahora." });
  } finally {
    try {
      if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
});

// Consulta de huecos (simulada en demos públicas /demo/*; Calendar real en cliente autorizado o widget oficial)
app.get("/api/widget/slots", rateLimiter(60, 60000), async (req: any, res: any) => {
  try {
    const rawAgentId = sanitizeControlChars(req.query?.agentId || "silvania", 40);
    const widgetToken = sanitizeControlChars(req.query?.widgetToken || req.headers?.["x-widget-token"] || "", 300);
    const defaultAdminId = config.marketing?.adminIds?.[0] || 1572946817;
    const {
      isExplicitWidgetAgentIdKnown,
      resolvePilotWidgetProfile,
      authorizeWidgetProfileAccess,
    } = await import("./config/pilotWidgets.js");
    if (!isExplicitWidgetAgentIdKnown(rawAgentId)) {
      return res.status(404).json({ success: false, error: "Asistente no encontrado." });
    }
    const pilot = resolvePilotWidgetProfile(rawAgentId, defaultAdminId);
    const authz = await authorizeWidgetProfileAccess(pilot, widgetToken);
    if (!authz.allowed) {
      return res.status(authz.statusCode).json({ success: false, error: authz.error || "Asistente no autorizado." });
    }

    const count = Math.min(Math.max(Number.parseInt(String(req.query?.count || "4"), 10) || 4, 1), 8);
    const { calendarFindFreeSlots } = await import("./tools/calendar.js");
    const slotsRes = pilot.isPublicDemo
      ? await calendarFindFreeSlots(0, {
          count,
          durationMinutes: 30,
          daysAhead: 10,
          allowSameDay: false,
          preferDifferentDays: count <= 3,
          eventsOverride: [],
        })
      : await calendarFindFreeSlots(pilot.calendarOwnerUserId, {
          count,
          durationMinutes: 30,
          daysAhead: 10,
          allowSameDay: false,
          preferDifferentDays: count <= 3,
        });
    return res.json({
      success: true,
      agentId: pilot.agentId,
      simulated: Boolean(pilot.isPublicDemo),
      verifiedWithCalendar: pilot.isPublicDemo ? false : slotsRes.verifiedWithCalendar,
      slots: slotsRes.slots.map((s) => ({
        start: s.startIso,
        end: s.endIso,
        dateYmd: s.dateYmd,
        timeHm: s.timeHm,
        label: s.label,
      })),
    });
  } catch (err: any) {
    console.error("❌ Error en /api/widget/slots:", err.message);
    return res.status(500).json({ success: false, error: "Error consultando disponibilidad." });
  }
});

// Widget Web "Habla con Silvania", Demos Simuladas y Clientes Autorizados
app.post("/api/widget/chat", rateLimiter(40, 60000), express.json({ limit: "32kb" }), async (req: any, res: any) => {
  try {
    const { message, history, agentId, voice, sessionId, widgetToken } = req.body || {};
    const userMessage = sanitizeControlChars(message, 1500);
    if (!userMessage) {
      return res.status(400).json({ success: false, error: "El mensaje no puede estar vacío." });
    }

    const rawAgentId = sanitizeControlChars(agentId || "silvania", 40);
    const cleanToken = sanitizeControlChars(widgetToken || req.headers?.["x-widget-token"] || "", 300);
    const safeSession = sessionId && /^[a-zA-Z0-9_-]{6,64}$/.test(String(sessionId)) ? String(sessionId) : undefined;
    const defaultAdminId = config.marketing?.adminIds?.[0] || 1572946817;
    const {
      isExplicitWidgetAgentIdKnown,
      resolvePilotWidgetProfile,
      authorizeWidgetProfileAccess,
    } = await import("./config/pilotWidgets.js");
    if (!isExplicitWidgetAgentIdKnown(rawAgentId)) {
      return res.status(404).json({ success: false, error: "Asistente no encontrado." });
    }
    const pilot = resolvePilotWidgetProfile(rawAgentId, defaultAdminId);
    const authz = await authorizeWidgetProfileAccess(pilot, cleanToken);
    if (!authz.allowed) {
      return res.status(authz.statusCode).json({ success: false, error: authz.error || "Asistente no autorizado." });
    }

    const widgetThreat = checkWebWidgetThreat(userMessage, "mensaje de chat");
    if (widgetThreat) {
      await handleSecurityAlert(0, `Widget:${pilot.agentId}`, `${widgetThreat} | "${userMessage.slice(0, 120)}"`, { skipEmail: true });
      return res.status(400).json({
        success: false,
        securityBlocked: true,
        replyText: "Por seguridad no procesamos código ejecutable, etiquetas HTML ni comandos en este chat. Cuéntanos tu consulta en lenguaje natural.",
      });
    }

    trackEvent(ANALYTICS_EVENTS.WEB_CHAT_MESSAGE, "web", buildWebActorId(req, safeSession), {
      agentId: pilot.agentId,
      simulated: Boolean(pilot.isPublicDemo),
      msgLen: userMessage.length
    });

    const { resolveWidgetBookingState, enforceWidgetReplySlotConsistency } = await import("./tools/calendar.js");

    const rawHistory = sanitizeWidgetHistory(history);

    // El widget.js empuja el turno actual en history antes del POST: evitar duplicar el último mensaje de usuario.
    const lastHist = rawHistory[rawHistory.length - 1];
    const formattedHistory =
      lastHist && lastHist.role === "user" && lastHist.content === userMessage
        ? rawHistory.slice(0, -1)
        : rawHistory;

    const bookingState = pilot.isPublicDemo
      ? await resolveWidgetBookingState(0, {
          userMessage,
          history: formattedHistory,
          eventsOverride: [],
        })
      : await resolveWidgetBookingState(pilot.calendarOwnerUserId, {
          userMessage,
          history: formattedHistory,
        });
    const firstSlot = bookingState.slots[0];
    const secondSlot = bookingState.slots[1] || bookingState.slots[0];
    const slots = {
      primaryStart: firstSlot?.startIso || "",
      primaryLabel: firstSlot?.label || "próximo hueco disponible",
      secondaryStart: secondSlot?.startIso || "",
      secondaryLabel: secondSlot?.label || firstSlot?.label || "siguiente hueco disponible",
    };

    const busySlotNotice =
      bookingState.requestedSlotStatus === "exact_busy" && bookingState.requestedLabel
        ? `\n\nAVISO VERIFICADO DE GOOGLE CALENDAR: el visitante preguntó por "${bookingState.requestedLabel}", pero ese horario NO está disponible (${bookingState.unavailableReason || "ocupado o pasado"}). PROHIBIDO decirle que está libre o confirmarlo. Debes ofrecerle exactamente: "${slots.primaryLabel}" o "${slots.secondaryLabel}".`
        : bookingState.autoOpenSlot
          ? `\n\nSLOT CONFIRMADO POR EL VISITANTE: "${bookingState.autoOpenSlot.label}". Pídele en 1 frase que complete su nombre y email en el formulario verde inferior (sin cambiar ni inventar otra fecha/hora).`
          : "";

    const systemPrompt =
      pilot.buildSystemPrompt(slots, "web") +
      `\nREGLA CRÍTICA DE SINCRONIZACIÓN DE HORARIOS: las ÚNICAS fechas/horas que puedes mencionar como disponibles son "${slots.primaryLabel}" y "${slots.secondaryLabel}". NUNCA mezcles el día de uno con la hora del otro.` +
      busySlotNotice;

    const initialGreeting = { role: "assistant" as const, content: pilot.initialGreeting };
    const messages = [
      { role: "system" as const, content: systemPrompt },
      ...(formattedHistory.length === 0 ? [initialGreeting] : formattedHistory),
      { role: "user" as const, content: userMessage },
    ];

    let replyText = "";
    try {
      const llmRes = await llmService.chatSimple(messages);
      replyText = llmRes?.content ? String(llmRes.content).trim() : "";
    } catch (llmErr: any) {
      console.warn("⚠️ [Widget Chat] Fallback LLM:", llmErr.message);
    }

    if (!replyText) {
      const userTurnsBefore = formattedHistory.filter((m) => m.role === "user").length;
      replyText = pilot.buildFallbackReply(userTurnsBefore, userMessage, slots, "web");
    }

    const autoOpenSlot = bookingState.autoOpenSlot
      ? { start: bookingState.autoOpenSlot.startIso, label: bookingState.autoOpenSlot.label }
      : null;

    const time1 = firstSlot?.timeHm || "10:30";
    const time2 = secondSlot?.timeHm || "16:30";
    const replyProposesSlotsOrForm =
      /huecos disponibles|tengo libres|tengo disponibles|cu[aá]l (?:de los dos )?te viene mejor|cu[aá]l te encaja|cu[aá]l de los dos|cu[aá]l prefieres|formulario verde|formulario de reserva|no est[aá] disponible/i.test(replyText) ||
      replyText.includes(slots.primaryLabel) ||
      replyText.includes(slots.secondaryLabel) ||
      (replyText.includes(time1) && replyText.includes(time2));
    const userAsksDirectSilvaniaBooking =
      !pilot.isPilotClient &&
      /cita|reuni[oó]n|demo|agendar|agenda|reservar|hueco|horario|llamar|llamada/i.test(userMessage);

    const wantsBooking =
      Boolean(autoOpenSlot) ||
      bookingState.requestedSlotStatus === "exact_busy" ||
      bookingState.requestedSlotStatus === "day_part_resolved" ||
      replyProposesSlotsOrForm ||
      userAsksDirectSilvaniaBooking;

    replyText = enforceWidgetReplySlotConsistency(replyText, bookingState, { wantsBooking });

    const voiceChoice = String(voice || "").toLowerCase().includes("alvaro") ? "Alvaro" : "Lucia";
    let audioUrls: string[] = [];
    try {
      const cleanSpeech = cleanTextForTTS(replyText);
      const audioPaths = await voiceService.textToSpeech(cleanSpeech, 0, voiceChoice);
      if (audioPaths && audioPaths.length > 0) {
        audioUrls = audioPaths
          .filter((p) => fs.existsSync(p))
          .map((p) => `/marketing-media/${path.basename(p)}`);
      }
    } catch (ttsErr: any) {
      console.warn("⚠️ [Widget Chat] Falló síntesis TTS de Lucía:", ttsErr.message);
    }

    const responseSlots = Array.from(
      new Map(
        bookingState.slots.map((s) => [s.startIso, { start: s.startIso, label: s.label }])
      ).values()
    );

    return res.json({
      success: true,
      agentId: pilot.agentId,
      simulated: Boolean(pilot.isPublicDemo),
      voice: voiceChoice,
      replyText,
      audioUrl: audioUrls[0] || null,
      audioUrls,
      showBookingSlots: wantsBooking,
      autoOpenSlot,
      slots: responseSlots,
    });
  } catch (err: any) {
    console.error("❌ Error en /api/widget/chat:", err);
    return res.status(500).json({ success: false, error: "Error procesando consulta del asistente." });
  }
});

// Agendamiento en Google Calendar (simulado y aislado para demos públicas /demo/*; real en Silvania o cliente autorizado)
app.post("/api/widget/book", rateLimiter(15, 60000), express.json({ limit: "32kb" }), async (req: any, res: any) => {
  try {
    const { name, email, slotStart, slotLabel, voice, agentId, sessionId, notes, chatHistory, widgetToken } = req.body || {};
    const leadName = sanitizeControlChars(name, 80);
    const leadEmail = sanitizeControlChars(email, 120).replace(/[\r\n]/g, "");
    const startRaw = sanitizeControlChars(slotStart, 60);
    const safeSlotLabel = sanitizeControlChars(slotLabel, 80);
    const extraNotes = sanitizeControlChars(notes, 240);
    const safeSession = sessionId && /^[a-zA-Z0-9_-]{6,64}$/.test(String(sessionId)) ? String(sessionId) : undefined;
    const rawChatHistory = sanitizeWidgetHistory(chatHistory);

    if (!leadName || !leadEmail || !startRaw) {
      return res.status(400).json({ success: false, error: "Faltan datos obligatorios (nombre, email y fecha)." });
    }
    if (!/^[^\s@<>]{1,64}@[^\s@<>]{1,120}\.[^\s@<>]{2,24}$/.test(leadEmail)) {
      return res.status(400).json({ success: false, error: "Introduce un email válido." });
    }

    const rawAgentId = sanitizeControlChars(agentId || "silvania", 40);
    const cleanToken = sanitizeControlChars(widgetToken || req.headers?.["x-widget-token"] || "", 300);
    const defaultAdminId = config.marketing?.adminIds?.[0] || 1572946817;
    const {
      isExplicitWidgetAgentIdKnown,
      resolvePilotWidgetProfile,
      authorizeWidgetProfileAccess,
    } = await import("./config/pilotWidgets.js");
    if (!isExplicitWidgetAgentIdKnown(rawAgentId)) {
      return res.status(404).json({ success: false, error: "Asistente no encontrado." });
    }
    const pilot = resolvePilotWidgetProfile(rawAgentId, defaultAdminId);
    const authz = await authorizeWidgetProfileAccess(pilot, cleanToken);
    if (!authz.allowed) {
      return res.status(authz.statusCode).json({ success: false, error: authz.error || "Asistente no autorizado." });
    }

    const ownerUserId = pilot.calendarOwnerUserId;
    const isExternalClientWidget = Boolean(pilot.isPilotClient && !pilot.isPublicDemo && !isMetricsAdminUser(ownerUserId));

    const bookThreat =
      checkWebWidgetThreat(leadName, "nombre") ||
      checkWebWidgetThreat(leadEmail, "email") ||
      checkWebWidgetThreat(extraNotes, "observaciones");
    if (bookThreat) {
      await handleSecurityAlert(0, `WidgetBook:${pilot.agentId}`, bookThreat, { skipEmail: true });
      return res.status(400).json({ success: false, error: "Datos rechazados por seguridad." });
    }

    const { calendarCreateStructured, isCalendarSlotFree } = await import("./tools/calendar.js");
    const { appendLeadRow, buildLeadObservationsSummary, computeMadridSlotIsoRange } = await import("./services/leadsSheet.js");

    const combinedObservations = buildLeadObservationsSummary({
      explicitNotes: extraNotes,
      messages: rawChatHistory,
    });
    const slotTimes = computeMadridSlotIsoRange(startRaw, 30);
    const voiceChoice = String(voice || "").toLowerCase().includes("alvaro") ? "Alvaro" : "Lucia";

    // Contención inmediata: en demos públicas (/demo/*), ejecutar simulación pura sin leer/escribir Calendar, Sheets, CRM ni Telegram reales.
    if (pilot.isPublicDemo) {
      const displaySlot = safeSlotLabel || `${slotTimes.fechaCita} ${slotTimes.horaCita}`;
      const simConfirmation = pilot.buildBookingConfirmation(leadName, leadEmail, displaySlot);
      let simAudioUrl: string | null = null;
      try {
        const cleanSpeech = cleanTextForTTS(simConfirmation);
        const audioPaths = await voiceService.textToSpeech(cleanSpeech, 0, voiceChoice);
        if (audioPaths && audioPaths.length > 0 && fs.existsSync(audioPaths[0])) {
          simAudioUrl = `/marketing-media/${path.basename(audioPaths[0])}`;
        }
      } catch (ttsErr: any) {
        console.warn("⚠️ [Widget Book Demo] Falló síntesis TTS:", ttsErr.message);
      }

      trackEvent(ANALYTICS_EVENTS.WEB_BOOKING_COMPLETED, "web", buildWebActorId(req, safeSession), {
        agentId: pilot.agentId,
        simulated: true,
        calendarOk: false,
        sheetOk: false,
        hasMeet: false,
      });

      return res.json({
        success: true,
        simulated: true,
        replyText: simConfirmation,
        audioUrl: simAudioUrl,
      });
    }
    const avail = await isCalendarSlotFree(ownerUserId, slotTimes.startIso, 30);
    if (avail.verified && !avail.free) {
      return res.status(409).json({
        success: false,
        conflict: true,
        error: "Ese horario acaba de ocuparse en nuestra agenda. Elige uno de los siguientes huecos libres disponibles:",
        slots: avail.alternatives.map((a) => ({ start: a.startIso, label: a.label })),
      });
    }

    const calRes = await calendarCreateStructured(
      ownerUserId,
      pilot.buildCalendarTitle(leadName),
      slotTimes.startIso,
      slotTimes.endIso,
      pilot.buildCalendarDescription({ leadName, leadEmail, notes: combinedObservations }),
      [leadEmail]
    );

    if (!calRes.ok || !calRes.eventId) {
      return res.status(502).json({
        success: false,
        error: "No se pudo registrar la cita en Google Calendar.",
      });
    }

    // Registro en Sheet canónica global SOLO para Silvania oficial (nunca mezclar clientes cli_<id> en hoja del fundador)
    const sheetRes = isExternalClientWidget
      ? { ok: true, spreadsheetId: "", sheetLink: "", deduplicated: false, error: undefined }
      : await appendLeadRow(
          {
            nombre: leadName,
            email: leadEmail,
            fechaCita: slotTimes.fechaCita,
            horaCita: slotTimes.horaCita,
            canalOrigen: pilot.leadChannelLabel,
            voz: voiceChoice,
            eventId: calRes.eventId,
            eventLink: calRes.eventLink,
            meetLink: calRes.meetLink,
            observaciones: combinedObservations,
          },
          ownerUserId
        );

    if (!sheetRes.ok) {
      console.error(`❌ [Widget Book] Cita OK en Calendar (${calRes.eventId}); falló registro en Sheet: ${sheetRes.error}`);
    }

    // Sincronizar también en CRM del negocio/vertical correspondiente con Observaciones dedicadas (Col J)
    let verticalCrmTitle = "";
    let verticalCrmLink = "";
    let verticalCrmRow: number | undefined;
    try {
      const { leadsCrmService, resolveLeadsCrmTitle } = await import("./services/leadsCrm.js");
      verticalCrmTitle = resolveLeadsCrmTitle({
        pilotAgentId: pilot.agentId,
        businessName: pilot.isPilotClient ? pilot.displayName : undefined,
      });
      const crmRes = await leadsCrmService.upsertLeadRow(
        ownerUserId,
        {
          nombre: leadName,
          canal: pilot.leadChannelLabel || "Widget Web",
          tipo: pilot.agentId,
          empresaHeadline: pilot.displayName,
          estado: "demo_agendada",
          proximoPaso: `Cita ${slotTimes.fechaCita} ${slotTimes.horaCita}`,
          notas: `Reserva desde Widget Web (voz: ${voiceChoice})${calRes.meetLink ? ` · Meet: ${calRes.meetLink}` : ""}`,
          linkOrContact: leadEmail,
          observaciones: combinedObservations,
          pilotAgentId: pilot.agentId,
          businessName: pilot.isPilotClient ? pilot.displayName : undefined,
        }
      );
      if (crmRes.ok && crmRes.sheetLink) {
        verticalCrmLink = crmRes.sheetLink;
        verticalCrmRow = crmRes.rowNumber;
      }
    } catch (crmErr: any) {
      console.warn("⚠️ [Widget Book] No se pudo sincronizar CRM por negocio:", crmErr?.message || crmErr);
    }

    const bookingActorId = buildWebActorId(req, safeSession);
    trackEvent(ANALYTICS_EVENTS.WEB_BOOKING_COMPLETED, "web", bookingActorId, {
      agentId: pilot.agentId,
      leadTag: pilot.leadChannelLabel,
      simulated: false,
      calendarOk: true,
      sheetOk: sheetRes.ok,
      hasMeet: Boolean(calRes.meetLink),
    });

    const displaySlot = safeSlotLabel || `${slotTimes.fechaCita} ${slotTimes.horaCita}`;
    const confirmationText = pilot.buildBookingConfirmation(leadName, leadEmail, displaySlot);

    let audioUrl: string | null = null;
    try {
      const cleanSpeech = cleanTextForTTS(confirmationText);
      const audioPaths = await voiceService.textToSpeech(cleanSpeech, 0, voiceChoice);
      if (audioPaths && audioPaths.length > 0 && fs.existsSync(audioPaths[0])) {
        audioUrl = `/marketing-media/${path.basename(audioPaths[0])}`;
      }
    } catch (ttsErr: any) {
      console.warn("⚠️ [Widget Book] Falló síntesis TTS:", ttsErr.message);
    }

    const meetLine = calRes.meetLink ? `\n📹 **Google Meet:** [Google Meet](${calRes.meetLink})` : "";
    const sheetLine = !isExternalClientWidget && sheetRes.ok && sheetRes.sheetLink
      ? `\n📊 **Sheet Leads:** [Leads y Citas Agendadas](${sheetRes.sheetLink})${sheetRes.deduplicated ? " *(ya existía)*" : ""}`
      : !isExternalClientWidget && !sheetRes.ok
        ? `\n⚠️ **Aviso:** Cita OK en Calendar; falló registro en Sheet (${sheetRes.error || "error"})`
        : "";
    const verticalCrmLine = verticalCrmLink
      ? `\n🗂️ **CRM Vertical:** [${verticalCrmTitle}](${verticalCrmLink})${verticalCrmRow ? ` (fila ${verticalCrmRow})` : ""}`
      : "";
    const notesLine = combinedObservations ? `\n${pilot.extraNotesPrefix || "📝 **Observaciones:**"} ${combinedObservations}` : "";

    const notifyMessage =
      `${pilot.buildAdminTelegramTitle()}\n\n` +
      `👤 **Lead:** ${leadName}\n` +
      `📧 **Email:** ${leadEmail}\n` +
      `🏷️ **Origen:** ${pilot.leadChannelLabel}\n` +
      `📅 **Fecha:** ${displaySlot}\n` +
      `🎙️ **Voz:** ${voiceChoice}` +
      `${notesLine}\n` +
      `🔗 **Evento Calendar:** [${calRes.eventTitle}](${calRes.eventLink})` +
      `${meetLine}` +
      `${sheetLine}` +
      `${verticalCrmLine}\n` +
      `🆔 **ID Evento:** \`${calRes.eventId}\``;

    const tgRecipients = isExternalClientWidget
      ? [ownerUserId].filter((id) => Number.isFinite(id) && id > 0)
      : Array.from(new Set([ownerUserId, defaultAdminId].filter((id) => Number.isFinite(id) && id > 0)));
    for (const recipientId of tgRecipients) {
      try {
        await safeSendMessage(bot, recipientId, notifyMessage);
      } catch (tgErr: any) {
        console.warn(`⚠️ Reintento en texto plano para notificación Telegram de cita web actor=${formatSafeUserAlias(recipientId)}:`, formatSafeErrorForLog(tgErr));
        try {
          await bot.api.sendMessage(
            recipientId,
            notifyMessage.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)").replace(/[*_`]/g, ""),
            { link_preview_options: { is_disabled: true } }
          );
        } catch (plainErr: any) {
          console.warn(`⚠️ No se pudo enviar notificación Telegram de cita web actor=${formatSafeUserAlias(recipientId)}:`, formatSafeErrorForLog(plainErr));
        }
      }
    }

    if (!pilot.isPublicDemo && ownerUserId > 0) {
      dispatchProactiveBusinessEvent(
        {
          userId: ownerUserId,
          eventType: "booking_created",
          entityId: calRes.eventId,
          title: `Nueva cita agendada: ${leadName}`,
          details: `${displaySlot} · Origen: ${pilot.leadChannelLabel}`,
        },
        buildBackgroundTaskDeps()
      ).catch(() => {});
    }

    return res.json({
      success: true,
      simulated: false,
      replyText: confirmationText,
      audioUrl,
      meetLink: calRes.meetLink || null,
    });
  } catch (err: any) {
    console.error("❌ Error en /api/widget/book:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Estado de tareas exclusivas de sesión activa en widget real (nunca demos públicas ni tareas privadas del dueño)
app.get("/api/widget/tasks/status", rateLimiter(30, 60000), async (req: any, res: any) => {
  try {
    const rawAgentId = sanitizeControlChars(req.query?.agentId || "", 40);
    const safeSession = sanitizeControlChars(req.query?.sessionId || "", 64);
    const cleanToken = sanitizeControlChars(
      req.query?.widgetToken || req.headers?.["x-widget-token"] || "",
      300
    );
    if (!rawAgentId || !/^[a-zA-Z0-9_-]{6,64}$/.test(safeSession)) {
      return res.status(400).json({ success: false, error: "Parámetros de sesión inválidos." });
    }
    const {
      isExplicitWidgetAgentIdKnown,
      resolvePilotWidgetProfile,
      authorizeWidgetProfileAccess,
    } = await import("./config/pilotWidgets.js");
    if (!isExplicitWidgetAgentIdKnown(rawAgentId)) {
      return res.status(404).json({ success: false, error: "Asistente no encontrado." });
    }
    const defaultAdminId = config.marketing?.adminIds?.[0] || 1572946817;
    const pilot = resolvePilotWidgetProfile(rawAgentId, defaultAdminId);
    if (pilot.isPublicDemo || !pilot.isPilotClient) {
      return res.status(403).json({ success: false, error: "Consulta no disponible en este asistente." });
    }
    const authz = await authorizeWidgetProfileAccess(pilot, cleanToken);
    if (!authz.allowed) {
      return res.status(authz.statusCode).json({ success: false, error: authz.error || "Asistente no autorizado." });
    }
    const expectedRecipient = `${pilot.agentId}:${safeSession}`;
    const tasks = dbService
      .listBackgroundTasksForUser(pilot.calendarOwnerUserId, { limit: 15 })
      .filter((t) => t.origin === "widget_session" && t.replyChannel === "widget" && t.authorizedRecipient === expectedRecipient)
      .map((t) => ({
        id: t.id,
        status: t.status,
        resultText: t.status === "completed" || t.status === "delivered" ? t.resultText : null,
        updatedAt: t.updatedAt,
      }));
    return res.json({ success: true, tasks });
  } catch {
    return res.status(500).json({ success: false, error: "Error consultando estado de sesión." });
  }
});

// Páginas de éxito y cancelación
app.get("/success", (req: any, res: any) => {
  res.send(`
    <html>
      <head>
        <title>¡Gracias por tu pago! - Silvania AI</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&display=swap" rel="stylesheet">
        <style>
          :root {
            --bg-primary: #0a0e17;
            --accent-green: #10b981;
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
          }
          body {
            font-family: 'Outfit', sans-serif;
            background-color: var(--bg-primary);
            color: var(--text-main);
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            margin: 0;
            background: radial-gradient(circle at top right, rgba(16, 185, 129, 0.1), transparent);
          }
          .card {
            background: rgba(17, 24, 39, 0.7);
            backdrop-filter: blur(16px);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 24px;
            padding: 40px;
            max-width: 450px;
            width: 90%;
            text-align: center;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
          }
          h1 {
            color: var(--accent-green);
            margin-bottom: 16px;
            font-size: 2.2rem;
          }
          p {
            color: var(--text-muted);
            font-size: 1.1rem;
            line-height: 1.6;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>⚡ ¡Pago Exitoso!</h1>
          <p>Tu cuenta ha sido activada correctamente. Ya puedes regresar a Telegram y continuar usando Silvania CoreAgent.</p>
        </div>
      </body>
    </html>
  `);
});

app.get("/cancel", (req: any, res: any) => {
  res.send(`
    <html>
      <head>
        <title>Pago Cancelado - Silvania AI</title>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&display=swap" rel="stylesheet">
        <style>
          :root {
            --bg-primary: #0a0e17;
            --accent-red: #ef4444;
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
          }
          body {
            font-family: 'Outfit', sans-serif;
            background-color: var(--bg-primary);
            color: var(--text-main);
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            margin: 0;
            background: radial-gradient(circle at top right, rgba(239, 68, 68, 0.1), transparent);
          }
          .card {
            background: rgba(17, 24, 39, 0.7);
            backdrop-filter: blur(16px);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 24px;
            padding: 40px;
            max-width: 450px;
            width: 90%;
            text-align: center;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
          }
          h1 {
            color: var(--accent-red);
            margin-bottom: 16px;
            font-size: 2.2rem;
          }
          p {
            color: var(--text-muted);
            font-size: 1.1rem;
            line-height: 1.6;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>❌ Proceso Cancelado</h1>
          <p>El proceso de pago fue cancelado. Si cambias de opinión o deseas suscribirte más tarde, puedes hacerlo desde Telegram.</p>
        </div>
      </body>
    </html>
  `);
});

// Servir archivos estáticos y rutas amigables
app.get("/privacy", (req: any, res: any) => res.sendFile(path.join(process.cwd(), "public", "privacy.html")));
app.get("/terms", (req: any, res: any) => res.sendFile(path.join(process.cwd(), "public", "terms.html")));
const FOUNDER_EXPECTED_PIN = String(process.env.FOUNDER_ACCESS_PIN || process.env.FOUNDER_ACCESS_KEY || "").trim();
if (!FOUNDER_EXPECTED_PIN) {
  console.warn("⚠️ [Founder Auth] FOUNDER_ACCESS_PIN no está configurado; usando fallback heredado únicamente hasta configurarlo en Railway.");
}

function getCookieValue(req: any, cookieName: string): string {
  const rawCookies = String(req.headers?.cookie || "");
  for (const part of rawCookies.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === cookieName) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return "";
}

function isFounderRequestAuthorized(req: any, res?: any): boolean {
  const signedCookie = getCookieValue(req, "silvania_founder_sig");
  if (signedCookie && verifyScopedToken("founder", signedCookie, "founder_ok").valid) {
    return true;
  }

  const submittedKey = String(
    req.body?.admin || req.query?.admin || req.query?.key || req.query?.pin || ""
  ).trim();
  const targetPin = FOUNDER_EXPECTED_PIN || "silvania2026";
  const isKeyAuth = Boolean(submittedKey && safeTimingEqual(submittedKey, targetPin));

  if (isKeyAuth && res) {
    const token = signScopedToken("founder", "founder_ok", 30 * 24 * 3600);
    const isSecure = PUBLIC_URL.startsWith("https://") || req.secure || req.headers?.["x-forwarded-proto"] === "https";
    res.setHeader(
      "Set-Cookie",
      `silvania_founder_sig=${encodeURIComponent(token)}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${isSecure ? "; Secure" : ""}`
    );
  }
  return isKeyAuth;
}

app.post("/founder/login", rateLimiter(20, 60000), express.urlencoded({ extended: false }), (req: any, res: any) => {
  if (isFounderRequestAuthorized(req, res)) {
    return res.redirect("/founder");
  }
  return res.redirect("/founder?err=1");
});

function renderFounderGatedPage(req: any, res: any, agentTitle: string, targetFile: string) {
  if (isFounderRequestAuthorized(req, res)) {
    const htmlPath = path.join(process.cwd(), "founder_views", targetFile);
    if (fs.existsSync(htmlPath)) {
      let html = fs.readFileSync(htmlPath, "utf8");
      html = html.replace(/{{BOT_USERNAME}}/g, botUsername);
      return res.send(html);
    } else {
      return res.redirect("/founder");
    }
  }

  // Redirigir al portal del fundador si no está autenticado
  return res.redirect("/founder");
}

// ============================================================================
// RUTAS PÚBLICAS DE AGENTES EN DESARROLLO (Redirección incondicional al Hub)
// ============================================================================
app.get(["/eva", "/evaagent", "/eva-landing", "/eva.html", "/eva-landing.html"], (req: any, res: any) => {
  return res.redirect("/#eva");
});

app.get(["/marketing", "/marketing.html"], (req: any, res: any) => {
  return res.redirect("/#marketing");
});

// ============================================================================
// ACCESO PRIVADO EXCLUSIVO PARA EL FUNDADOR (/founder/*)
// ============================================================================
app.get("/founder/metrics", rateLimiter(60, 60000), (req: any, res: any) => {
  return renderFounderGatedPage(req, res, "Métricas y Crecimiento", "metrics.html");
});

app.get("/api/founder/metrics", rateLimiter(60, 60000), (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ success: false, error: "Acceso privado de fundador requerido." });
  }
  try {
    const range = normalizeRange(req.query?.range);
    const data = dbService.getAnalyticsDashboardData(range);
    return res.json({ success: true, ...data });
  } catch (err: any) {
    console.error("❌ Error en /api/founder/metrics:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/founder/metrics.csv", rateLimiter(20, 60000), (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).send("Acceso privado de fundador requerido.");
  }
  const range = normalizeRange(req.query?.range || "30d");
  const csv = buildAnalyticsCsv(range);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="silvania_metrics_${range}.csv"`);
  return res.send(csv);
});

app.get("/founder/eva", rateLimiter(60, 60000), (req: any, res: any) => {
  return renderFounderGatedPage(req, res, "Eva Agent (Entorno de Pruebas)", "eva.html");
});

app.get("/founder/eva-engine.js", rateLimiter(60, 60000), (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).type("application/javascript").send("// Acceso privado requerido");
  }
  const jsPath = path.join(process.cwd(), "founder_views", "eva-engine.js");
  if (!fs.existsSync(jsPath)) {
    return res.status(404).type("application/javascript").send("// eva-engine.js no encontrado");
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  return res.sendFile(jsPath);
});

app.get("/founder/eva-manifest.webmanifest", rateLimiter(60, 60000), (_req: any, res: any) => {
  const manifestPath = path.join(process.cwd(), "founder_views", "eva-manifest.webmanifest");
  if (!fs.existsSync(manifestPath)) {
    return res.status(404).json({ error: "eva-manifest.webmanifest no encontrado" });
  }
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  return res.sendFile(manifestPath);
});

app.get("/founder/eva-sw.js", rateLimiter(60, 60000), (_req: any, res: any) => {
  const swPath = path.join(process.cwd(), "founder_views", "eva-sw.js");
  if (!fs.existsSync(swPath)) {
    return res.status(404).type("application/javascript").send("// eva-sw.js no encontrado");
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Service-Worker-Allowed", "/founder/");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  return res.sendFile(swPath);
});

app.get("/founder/eva-landing", rateLimiter(60, 60000), (req: any, res: any) => {
  return renderFounderGatedPage(req, res, "Eva Agent Showcase", "eva-landing.html");
});

app.get("/founder/marketing", rateLimiter(60, 60000), (req: any, res: any) => {
  return renderFounderGatedPage(req, res, "Silvania Marketing Studio", "marketing.html");
});

// Portal Central de Fundador
app.get(["/founder", "/founder/hub"], rateLimiter(60, 60000), (req: any, res: any) => {
  if (isFounderRequestAuthorized(req, res)) {
    return res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Silvania Labs · Portal de Fundador</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@600;800&family=Plus+Jakarta+Sans:wght@400;600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: radial-gradient(circle at top, #0f172a 0%, #030712 100%);
      color: #f8fafc;
      font-family: 'Plus Jakarta Sans', sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 2rem 1.5rem;
    }
    .portal-card {
      background: rgba(15, 23, 42, 0.75);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 28px;
      padding: 3rem 2.5rem;
      max-width: 960px;
      width: 100%;
      backdrop-filter: blur(25px);
      box-shadow: 0 25px 60px rgba(0, 0, 0, 0.7);
      text-align: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      background: rgba(56, 189, 248, 0.15);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.3);
      padding: 0.4rem 1.1rem;
      border-radius: 50px;
      font-size: 0.85rem;
      font-weight: 700;
      margin-bottom: 1.2rem;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    h1 {
      font-family: 'Outfit', sans-serif;
      font-size: 2.2rem;
      font-weight: 800;
      margin-bottom: 0.5rem;
      background: linear-gradient(135deg, #fff 40%, #94a3b8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    p.subtitle {
      color: #94a3b8;
      font-size: 1rem;
      margin-bottom: 2.5rem;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 1.2rem;
      margin-bottom: 2rem;
      text-align: left;
    }
    .agent-item {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 18px;
      padding: 1.5rem;
      text-decoration: none;
      color: inherit;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      transition: all 0.25s ease;
    }
    .agent-item:hover {
      background: rgba(255, 255, 255, 0.08);
      transform: translateY(-4px);
      border-color: rgba(56, 189, 248, 0.5);
      box-shadow: 0 15px 30px rgba(0, 0, 0, 0.4);
    }
    .agent-item.marketing:hover {
      border-color: rgba(245, 158, 11, 0.6);
    }
    .agent-item.eva:hover {
      border-color: rgba(192, 132, 252, 0.6);
    }
    .item-icon {
      font-size: 1.8rem;
      margin-bottom: 1rem;
    }
    .agent-item.marketing .item-icon { color: #fbbf24; }
    .agent-item.eva .item-icon { color: #c084fc; }
    .item-title {
      font-family: 'Outfit', sans-serif;
      font-size: 1.25rem;
      font-weight: 700;
      margin-bottom: 0.4rem;
      color: #fff;
    }
    .item-desc {
      font-size: 0.88rem;
      color: #94a3b8;
      line-height: 1.5;
      margin-bottom: 1.2rem;
    }
    .item-btn {
      font-size: 0.88rem;
      font-weight: 700;
      color: #38bdf8;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
    }
    .agent-item.marketing .item-btn { color: #fbbf24; }
    .agent-item.eva .item-btn { color: #c084fc; }
    .footer-note {
      color: #64748b;
      font-size: 0.85rem;
    }
    .footer-note a {
      color: #94a3b8;
      text-decoration: none;
    }
    .footer-note a:hover {
      color: #fff;
    }
  </style>
</head>
<body>
  <div class="portal-card">
    <div class="badge"><i class="fa-solid fa-flask"></i> Silvania Labs · Acceso Privado</div>
    <h1>Panel de Desarrollo de Agentes</h1>
    <p class="subtitle">Entornos de prueba exclusivos para el fundador. Las rutas públicas están 100% protegidas y redirigen al Hub.</p>
    
    <div class="grid">
      <a href="/founder/metrics" class="agent-item">
        <div>
          <div class="item-icon"><i class="fa-solid fa-chart-line"></i></div>
          <div class="item-title">Métricas y Crecimiento</div>
          <div class="item-desc">Dashboard en tiempo real: chat web oficial, /start en Telegram, /auth OAuth, citas y suscripciones.</div>
        </div>
        <div class="item-btn">Abrir Dashboard Métricas <i class="fa-solid fa-arrow-right"></i></div>
      </a>

      <a href="/founder/marketing" class="agent-item marketing">
        <div>
          <div class="item-icon"><i class="fa-solid fa-bullhorn"></i></div>
          <div class="item-title">Silvania Marketing Studio</div>
          <div class="item-desc">Generador de copys, artículos SEO, guiones de vídeo para YouTube y TikTok, y difusión.</div>
        </div>
        <div class="item-btn">Abrir Marketing Studio <i class="fa-solid fa-arrow-right"></i></div>
      </a>

      <a href="/founder/eva" class="agent-item eva">
        <div>
          <div class="item-icon"><i class="fa-solid fa-child-reaching"></i></div>
          <div class="item-title">Eva Agent (Laboratorio)</div>
          <div class="item-desc">Pruebas en tiempo real de voz interactiva, cámara MediaPipe, minimundos y minijuego de burbujas.</div>
        </div>
        <div class="item-btn">Abrir Entorno Eva <i class="fa-solid fa-arrow-right"></i></div>
      </a>
    </div>

    <div style="margin-top: 1rem; display: flex; justify-content: center; gap: 1.5rem; flex-wrap: wrap;">
      <a href="/founder/eva-landing" style="color: #94a3b8; font-size: 0.9rem; text-decoration: none;"><i class="fa-solid fa-globe"></i> Ver Showcase de Eva</a>
      <a href="/coreagent" style="color: #94a3b8; font-size: 0.9rem; text-decoration: none;"><i class="fa-solid fa-cube"></i> Silvania CoreAgent</a>
      <a href="/" style="color: #64748b; font-size: 0.9rem; text-decoration: none;"><i class="fa-solid fa-house"></i> Ir a la Home Pública</a>
    </div>
  </div>
</body>
</html>`);
  }

  // Si no está autenticado, renderizar formulario para introducir PIN
  return res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Acceso de Fundador | Silvania.ai</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@600;800&family=Plus+Jakarta+Sans:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: #030712;
      color: #f8fafc;
      font-family: 'Plus Jakarta Sans', sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1.5rem;
    }
    .gate-card {
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 28px;
      padding: 3rem 2.2rem;
      max-width: 450px;
      width: 100%;
      text-align: center;
      backdrop-filter: blur(25px);
      box-shadow: 0 25px 50px rgba(0, 0, 0, 0.6);
    }
    .badge {
      display: inline-block;
      background: rgba(56, 189, 248, 0.15);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.3);
      padding: 0.35rem 0.9rem;
      border-radius: 50px;
      font-size: 0.82rem;
      font-weight: 700;
      margin-bottom: 1.2rem;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    h2 {
      font-family: 'Outfit', sans-serif;
      font-size: 2rem;
      font-weight: 800;
      margin-bottom: 0.6rem;
    }
    p {
      color: #94a3b8;
      font-size: 0.95rem;
      line-height: 1.6;
      margin-bottom: 2rem;
    }
    form {
      display: flex;
      flex-direction: column;
      gap: 1rem;
    }
    input {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.15);
      border-radius: 14px;
      padding: 0.95rem 1rem;
      color: #fff;
      font-size: 1.05rem;
      text-align: center;
      outline: none;
      transition: border-color 0.2s;
    }
    input:focus {
      border-color: #38bdf8;
    }
    button {
      background: linear-gradient(135deg, #0284c7, #6366f1);
      border: none;
      color: white;
      padding: 0.95rem;
      border-radius: 14px;
      font-weight: 700;
      font-size: 1rem;
      cursor: pointer;
      box-shadow: 0 10px 25px rgba(99, 102, 241, 0.35);
      transition: transform 0.2s;
    }
    button:hover {
      transform: translateY(-2px);
    }
    .back-link {
      display: inline-block;
      margin-top: 1.8rem;
      color: #64748b;
      text-decoration: none;
      font-size: 0.9rem;
      transition: color 0.2s;
    }
    .back-link:hover {
      color: #cbd5e1;
    }
  </style>
</head>
<body>
  <div class="gate-card">
    <div class="badge">🔒 Silvania Labs · Modo Privado</div>
    <h2>Portal de Fundador</h2>
    <p>Introduce tu clave de fundador para acceder a los paneles de desarrollo y prueba de los agentes.</p>
    <form method="POST" action="/founder/login">
      <input type="password" name="admin" placeholder="Introduce el PIN de Fundador" autofocus required />
      <button type="submit">Entrar al Portal</button>
    </form>
    <a href="/" class="back-link">← Volver al Hub Principal (Silvania.ai)</a>
  </div>
</body>
</html>`);
});
app.get(["/coreagent", "/coreagent.html"], rateLimiter(60, 60000), (req: any, res: any) => {
  trackWebPageView(req, "coreagent");
  try {
    serveTemplatedPublicHtml(res, "coreagent.html", true);
  } catch (err: any) {
    console.error("Error sirviendo coreagent page:", err);
    res.status(500).send("Error interno.");
  }
});
const serveRemovedPilotLanding = (_req: any, res: any) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Clear-Site-Data", '"cache"');
  return res.status(410).send("Página retirada.");
};
app.use(["/taller-leoncio", "/clientes/hnos-leoncio", "/taller-hnos-leoncio"], serveRemovedPilotLanding);

const serveSilvaniaDemo = (pageSlug: string, fileName: string) => (req: any, res: any) => {
  trackWebPageView(req, pageSlug);
  serveTemplatedPublicHtml(res, path.join("demo", fileName));
};
app.get(["/demos", "/demo"], rateLimiter(60, 60000), serveSilvaniaDemo("demos-hub", "index.html"));
app.get("/demo/reformas", rateLimiter(60, 60000), serveSilvaniaDemo("demo-reformas", "reformas.html"));
app.get("/demo/taller", rateLimiter(60, 60000), serveSilvaniaDemo("demo-taller", "taller.html"));
app.get("/demo/clinica-dental", rateLimiter(60, 60000), serveSilvaniaDemo("demo-clinica-dental", "clinica-dental.html"));
app.get("/demo/estetica", rateLimiter(60, 60000), serveSilvaniaDemo("demo-estetica", "estetica.html"));
app.use(express.static("public"));

// Endpoint para la interacción conversacional en tiempo real con Eva (Protegido en Laboratorio /founder/eva · 0 Scopes)
app.post("/api/eva-chat", rateLimiter(45, 60000), express.json({ limit: "32kb" }), async (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ error: "Acceso privado de laboratorio requerido." });
  }
  try {
    const {
      message,
      history,
      exerciseContext,
      cameraActive,
      userProfile,
      sessionScoresHistory,
      currentMission,
      mode,
      lipMetrics,
      lessonStage,
      activeActivityType,
      consecutiveSttFailures,
      diagnosticSummary,
      evaluateTargetText,
    } = req.body;
    if (!message) {
      return res.status(400).json({ error: "Falta el mensaje del usuario." });
    }

    const evaMode: EvaUserMode =
      mode === "rehab" || userProfile?.mode === "rehab" ? "rehab" : "kids";

    const systemPrompt = buildEvaSystemPrompt({
      mode: evaMode,
      userProfile,
      exerciseContext,
      lipMetrics,
      cameraActive,
      sessionScoresHistory,
      currentMission,
      lessonStage,
      activeActivityType,
      consecutiveSttFailures,
      diagnosticSummary,
    });

    const formattedMessages = [
      { role: "system", content: systemPrompt },
      ...(Array.isArray(history) ? history.slice(-8) : []),
      { role: "user", content: message }
    ];

    const replyText = await llmService.chatEva(formattedMessages);
    let finalReply = replyText || (evaMode === "rehab" ? "Muy bien, continuamos paso a paso." : "¡Muy bien! Sigamos jugando.");
    let updatedProfile: any = null;

    const profileRegex = /\[PROFILE:\s*([^\]]+)\]/;
    const match = finalReply.match(profileRegex);
    if (match) {
      finalReply = finalReply.replace(profileRegex, "").trim();
      updatedProfile = {};
      const pairs = match[1].split(",");
      pairs.forEach(pair => {
        const [key, val] = pair.split("=");
        if (key && val) {
          updatedProfile[key.trim()] = val.trim();
        }
      });
    }

    const evaluation = evaluateTargetText
      ? evaluateSpeechAndLipAttempt({
          spokenText: message === "INICIAR_LLAMADA" || message === "TERMINAR_CLASE" ? "" : message,
          targetText: String(evaluateTargetText),
          mode: evaMode,
          lipMetrics,
          toleranceHigh: evaMode === "rehab" || parseInt(userProfile?.age || "0", 10) <= 7,
        })
      : null;

    res.json({
      reply: finalReply,
      updatedProfile,
      evaluation,
    });
  } catch (err: any) {
    console.error("❌ Error en endpoint /api/eva-chat:", err.message);
    res.status(500).json({ error: "Ocurrió un error procesando la voz con Eva." });
  }
});

// Endpoint efímero en RAM (0 disco, 0 Google Scopes) para respaldo Whisper STT ante habla difícil o navegadores sin WebSpeech
app.post("/api/eva-audio", rateLimiter(45, 60000), express.json({ limit: "6mb" }), async (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ ok: false, error: "Acceso privado de laboratorio requerido." });
  }
  try {
    const { audioBase64, mimeType, promptHint, targetText, mode, lipMetrics, toleranceHigh } = req.body || {};
    if (!audioBase64 || typeof audioBase64 !== "string") {
      return res.status(400).json({ ok: false, error: "Falta audioBase64." });
    }
    const audioBuffer = Buffer.from(audioBase64, "base64");
    const stt = await transcribeEvaAudioBuffer({
      audioBuffer,
      mimeType,
      promptHint: promptHint || targetText || "",
    });
    const evaMode: EvaUserMode = mode === "rehab" ? "rehab" : "kids";
    const evaluation = targetText
      ? evaluateSpeechAndLipAttempt({
          spokenText: stt.text || "",
          targetText: String(targetText),
          mode: evaMode,
          lipMetrics,
          toleranceHigh: Boolean(toleranceHigh ?? evaMode === "rehab"),
        })
      : null;

    return res.json({
      ok: stt.ok,
      text: stt.text,
      reason: stt.reason,
      engine: stt.engine,
      evaluation,
    });
  } catch (err: any) {
    console.error("❌ Error en /api/eva-audio:", err.message);
    return res.status(500).json({ ok: false, error: "No se pudo procesar el audio en memoria." });
  }
});

// Endpoint de evaluación clínica rápida (voz + biofeedback labial) sin persistencia en servidor
app.post("/api/eva-evaluate", rateLimiter(60, 60000), express.json({ limit: "32kb" }), (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ error: "Acceso privado de laboratorio requerido." });
  }
  const { spokenText, targetText, mode, lipMetrics, toleranceHigh } = req.body || {};
  const evaMode: EvaUserMode = mode === "rehab" ? "rehab" : "kids";
  const result = evaluateSpeechAndLipAttempt({
    spokenText: String(spokenText || ""),
    targetText: String(targetText || ""),
    mode: evaMode,
    lipMetrics,
    toleranceHigh: Boolean(toleranceHigh),
  });
  return res.json(result);
});

// Síntesis Neural en RAM para Eva (Voz Lucía / Álvaro vía Edge-TTS / Polly Neural — 0 archivos en disco)
app.post("/api/eva-tts", rateLimiter(90, 60000), express.json({ limit: "16kb" }), async (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ ok: false, error: "Acceso privado de laboratorio requerido." });
  }
  try {
    const { text, voice, rate, slow, mode } = req.body || {};
    if (!text || typeof text !== "string") {
      return res.status(400).json({ ok: false, error: "Falta text." });
    }
    const evaMode: EvaUserMode = mode === "rehab" ? "rehab" : "kids";
    const tts = await synthesizeEvaSpeechBuffer({
      text,
      voice: typeof voice === "string" && voice.trim() ? voice.trim() : "Lucia",
      rate: typeof rate === "number" ? rate : undefined,
      slow: Boolean(slow),
      mode: evaMode,
    });
    if (!tts.ok || !tts.audioBuffer) {
      return res.status(503).json({ ok: false, error: tts.error || "tts_unavailable" });
    }
    res.setHeader("Content-Type", tts.mimeType || "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Eva-Tts-Provider", tts.provider || "neural");
    return res.send(tts.audioBuffer);
  } catch (err: any) {
    console.error("❌ Error en /api/eva-tts:", err.message);
    return res.status(500).json({ ok: false, error: "No se pudo sintetizar voz." });
  }
});

// Endpoint para obtener biblioteca completa de ejercicios, lecciones guiadas y juegos cognitivos
app.get("/api/eva-exercises", rateLimiter(60, 60000), (req: any, res: any) => {
  if (!isFounderRequestAuthorized(req, res)) {
    return res.status(401).json({ error: "Acceso privado de laboratorio requerido." });
  }
  const rawMode = String(req.query?.mode || "").toLowerCase();
  const modeFilter: EvaUserMode | undefined =
    rawMode === "kids" || rawMode === "rehab" ? (rawMode as EvaUserMode) : undefined;
  res.json(getEvaCatalogForMode(modeFilter));
});

// Endpoint para recibir reportes de violaciones de CSP
app.post(
  "/api/security/csp-report",
  express.json({ type: ["application/json", "application/csp-report"] }),
  (req: any, res: any) => {
    const ip = req.ip || req.headers["x-forwarded-for"] || req.socket.remoteAddress;
    const report = req.body;
    console.warn(`⚠️ [CSP Violation] IP: ${ip} | Reporte:`, JSON.stringify(report, null, 2));
    logCspViolation(ip, report);
    res.sendStatus(204);
  }
);

// Evitar locuciones TTS largas en respuestas de prospección o tablas con múltiples enlaces
function isProspectionOrTableResponse(text: string): boolean {
  if (!text) return false;
  const mdLinkCount = (text.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g) || []).length;
  const hasTable = /\|[^\n]+\|\s*\n\s*\|[:\s-|]+\|/m.test(text);
  const hasProspectionMarker = /DATOS CORPORATIVOS Y DE CONTACTO|Google Maps|PROSPECCIÓN/i.test(text);
  const hasSheetAndLong = /docs\.google\.com\/spreadsheets\/d\//i.test(text) && text.length > 500;
  return hasTable || hasProspectionMarker || mdLinkCount >= 3 || hasSheetAndLong;
}

// cleanTextForTTS y correctTranscription se importan desde ./services/voice.js (compartidos con WhatsApp Voice)

// Función para escapar caracteres especiales de Telegram Markdown (V1)
function escapeMarkdown(text: string): string {
  if (!text) return "";
  // En Markdown V1, los caracteres que inician entidades son *, _, `, [
  // Escapamos con backslash.
  return text.replace(/([*_`\[])/g, "\\$1");
}

function splitTextIntoSafeChunks(text: string, maxLength: number = 3900): string[] {
  const lines = text.split("\n");
  const chunks: string[] = [];
  let currentChunk = "";

  for (const line of lines) {
    if (line.length > maxLength) {
      if (currentChunk) {
        chunks.push(currentChunk.trim());
        currentChunk = "";
      }
      let remaining = line;
      while (remaining.length > maxLength) {
        chunks.push(remaining.substring(0, maxLength));
        remaining = remaining.substring(maxLength);
      }
      currentChunk = remaining + "\n";
      continue;
    }

    if ((currentChunk.length + line.length + 1) > maxLength) {
      chunks.push(currentChunk.trim());
      currentChunk = line + "\n";
    } else {
      currentChunk += line + "\n";
    }
  }

  if (currentChunk) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

function convertMarkdownToHtml(text: string): string {
  if (!text) return "";

  let processed = text;

  // 1. Convertir negritas Markdown a HTML (**bold** y __bold__)
  processed = processed.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  processed = processed.replace(/__([^_]+)__/g, "<b>$1</b>");

  // 2. Convertir títulos o énfasis con asterisco simple *texto* (no listas ni operaciones matemáticas)
  processed = processed.replace(/(^|[\s\n])\*([^\s*][^*]*[^\s*]|\S)\*(?=[\s\n.,:;!?]|$)/g, "$1<b>$2</b>");

  // 3. Convertir código en línea
  processed = processed.replace(/`([^`]+)`/g, "<code>$1</code>");

  // 4. Convertir enlaces Markdown [texto](url) a <a href="url">texto</a>
  processed = processed.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, linkText, url) => {
    const safeUrl = url.replace(/"/g, "%22").replace(/&amp;/g, "&").replace(/&/g, "&amp;");
    return `<a href="${safeUrl}">${linkText}</a>`;
  });

  // 5. Proteger todas las etiquetas HTML legítimas básicas (b, i, code, pre, u, s, strike, del, span, a)
  const tokens: string[] = [];
  processed = processed.replace(/<(\/?(?:b|i|code|pre|u|s|strike|del|span|a(?:\s+href="[^"]*")?))>/gi, (match) => {
    tokens.push(match);
    return `___HTML_TOKEN_${tokens.length - 1}___`;
  });

  // 6. Escapar el resto de caracteres reservados de HTML (&, <, >)
  processed = processed
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // 7. Restaurar las etiquetas protegidas
  processed = processed.replace(/___HTML_TOKEN_(\d+)___/g, (_, idx) => {
    return tokens[parseInt(idx, 10)];
  });

  return processed;
}

// Envío seguro con confirmación booleana real de entrega para no marcar tareas entregadas en falso
async function safeSendMessageWithResult(
  botInstance: Bot,
  userId: number,
  text: string,
  opts?: { inlineKeyboard?: Array<Array<{ text: string; callback_data: string }>> }
): Promise<{ ok: boolean; error?: string }> {
  const htmlText = convertMarkdownToHtml(text);
  const chunks = splitTextIntoSafeChunks(htmlText, 3900);
  const replyMarkup =
    opts?.inlineKeyboard && opts.inlineKeyboard.length > 0
      ? { inline_keyboard: opts.inlineKeyboard }
      : undefined;

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    const isLast = idx === chunks.length - 1;
    const extra: any = {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      await botInstance.api.sendMessage(userId, chunk, extra);
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      if (msg.includes("can't parse entities") || msg.includes("entities") || msg.includes("parse") || msg.includes("400")) {
        console.warn("⚠️ Falló envío con HTML, reintentando en texto plano:", msg);
        const plainText = chunk
          .replace(/<a\s+href="([^"]+)"[^>]*>([^<]+)<\/a>/gi, "$2 ($1)")
          .replace(/<[^>]+>/g, "")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">");
        try {
          await botInstance.api.sendMessage(userId, plainText, {
            link_preview_options: { is_disabled: true },
            ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
          });
        } catch (plainErr: any) {
          return { ok: false, error: sanitizeBackgroundError(plainErr) };
        }
      } else {
        console.error("Error enviando mensaje por Telegram:", sanitizeBackgroundError(err));
        return { ok: false, error: sanitizeBackgroundError(err) };
      }
    }
  }
  return { ok: true };
}

async function safeSendMessage(botInstance: Bot, userId: number, text: string) {
  const res = await safeSendMessageWithResult(botInstance, userId, text);
  if (!res.ok) {
    try {
      await botInstance.api.sendMessage(userId, "❌ Error enviando parte de la respuesta.");
    } catch {}
  }
}

export function parseReadAloudPreviousMessageIntent(rawText: string): {
  matched: boolean;
  alsoText: boolean;
} {
  const trimmed = String(rawText || "").trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.length > 100) {
    return { matched: false, alsoText: false };
  }
  const norm = trimmed
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[¡!¿?.,;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (
    /\b(?:en\s+\d+|dentro\s+de|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|agenda|calendar|gmail|correo|drive|hoja|sheet|busca|investiga|presupuesto|factura|como\s+funciona|que\s+es|por\s+que)\b/i.test(
      norm
    )
  ) {
    return { matched: false, alsoText: false };
  }

  const cleanRef = norm
    .replace(/\b(?:por\s+favor|porfa|silvania|ahora|mismo|y\s+(?:en\s+|por\s+)?texto|tambien\s+(?:en\s+)?texto)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const matchesRefPattern =
    /^(?:leeme|lee)(?:\s+(?:esto|eso|lo\s+ultimo|lo\s+anterior|(?:la|tu)\s+respuesta(?:\s+anterior)?))?$/i.test(cleanRef) ||
    /^(?:leelo|leela|dilo|reproducelo|reproducilo)(?:\s+(?:en\s+voz(?:\s+alta)?|en\s+audio|por\s+(?:voz|audio)))?$/i.test(cleanRef) ||
    /^(?:dame|pasame|enviame|mandame|ponme|quiero|repite(?:lo|melo)?|responde(?:me)?|respuesta)(?:\s+(?:la|el|tu|esa|esta|eso|esto|lo))?(?:\s+(?:respuesta|ultimo(?:\s+mensaje)?|anterior))?(?:\s+(?:hablada|hablado|en\s+(?:nota\s+de\s+)?(?:audio|voz)|por\s+(?:audio|voz)|con\s+voz|en\s+voz\s+alta))$/i.test(
      cleanRef
    ) ||
    /^(?:la\s+)?respuesta\s+(?:hablada|en\s+(?:nota\s+de\s+)?audio|por\s+voz|con\s+voz)$/i.test(cleanRef) ||
    /^(?:en\s+)?nota\s+de\s+(?:audio|voz)$/i.test(cleanRef);

  if (!matchesRefPattern) return { matched: false, alsoText: false };
  const alsoText = /\b(?:y\s+(?:en\s+|por\s+)?texto|tambien\s+(?:en\s+)?texto)\b/i.test(norm);
  return { matched: true, alsoText };
}

const TTS_MAX_CHARS = 3600;
const TTS_MAX_CHUNKS = 4;
const TTS_MAX_FILE_BYTES = 15 * 1024 * 1024;
const TTS_RATE_WINDOW_MS = 60_000;
const TTS_MAX_PER_MINUTE = 6;
const ttsRequestTimestampsByUser = new Map<number, number[]>();

export function clearTtsRateLimitForUser(userId?: number): void {
  if (typeof userId === "number") {
    ttsRequestTimestampsByUser.delete(userId);
  } else {
    ttsRequestTimestampsByUser.clear();
  }
}

export async function sendTelegramVoiceChunks(
  targetUserId: number,
  rawTextForSpeech: string,
  opts?: {
    caption?: string;
    voiceChoice?: string;
    forceSummaryOnTable?: boolean;
    shouldCancel?: () => boolean;
    now?: () => Date;
    skipRateLimit?: boolean;
    synthesize?: (text: string, userId: number, voiceChoice?: string, maxChunkChars?: number) => Promise<string[]>;
    sendVoice?: (userId: number, audioPath: string, caption?: string) => Promise<any>;
  }
): Promise<{ ok: boolean; sentCount: number; error?: string }> {
  if (opts?.shouldCancel?.()) {
    return { ok: false, sentCount: 0, error: "task_cancelled" };
  }

  let speechInput =
    opts?.forceSummaryOnTable && isProspectionOrTableResponse(rawTextForSpeech)
      ? buildVoiceSpeechSummary(rawTextForSpeech, 1100)
      : cleanTextForTTS(rawTextForSpeech);

  if (!speechInput) {
    return { ok: false, sentCount: 0, error: "Sin contenido locutable tras limpiar formato." };
  }

  if (speechInput.length > TTS_MAX_CHARS) {
    speechInput = buildVoiceSpeechSummary(rawTextForSpeech, 3200);
  }

  if (!opts?.skipRateLimit && targetUserId > 0) {
    const nowMs = opts?.now ? opts.now().getTime() : Date.now();
    const recent = (ttsRequestTimestampsByUser.get(targetUserId) || []).filter(
      (ts) => nowMs - ts >= 0 && nowMs - ts < TTS_RATE_WINDOW_MS
    );
    if (recent.length >= TTS_MAX_PER_MINUTE) {
      ttsRequestTimestampsByUser.set(targetUserId, recent);
      return {
        ok: false,
        sentCount: 0,
        error: `Límite de frecuencia de audio alcanzado (máx. ${TTS_MAX_PER_MINUTE} notas por minuto).`,
      };
    }
    recent.push(nowMs);
    ttsRequestTimestampsByUser.set(targetUserId, recent);
  }

  const ttsFn = opts?.synthesize || ((txt, uId, v, m) => voiceService.textToSpeech(txt, uId, v, m));
  const sendFn =
    opts?.sendVoice ||
    (async (uId: number, audioPath: string, caption?: string) => {
      try {
        return await bot.api.sendVoice(
          uId,
          new InputFile(audioPath),
          caption ? { caption: caption.slice(0, 1000) } : undefined
        );
      } catch (voiceErr: any) {
        if (/VOICE_MESSAGES_FORBIDDEN/i.test(String(voiceErr?.message || voiceErr?.description || ""))) {
          return await bot.api.sendAudio(
            uId,
            new InputFile(audioPath),
            caption ? { caption: caption.slice(0, 1000) } : undefined
          );
        }
        throw voiceErr;
      }
    });

  let audioPaths: string[] = [];
  let sentCount = 0;
  try {
    if (opts?.shouldCancel?.()) {
      return { ok: false, sentCount: 0, error: "task_cancelled" };
    }
    audioPaths = await ttsFn(speechInput, targetUserId, opts?.voiceChoice);
    if (!Array.isArray(audioPaths) || audioPaths.length === 0) {
      return { ok: false, sentCount: 0, error: "No se pudo generar el archivo de audio (TTS vacío)." };
    }
    const boundedPaths = audioPaths.slice(0, TTS_MAX_CHUNKS);
    for (let i = 0; i < boundedPaths.length; i++) {
      if (opts?.shouldCancel?.()) {
        return { ok: false, sentCount, error: "task_cancelled" };
      }
      const fp = boundedPaths[i];
      if (!fp || !fs.existsSync(fp)) {
        return { ok: false, sentCount, error: "El archivo temporal de audio no existe." };
      }
      const fileBytes = fs.statSync(fp).size;
      if (fileBytes <= 0 || fileBytes > TTS_MAX_FILE_BYTES) {
        return {
          ok: false,
          sentCount,
          error: `El archivo de audio excede el límite permitido (${Math.round(fileBytes / 1024)} KB).`,
        };
      }
      await sendFn(targetUserId, fp, i === 0 ? opts?.caption : undefined);
      sentCount++;
    }
    return { ok: true, sentCount };
  } catch (err: any) {
    return {
      ok: false,
      sentCount,
      error: formatSafeErrorForLog(err) || "Fallo al enviar nota de voz",
    };
  } finally {
    for (const fp of audioPaths) {
      try {
        if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {}
    }
  }
}

export async function handleTelegramReadAloudTurn(
  userId: number,
  rawText: string,
  deps?: {
    getLastAssistantMessage?: (userId: number) => Promise<string | null>;
    getMuteVoice?: (userId: number) => Promise<boolean>;
    setMuteVoice?: (userId: number, mute: boolean) => Promise<void>;
    sendVoiceChunks?: (
      userId: number,
      text: string,
      opts?: { caption?: string; forceSummaryOnTable?: boolean }
    ) => Promise<{ ok: boolean; sentCount: number; error?: string }>;
    sendTextReply?: (userId: number, text: string) => Promise<void>;
  }
): Promise<{ handled: boolean; audioSent: boolean; usedFallbackText: boolean; replyText?: string }> {
  const intent = parseReadAloudPreviousMessageIntent(rawText);
  if (!intent.matched) {
    return { handled: false, audioSent: false, usedFallbackText: false };
  }

  const getLastFn = deps?.getLastAssistantMessage || ((uid) => dbService.getLastAssistantMessage(uid));
  const getMuteFn = deps?.getMuteVoice || ((uid) => dbService.getMuteVoice(uid));
  const setMuteFn = deps?.setMuteVoice || ((uid, val) => dbService.setMuteVoice(uid, val));
  const voiceFn =
    deps?.sendVoiceChunks || ((uid, txt, opts) => sendTelegramVoiceChunks(uid, txt, opts));
  const replyTextFn =
    deps?.sendTextReply ||
    (async (uid, txt) => {
      await safeSendMessageWithResult(bot, uid, txt);
    });

  const lastAssistantMsg = await getLastFn(userId);
  if (!lastAssistantMsg || !lastAssistantMsg.trim()) {
    const emptyNotice =
      "ℹ️ No tengo ninguna respuesta anterior reciente para leer en voz alta. Envíame primero tu consulta o pídeme una respuesta hablada directamente.";
    await replyTextFn(userId, emptyNotice);
    return { handled: true, audioSent: false, usedFallbackText: true, replyText: emptyNotice };
  }

  const wasMuted = await getMuteFn(userId).catch(() => false);
  if (wasMuted) {
    await setMuteFn(userId, false).catch(() => {});
  }

  const voiceRes = await voiceFn(userId, lastAssistantMsg, { forceSummaryOnTable: true });
  if (voiceRes.ok) {
    if (intent.alsoText) {
      await replyTextFn(userId, lastAssistantMsg);
    }
    return { handled: true, audioSent: true, usedFallbackText: false };
  }

  const safeErr = formatSafeErrorForLog(voiceRes.error || "TTS no disponible");
  const fallbackMsg = `⚠️ **No pude generar ni enviar la nota de audio (${safeErr}). Aquí tienes la lectura por escrito:**\n\n${lastAssistantMsg}`;
  await replyTextFn(userId, fallbackMsg);
  return { handled: true, audioSent: false, usedFallbackText: true, replyText: fallbackMsg };
}

export function buildBackgroundTaskDeps(): BackgroundTaskDeps {
  return {
    telegramSender: async (targetUserId, text, opts) =>
      await safeSendMessageWithResult(bot, targetUserId, text, opts),
    telegramVoiceSender: async (targetUserId, text, opts) => {
      const res = await sendTelegramVoiceChunks(targetUserId, text, {
        caption: opts?.caption,
        forceSummaryOnTable: true,
        shouldCancel: opts?.shouldCancel,
      });
      return { ok: res.ok, error: res.error };
    },
    whatsappSender: async (ownerUserId, chatId, text, accountId, opts) => {
      const [{ whatsappVoiceService, formatWhatsAppReplyText }] = await Promise.all([
        import("./services/whatsappVoice.js"),
      ]);
      const wantAudio = opts?.deliveryFormat === "audio";
      const formatted = formatWhatsAppReplyText(text);
      const userVoice = wantAudio
        ? await dbService.getUserVoice(ownerUserId).catch(() => "Alvaro")
        : "Alvaro";
      const sendRes = await whatsappVoiceService.sendReplyWithOptionalVoice({
        chatId,
        text: formatted,
        channel: "WHATSAPP",
        accountId,
        forceVoice: wantAudio,
        userId: ownerUserId,
        voiceName: userVoice,
      });
      if (wantAudio && sendRes.textSent && !sendRes.voiceSent) {
        await whatsappVoiceService
          .sendReplyWithOptionalVoice({
            chatId,
            text: `⚠️ No pude generar ni enviar la nota de audio (${formatSafeErrorForLog(sendRes.voiceError || "TTS no disponible")}); arriba tienes la respuesta por escrito.`,
            channel: "WHATSAPP",
            accountId,
            skipVoice: true,
          })
          .catch(() => {});
      }
      return {
        ok: sendRes.textSent,
        error: sendRes.textError,
        voiceSent: sendRes.voiceSent,
        voiceError: sendRes.voiceError,
      };
    },
  };
}

async function safeReply(ctx: any, text: string) {
  await safeSendMessage(bot, ctx.chat.id, text);
}

async function sendPendingWhatsAppGeneratedDocuments(
  userId: number,
  waChatId: string,
  accountId?: string
): Promise<void> {
  const pendingDocs = consumePendingWhatsAppDocuments(userId);
  if (!pendingDocs.length) return;

  const { unipileService } = await import("./services/unipileService.js");
  for (const doc of pendingDocs) {
    try {
      if (fs.existsSync(doc.filePath)) {
        const upRes = await unipileService.sendWhatsAppAttachment(waChatId, doc.filePath, {
          accountId,
          filename: doc.filename,
          caption: doc.caption,
        });
        if (!upRes.ok) {
          console.warn(`⚠️ No se pudo adjuntar ${doc.filename} en WhatsApp:`, upRes.error);
        }
      }
    } catch (err: any) {
      console.error(`⚠️ Error adjuntando archivo en WhatsApp (${doc.filename}):`, err?.message || err);
    } finally {
      try {
        if (fs.existsSync(doc.filePath)) fs.unlinkSync(doc.filePath);
      } catch {}
    }
  }
}

async function buildMarketingPublishGuardMessage(userId: number): Promise<string> {
  const { marketingManager } = await import("./marketing/manager.js");
  const lastDraft = marketingManager.getLastDraft(userId);
  if (!lastDraft) {
    return (
      "ℹ️ No hay ningún borrador generado pendiente de publicación en Marketing Studio.\n" +
      "Primero genera uno con `/marketing short [tema]`, `/marketing video [tema]` o `/marketing post [tema]`."
    );
  }
  const pubUrls = lastDraft.publishedUrls && typeof lastDraft.publishedUrls === "object"
    ? Object.entries(lastDraft.publishedUrls).filter(([, u]) => Boolean(u))
    : [];
  if (lastDraft.status === "published" && pubUrls.length > 0) {
    const urlLines = pubUrls.map(([net, url]) => `• ${net}: ${url}`).join("\n");
    return (
      `✅ El borrador #${lastDraft.id.slice(0, 8)} ("${lastDraft.topic}") ya fue publicado con aprobación HITL:\n\n${urlLines}`
    );
  }
  return (
    `⏳ El borrador #${lastDraft.id.slice(0, 8)} ("${lastDraft.topic}" · formato: ${lastDraft.format}) está en estado \`${lastDraft.status}\`.\n\n` +
    `🛡️ Por protocolo Human-in-the-Loop (HITL), nunca publico en LinkedIn, X/Twitter, Facebook, Instagram ni YouTube desde una orden de texto libre. Abre Telegram (@Silvania_Core_Agent_Bot) y pulsa el botón **"✅ Aprobar y Publicar"** en la tarjeta del borrador.`
  );
}

async function dispatchOwnerMarketingFromWhatsApp(userId: number, rawArgs: string): Promise<string> {
  const caps = await resolveUserCapabilities(userId).catch(() => null);
  if (!caps || !caps.modules.marketing) {
    return "❌ Silvania Marketing Studio no está habilitado en tu plan actual.";
  }

  const cleanArgs = String(rawArgs || "").trim();
  if (!cleanArgs) {
    return (
      "🚀 *Silvania Marketing Studio (desde WhatsApp Jefe)*\n\n" +
      "Puedes lanzar borradores directamente con:\n" +
      "• `/marketing video [tema]` — Vídeo 16:9 largo\n" +
      "• `/marketing short [tema]` — Short vertical 9:16\n" +
      "• `/marketing post [linkedin|x|telegram] [tema]` — Post para redes\n" +
      "• `/marketing campaña [tema]` — Pack omnicanal completo\n" +
      "• `/marketing status` — Estado del último borrador y aprobación HITL\n\n" +
      "🛡️ Recibirás siempre el borrador + botón HITL de publicación en Telegram (@Silvania_Core_Agent_Bot)."
    );
  }

  const parts = cleanArgs.split(/\s+/);
  const subCmd = parts[0].toLowerCase();

  if (
    subCmd === "publica" ||
    subCmd === "publicar" ||
    subCmd === "publish" ||
    (/^(?:campa[ñn]a|campana|pack)$/i.test(subCmd) && /^(?:publica|publicar|difunde)\b/i.test(parts[1] || "")) ||
    (parts.some((p) => /^publica/i.test(p)) && /\b(?:short|v[ií]deo|anterior|borrador|redes)\b/i.test(cleanArgs))
  ) {
    return await buildMarketingPublishGuardMessage(userId);
  }

  if (subCmd === "status" || subCmd === "estado") {
    const { marketingManager } = await import("./marketing/manager.js");
    const lastDraft = marketingManager.getLastDraft(userId);
    if (!lastDraft) return "ℹ️ No hay borradores de Marketing Studio registrados todavía.";
    const pubEntries = lastDraft.publishedUrls
      ? Object.entries(lastDraft.publishedUrls).filter(([, v]) => Boolean(v))
      : [];
    const pubText = pubEntries.length > 0
      ? `\n🔗 Publicado:\n${pubEntries.map(([k, v]) => `• ${k}: ${v}`).join("\n")}`
      : "\n🛡️ Pendiente de pulsar '✅ Aprobar y Publicar' en tu Telegram (@Silvania_Core_Agent_Bot).";
    return `📊 Último borrador #${lastDraft.id.slice(0, 8)} ("${lastDraft.topic}" · ${lastDraft.format}) — Estado: ${lastDraft.status}${pubText}`;
  }

  if (subCmd === "campaña" || subCmd === "campana" || subCmd === "campaign" || subCmd === "pack") {
    const topic = parts.slice(1).join(" ").trim();
    if (!topic) return "⚠️ Indica el tema después de `/marketing campaña [tema]`.";
    void (async () => {
      try {
        const { marketingManager } = await import("./marketing/manager.js");
        await marketingManager.createCampaignPack(topic, userId, bot);
      } catch (err: any) {
        await safeSendMessage(bot, userId, `❌ Error en Campaña Omnicanal lanzada desde WhatsApp: ${err?.message || err}`).catch(() => {});
      }
    })();
    return `🧠 Silvania Marketing Studio en marcha (Campaña Omnicanal).\n\nTema: "${topic}"\nTe enviaré la vista previa completa y los controles HITL en Telegram (@Silvania_Core_Agent_Bot) en cuanto termine el render.`;
  }

  let format: any = "social_post";
  let targetPlatform: any = undefined;
  let topicStartIndex = 0;

  if (subCmd === "post") {
    topicStartIndex = 1;
    const nextArg = (parts[1] || "").toLowerCase();
    if (nextArg === "linkedin" || nextArg === "x" || nextArg === "twitter" || nextArg === "telegram") {
      targetPlatform = nextArg === "twitter" ? "x" : nextArg;
      topicStartIndex = 2;
    }
  } else if (subCmd === "video" || subCmd === "youtube") {
    format = "youtube_long";
    topicStartIndex = subCmd === "video" && (parts[1] || "").toLowerCase() === "youtube" ? 2 : 1;
  } else if (subCmd === "short" || subCmd === "shorts") {
    format = (parts[1] || "").toLowerCase() === "tiktok" ? "tiktok" : "youtube_short";
    topicStartIndex = (parts[1] || "").toLowerCase() === "tiktok" ? 2 : 1;
  } else if (subCmd === "tiktok") {
    format = "tiktok";
    topicStartIndex = 1;
  } else if (subCmd === "whatsapp" || subCmd === "wa") {
    format = "whatsapp_video";
    targetPlatform = "whatsapp";
    topicStartIndex = 1;
  } else if (subCmd === "linkedin") {
    format = "social_post";
    targetPlatform = "linkedin";
    topicStartIndex = 1;
  } else if (subCmd === "x" || subCmd === "twitter") {
    format = "social_post";
    targetPlatform = "x";
    topicStartIndex = 1;
  } else if (["config", "perfil", "proyecto", "proyectos", "project", "montar", "assemble", "setup", "drive", "marca", "draft"].includes(subCmd)) {
    return `ℹ️ El subcomando \`/marketing ${subCmd}\` usa menús interactivos propios de Telegram. Ábrelo desde @Silvania_Core_Agent_Bot.`;
  }

  const topic = parts.slice(topicStartIndex).join(" ").trim();
  if (!topic) {
    return "⚠️ Indica el tema después del subcomando. Ej: `/marketing video CoreAgent en WhatsApp y Web`";
  }

  void (async () => {
    try {
      const { marketingManager } = await import("./marketing/manager.js");
      await marketingManager.createAndReviewDraft(topic, format, userId, bot, { targetPlatform });
    } catch (err: any) {
      await safeSendMessage(bot, userId, `❌ Error en Marketing Studio desde WhatsApp: ${err?.message || err}`).catch(() => {});
    }
  })();

  return `🧠 Silvania Marketing Studio en marcha (${format}${targetPlatform ? ` · ${targetPlatform.toUpperCase()}` : ""}).\n\nTema: "${topic}"\nEn cuanto termine el render, recibirás el borrador + vídeo y los botones HITL para aprobar y publicar en tu Telegram (@Silvania_Core_Agent_Bot).`;
}

async function sendPendingGeneratedDocuments(ctx: any, userId: number) {
  const pendingDocs = consumePendingTelegramDocuments(userId);
  if (!pendingDocs.length) return;

  for (const doc of pendingDocs) {
    try {
      if (fs.existsSync(doc.filePath)) {
        const captionOpt = doc.caption ? { caption: doc.caption.slice(0, 900) } : undefined;
        if (doc.kind === "video") {
          try {
            await ctx.replyWithVideo(new InputFile(doc.filePath, doc.filename), captionOpt);
          } catch {
            await ctx.replyWithDocument(new InputFile(doc.filePath, doc.filename), captionOpt);
          }
        } else {
          await ctx.replyWithDocument(new InputFile(doc.filePath, doc.filename), captionOpt);
        }
      }
    } catch (err: any) {
      console.error(`⚠️ Error adjuntando archivo en Telegram (${doc.filename}):`, err?.message || err);
    } finally {
      try {
        if (fs.existsSync(doc.filePath)) fs.unlinkSync(doc.filePath);
      } catch {}
    }
  }
}

/**
 * Bootstrap canónico tras vinculación OAuth exitosa:
 * Resuelve y persiste en drive_folders la jerarquía canónica:
 * silvania -> skills, historial, prompts, documentos, temas.
 * Sincroniza y re-enlaza skills si la carpeta canónica en Drive aún no las tiene.
 */
async function bootstrapUserDriveFolders(userId: number, caps?: UserPlanCapabilities): Promise<void> {
  try {
    const effectiveCaps = caps ?? (await resolveUserCapabilities(userId));
    const now = new Date();
    const madridTime = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Madrid" }));
    const YYYY = madridTime.getFullYear().toString();
    const MM = (madridTime.getMonth() + 1).toString().padStart(2, "0");

    const standardPaths = [
      ["silvania"],
      ["silvania", "skills"],
      ["silvania", "historial"],
      ["silvania", "historial", YYYY],
      ["silvania", "historial", YYYY, MM],
      ["silvania", "prompts"],
      ["silvania", "documentos"],
      ["silvania", "temas"],
      ["silvania", "transcripciones"]
    ];

    for (const p of standardPaths) {
      const folderId = await folderCacheService.getOrCreateFolderPath(userId, p);
      console.log(`📁 [Drive Bootstrap] ${p.join("/")} -> ${formatSafeOpaqueRef(folderId, "drv")} actor=${formatSafeUserAlias(userId)}`);
    }

    // Bootstrap idempotente de perfil unificado silvania/negocio/, config.json y silvania/coreagent/
    try {
      const { userWorkspaceProfile } = await import("./services/userWorkspaceProfile.js");
      await userWorkspaceProfile.bootstrapUserWorkspace(userId);
    } catch (profErr: any) {
      console.warn(`⚠️ [Drive Bootstrap] Error en bootstrap silvania/negocio/:`, formatSafeErrorForLog(profErr));
    }

    try {
      const { agentProfilesService } = await import("./services/agentProfiles.js");
      await agentProfilesService.ensureCoreAgentStructure(userId, true);

      if (effectiveCaps.modules.setter) {
        await agentProfilesService.ensureSetterStructure(userId, true);
        console.log(`🎯 [Drive Bootstrap] Carpetas silvania/setter/ listas según plan (${effectiveCaps.planKey}) actor=${formatSafeUserAlias(userId)}.`);
      }

      if (effectiveCaps.modules.marketing) {
        await agentProfilesService.ensureMarketingStructure(userId, true);
        console.log(`🎨 [Drive Bootstrap] Carpetas silvania/marketing/ listas según plan (${effectiveCaps.planKey}) actor=${formatSafeUserAlias(userId)}.`);
      }
    } catch (modErr: any) {
      console.warn(`⚠️ [Drive Bootstrap] Error en bootstrap de perfiles/módulos:`, formatSafeErrorForLog(modErr));
    }

    // Sincronizar o re-subir skills a la carpeta canónica
    try {
      const { skillLoader } = await import("./services/skillLoader.js");
      await skillLoader.syncSkillsFromDrive(userId);
    } catch (skillErr: any) {
      console.warn(`⚠️ [Drive Bootstrap] Error en syncSkillsFromDrive durante bootstrap:`, formatSafeErrorForLog(skillErr));
    }

    console.log(`✅ [Drive Bootstrap] Carpetas canónicas y del plan (${effectiveCaps.planKey}) listas actor=${formatSafeUserAlias(userId)}.`);
  } catch (err: any) {
    console.error(`❌ [Drive Bootstrap] Error en bootstrap actor=${formatSafeUserAlias(userId)}:`, formatSafeErrorForLog(err));
  }
}

app.get("/auth/google/callback", rateLimiter(10, 60000), async (req: any, res: any) => {
  const { code, state } = req.query;
  if (!code || !state) {
    trackEvent(ANALYTICS_EVENTS.TG_AUTH_FAILED, "oauth", "oauth:anon", { reason: "missing_params" });
    return res.status(400).send("Faltan parámetros code o state.");
  }

  // Rama dedicada: OAuth de YouTube para Marketing Studio (@silvania_ai) sin tocar /auth de Workspace
  const ytState = verifyYouTubeState(state as string);
  if (ytState) {
    try {
      const ytCreds = getYouTubeOAuthCredentials(ytState.mode);
      if (!ytCreds) {
        return res.status(500).send("No se encontraron las credenciales OAuth de YouTube.");
      }
      const tokenResponse = await axios.post("https://oauth2.googleapis.com/token", {
        code,
        client_id: ytCreds.client_id,
        client_secret: ytCreds.client_secret,
        redirect_uri: ytCreds.redirect_uri,
        grant_type: "authorization_code"
      });
      const ytRefreshToken = tokenResponse.data?.refresh_token;
      if (!ytRefreshToken) {
        trackEvent(ANALYTICS_EVENTS.TG_AUTH_FAILED, "oauth", ytState.userId, { reason: "youtube_missing_refresh_token" });
        return res.status(400).send("Google no devolvió refresh_token para YouTube. Revoca el acceso previo en myaccount.google.com/permissions y vuelve a autorizar.");
      }
      const { youtubePublisher } = await import("./marketing/services/youtubePublisher.js");
      const saved = await youtubePublisher.saveYouTubeRefreshToken(ytRefreshToken, {
        clientId: ytCreds.client_id,
        clientSecret: ytCreds.client_secret,
        clientMode: ytState.mode,
        updatedBy: ytState.userId,
      });
      if (!saved.ok) {
        trackEvent(ANALYTICS_EVENTS.TG_AUTH_FAILED, "oauth", ytState.userId, { reason: "youtube_validation_failed" });
        return res.status(500).send(`Error validando el token de YouTube: ${saved.error}`);
      }
      trackEvent(ANALYTICS_EVENTS.YT_AUTH_COMPLETED, "oauth", ytState.userId, {
        channelTitle: saved.channelTitle || "@silvania_ai",
        mode: ytState.mode
      });
      await bot.api.sendMessage(
        ytState.userId,
        `✅ Canal de YouTube reconectado con éxito: ${saved.channelTitle || "@silvania_ai"}\nYa puedes pulsar "Aprobar y Publicar" en cualquier borrador.`
      ).catch(() => {});
      return res.send(`
        <html>
          <head><title>YouTube Conectado — Silvania Marketing Studio</title><meta charset="utf-8"></head>
          <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background-color: #0b0f19; color: #f3f4f6;">
            <div style="background: rgba(17, 24, 39, 0.7); padding: 40px; border-radius: 20px; border: 1px solid rgba(255,255,255,0.08); display: inline-block;">
              <h1 style="color: #10b981;">🎬 ¡YouTube Reconectado!</h1>
              <p>Canal autorizado: <strong>${saved.channelTitle || "@silvania_ai"}</strong></p>
              <p style="color: #9ca3af;">Ya puedes cerrar esta ventana y volver a Telegram.</p>
            </div>
          </body>
        </html>
      `);
    } catch (ytCbErr: any) {
      const desc = ytCbErr?.response?.data?.error_description || ytCbErr?.response?.data?.error?.message || ytCbErr.message;
      console.error("❌ [YouTube OAuth Callback] Error:", desc);
      return res.status(500).send(`Error procesando autorización de YouTube: ${desc}`);
    }
  }
  
  const userId = verifySecureState(state as string);
  if (!userId) {
    console.warn(`⚠️ [OAuth Security] Intento de callback con estado inválido o alterado desde IP: ${req.ip}`);
    trackEvent(ANALYTICS_EVENTS.TG_AUTH_FAILED, "oauth", "oauth:invalid_state", { reason: "invalid_state" });
    return res.status(400).send("Estado de autorización inválido o expirado. Genere un nuevo enlace en Telegram usando /auth.");
  }

  try {
    const creds = getGoogleCredentials(userId);
    if (!creds) {
      return res.status(500).send("No se encontraron las credenciales del cliente de Google.");
    }

    const redirectUri = PUBLIC_URL 
      ? `${PUBLIC_URL}/auth/google/callback` 
      : `http://localhost:${PORT}/auth/google/callback`;

    // 1. Intercambiar el código por tokens usando el cliente del tier adecuado (prod vs beta)
    const tokenResponse = await axios.post("https://oauth2.googleapis.com/token", {
      code,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code"
    });

    const tokens = tokenResponse.data;
    const { access_token, refresh_token } = tokens;

    // 2. Obtener el email del usuario con el access_token
    const userinfoResponse = await axios.get("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${access_token}` }
    });

    const email = userinfoResponse.data.email;
    if (!email) {
      return res.status(400).send("No se pudo obtener el correo del usuario.");
    }

    console.log(`🔑 Vinculando actor=${formatSafeUserAlias(userId)} [Tier: ${creds.tier}] con ${formatSafeOpaqueRef(email, "mail")}...`);

    // Detección de cambio de cuenta Google para el mismo Telegram userId
    const previousEmail = await dbService.getUserEmail(userId);
    const emailChanged = !!(previousEmail && previousEmail.trim().toLowerCase() !== email.trim().toLowerCase());

    if (emailChanged) {
      console.log(`🔄 [OAuth Callback] Cambio de cuenta Google detectado actor=${formatSafeUserAlias(userId)}: ${formatSafeOpaqueRef(previousEmail, "mail")} -> ${formatSafeOpaqueRef(email, "mail")}`);
      // a) Limpiar credenciales gog del email anterior y del nuevo
      await clearUserGogCredentials(userId, previousEmail);
      await clearUserGogCredentials(userId, email);
      // b) Invalidar IDs canónicos viejos de Drive en DB y caché en memoria
      await folderCacheService.clearCache(userId);
      await dbService.clearDriveFolders(userId);
      // c) Invalidar caché local de skills de ese userId (no re-subir skills del disco del admin al Drive del demo)
      skillLoader.invalidateCache(userId);
      const localSkillsDir = path.resolve("skills", userId.toString());
      if (fs.existsSync(localSkillsDir)) {
        try {
          fs.rmSync(localSkillsDir, { recursive: true, force: true });
          console.log(`🧹 [OAuth Callback] Directorio local de skills purgado actor=${formatSafeUserAlias(userId)} tras cambio de cuenta.`);
        } catch (rmErr: any) {
          console.warn(`⚠️ [OAuth Callback] Error purgando directorio local de skills:`, rmErr.message);
        }
      }
    } else {
      await clearUserGogCredentials(userId, email);
    }

    // 3. Guardar el nuevo correo en la base de datos
    await dbService.setUserEmail(userId, email);
    trackEvent(ANALYTICS_EVENTS.TG_AUTH_COMPLETED, "oauth", userId, {
      tier: creds.tier,
      isNewLink: !previousEmail,
      emailChanged,
      hasRefreshToken: Boolean(refresh_token)
    });

    // 4. Importar el refresh_token a gog CLI si se recibió
    if (refresh_token) {
      const tokenObj = {
        email: email,
        client: creds.tier,
        authTier: creds.tier,
        services: ["gmail", "calendar", "drive", "sheets"],
        scopes: creds.scopes.split(" "),
        created_at: new Date().toISOString(),
        refresh_token: refresh_token
      };

      // Guardar el token en la base de datos (SaaS)
      await dbService.saveUserToken(userId, tokenObj);

      // Usar exactamente el mismo directorio de datos aislado por usuario que usa runGog
      const userAppdataPath = path.join(process.cwd(), "data", `user_${userId}`);
      if (!fs.existsSync(userAppdataPath)) {
        fs.mkdirSync(userAppdataPath, { recursive: true });
      }

      const executable = path.join(process.cwd(), "bin", process.platform === "win32" ? "gog.exe" : "gog");
      const customEnv = { 
        ...process.env, 
        APPDATA: userAppdataPath, 
        HOME: userAppdataPath, 
        USERPROFILE: userAppdataPath,
        GOG_KEYRING_PASSWORD: process.env.GOG_KEYRING_PASSWORD || "silvaniacoreagent",
        GOG_CLIENT: creds.tier
      };

      // Registrar credenciales del tier de cliente actual
      try {
        const userClientObj = {
          web: {
            client_id: creds.client_id,
            client_secret: creds.client_secret,
            redirect_uris: [redirectUri]
          }
        };
        const userCredsPath = path.join(userAppdataPath, "gmail-credentials.json");
        fs.writeFileSync(userCredsPath, JSON.stringify(userClientObj, null, 2));

        const clientCmd = `"${executable}" auth credentials "${userCredsPath}"`;
        execSync(clientCmd, { env: customEnv });
        if (creds.tier) {
          try {
            execSync(`"${executable}" --client=${creds.tier} auth credentials "${userCredsPath}"`, { env: customEnv });
          } catch {}
        }
      } catch (cErr: any) {
        console.error("❌ Error registrando credenciales en callback:", cErr.message);
      }

      const tempTokenPath = path.join(userAppdataPath, `temp_token_${userId}.json`);
      fs.writeFileSync(tempTokenPath, JSON.stringify(tokenObj, null, 2));

      const importCmd = `"${executable}" auth tokens import "${tempTokenPath}"`;
      console.log(`🔧 [gog] Importando token actor=${formatSafeUserAlias(userId)} (tier: ${creds.tier})`);

      try {
        execSync(importCmd, { env: customEnv });
        console.log(`✅ Token importado correctamente en gog actor=${formatSafeUserAlias(userId)} (${formatSafeOpaqueRef(email, "mail")}, tier: ${creds.tier})`);
      } catch (importErr: any) {
        console.error("❌ Error importando token en gog:", formatSafeErrorForLog(importErr.stderr?.toString() || importErr.message));
      } finally {
        try { fs.unlinkSync(tempTokenPath); } catch {}
      }

      await dbService.activateTrialOnAuth(userId).catch(() => ({ started: false, trialEndsAt: "" }));
      const caps = await resolveUserCapabilities(userId);
      syncTelegramCommandMenuForUser(userId, caps).catch(() => {});

      // Bootstrap canónico de carpetas en el Drive NUEVO según su plan contratado en segundo plano
      bootstrapUserDriveFolders(userId, caps).catch(bErr => {
        console.error("❌ [OAuth Callback] Error en bootstrap de carpetas:", bErr.message);
      });

      const checkoutUrl = `${PUBLIC_URL || `http://localhost:${PORT}`}/checkout?userId=${userId}`;
      const onboardingGuide = buildAuthOnboardingGuide({
        email,
        isAlreadyLinked: false,
        caps,
        checkoutUrl,
      });

      try {
        await safeSendMessage(bot, userId, onboardingGuide);
        await dbService.addMessage(userId, "assistant", onboardingGuide).catch(() => {});
        await sendPostAuthQuickActions(userId, caps, checkoutUrl).catch(() => {});
      } catch (tErr: any) {
        console.error("Error enviando guía post-/auth a Telegram:", tErr.message);
      }

      res.send(`
        <html>
          <head>
            <title>Conexión SilvaniaCoreAgent</title>
            <meta charset="utf-8">
          </head>
          <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background-color: #0b0f19; color: #f3f4f6; margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
            <div style="background: rgba(17, 24, 39, 0.7); padding: 40px; border-radius: 20px; border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 10px 30px rgba(0,0,0,0.5); display: inline-block;">
              <h1 style="color: #10b981; margin-bottom: 20px; font-size: 2.2rem;">⚡ ¡Vínculo Completado!</h1>
              <p style="color: #9ca3af; font-size: 1.1rem; margin-bottom: 20px;">Has autorizado correctamente el acceso para <strong>${email}</strong>.</p>
              <p style="color: #6b7280; font-size: 0.95rem;">Ya puedes cerrar esta ventana y regresar a Telegram.</p>
            </div>
          </body>
        </html>
      `);
    } else {
      await dbService.activateTrialOnAuth(userId).catch(() => ({ started: false, trialEndsAt: "" }));
      const caps = await resolveUserCapabilities(userId);
      syncTelegramCommandMenuForUser(userId, caps).catch(() => {});

      // Asegurar bootstrap si ya estaba vinculado previamente según su plan (un solo bootstrap)
      bootstrapUserDriveFolders(userId, caps).catch(bErr => {
        console.error("❌ [OAuth Callback] Error en bootstrap de carpetas:", bErr.message);
      });

      const checkoutUrl = `${PUBLIC_URL || `http://localhost:${PORT}`}/checkout?userId=${userId}`;
      const onboardingGuide = buildAuthOnboardingGuide({
        email,
        isAlreadyLinked: true,
        caps,
        checkoutUrl,
      });

      try {
        await safeSendMessage(bot, userId, onboardingGuide);
        await dbService.addMessage(userId, "assistant", onboardingGuide).catch(() => {});
        await sendPostAuthQuickActions(userId, caps, checkoutUrl).catch(() => {});
      } catch {}

      res.send(`
        <html>
          <head>
            <title>Conexión SilvaniaCoreAgent</title>
            <meta charset="utf-8">
          </head>
          <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background-color: #0b0f19; color: #f3f4f6; margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
            <div style="background: rgba(17, 24, 39, 0.7); padding: 40px; border-radius: 20px; border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 10px 30px rgba(0,0,0,0.5); display: inline-block;">
              <h1 style="color: #3b82f6; margin-bottom: 20px; font-size: 2.2rem;">🔗 Ya Vinculado</h1>
              <p style="color: #9ca3af; font-size: 1.1rem; margin-bottom: 20px;">Tu cuenta <strong>${email}</strong> ya cuenta con autorización previa.</p>
              <p style="color: #6b7280; font-size: 0.95rem;">Ya puedes cerrar esta ventana y regresar a Telegram.</p>
            </div>
          </body>
        </html>
      `);
    }
  } catch (err: any) {
    console.error("Error procesando la autenticación de Google:", err.message);
    res.status(500).send(`Error interno procesando la autenticación: ${err.message}`);
  }
});

// Ruta alternativa /oauth para redirigir al flujo oficial único
app.get("/oauth", (req: any, res: any) => {
  res.send(`
    <html>
      <head>
        <title>SilvaniaCoreAgent — Vinculación de Cuenta</title>
        <meta charset="utf-8">
      </head>
      <body style="font-family: -apple-system, sans-serif; text-align: center; padding: 50px; background-color: #0b0f19; color: #f3f4f6; margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center;">
        <div style="background: rgba(17, 24, 39, 0.7); padding: 40px; border-radius: 20px; border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 10px 30px rgba(0,0,0,0.5); display: inline-block;">
          <h1 style="color: #3b82f6; margin-bottom: 20px; font-size: 2rem;">⚡ Vinculación Oficial de Google</h1>
          <p style="color: #9ca3af; font-size: 1.1rem; margin-bottom: 20px;">Para vincular tu cuenta con Silvania CoreAgent, abre tu chat en Telegram y envía el comando <code>/auth</code>.</p>
          <p style="color: #6b7280; font-size: 0.95rem;">Esto generará un enlace seguro y único adaptado a tu cuenta.</p>
        </div>
      </body>
    </html>
  `);
});

export async function registerTelegramWebhook(
  botInstance: { api: { setWebhook: (url: string) => Promise<unknown> } },
  publicUrl: string,
  botToken: string,
  logger: Pick<Console, "log" | "error"> = console
): Promise<boolean> {
  const cleanBase = String(publicUrl || "").trim().replace(/\/+$/, "");
  const cleanToken = String(botToken || "").trim();
  if (!cleanBase || !cleanToken) return false;
  try {
    await botInstance.api.setWebhook(`${cleanBase}/bot${cleanToken}`);
    logger.log("📡 Webhook de Telegram configurado correctamente.");
    return true;
  } catch (err: any) {
    logger.error("❌ Error configurando webhook de Telegram:", formatSafeErrorForLog(err));
    return false;
  }
}

if (!IS_HTTP_TEST_MODE) {
  if (PUBLIC_URL) {
    app.use(express.json());
    app.post(`/bot${config.telegram.token}`, (req: any, res: any) => {
      res.sendStatus(200);
      bot.handleUpdate(req.body).catch(err => {
        console.error("❌ Error procesando update de Telegram:", formatSafeErrorForLog(err));
      });
    });
    void registerTelegramWebhook(bot, PUBLIC_URL, config.telegram.token);
  }

  app.listen(PORT, () => {
    console.log(`📡 Servidor Express de callback OAuth escuchando en puerto ${PORT}`);
  });
}

// Función unificada de envío manual o directo del briefing matinal diario (reutiliza exactamente el motor aislado de morningBriefing)
export async function sendMorningMessages(botInstance: Bot) {
  console.log("🌞 [Cron] Iniciando generación de briefings matutinos...");
  try {
    const candidateIds = new Set<number>([getPrimaryAdminUserId()]);
    const users = await dbService.getAllUsers();
    for (const u of users) {
      const uid = Number(u?.userId);
      if (Number.isInteger(uid) && uid > 0) candidateIds.add(uid);
    }
    for (const uid of dbService.getAllKnownProactiveUserIds()) {
      if (Number.isInteger(uid) && uid > 0) candidateIds.add(uid);
    }

    for (const userId of candidateIds) {
      const elig = await evaluateMorningBriefingEligibility(userId);
      if (!elig.eligible) {
        continue;
      }

      await userContextStore.run({ userId }, async () => {
        try {
          const built = await buildOwnerMorningBriefing(userId);
          await safeSendMessage(botInstance, userId, built.text);
          console.log(`🌞 [Cron] Briefing matinal enviado con éxito actor=${formatSafeUserAlias(userId)} (cal=${built.calendar.state}, tier=${built.calendar.oauthTier})`);
        } catch (err: any) {
          console.error(`❌ [Cron] Error enviando briefing matinal actor=${formatSafeUserAlias(userId)}:`, formatSafeErrorForLog(err));
        }
      });
    }

    // Enviar como máximo 1 resumen técnico agregado separado al administrador (sin PII ni emails)
    const adminId = getPrimaryAdminUserId();
    const adminPrefs = dbService.getBackgroundTaskPrefs(adminId);
    if (!adminPrefs.noticesPaused) {
      const adminSummary = await buildMinimizedAdminAuthSummary();
      if (adminSummary) {
        try {
          await safeSendMessage(botInstance, adminId, adminSummary);
        } catch (adminErr: any) {
          console.error("❌ [Cron] Error enviando resumen técnico agregado al admin:", formatSafeErrorForLog(adminErr));
        }
      }
    }
  } catch (err: any) {
    console.error("❌ [Cron] Error general en sendMorningMessages:", formatSafeErrorForLog(err));
  }
}

if (!IS_HTTP_TEST_MODE) {
  // Iniciar worker persistente de tareas en segundo plano + briefing diario 06:30 idempotente + crons operativos/eventos Fase A/B/C
  // (Se unifica aquí el briefing matinal para evitar duplicados ante reinicios o múltiples instancias)
  startBackgroundTaskSystem(buildBackgroundTaskDeps());

  // Iniciar cron de marketing rotativo exclusivo para administradores (HITL)
  startMarketingAdminCron(bot);
}

// Middleware de prioridad absoluta para el administrador Jesús
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (userId === 1572946817) {
    // Bypass prioritario inmediato para Jesús
    await next();
    return;
  }
  await next();
});

// Middleware de seguridad: Whitelist (adaptado para SaaS)
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!userId) return;

  const allowed = config.telegram.allowedUsers;
  const isSaasOpen = true; // Habilitar acceso SaaS para todos los usuarios. Los privilegios administrativos siguen protegidos por ID.

  if (!isSaasOpen && !allowed.includes(userId)) {
    console.log(`⚠️ Acceso denegado para actor=${formatSafeUserAlias(userId)}`);
    return; // Ignorar
  }
  await next();
});

// Middleware de Facturación / Suscripción
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!userId) return;

  // Los administradores (usuarios en la whitelist del bot o ID prioritario de Jesús) están exentos de facturación
  const isAdmin = userId === 1572946817 || config.telegram.allowedUsers.includes(userId);
  if (isAdmin) {
    await next();
    return;
  }

  // Permitir siempre comandos básicos + conversación natural en Modo Gratuito (sin herramientas ni OCR)
  const text = ctx.message?.text || "";
  const isBasicCommand = /^\/(?:start|auth|login|help|ayuda|plan|planes|suscripcion|voz|voice|eva|canal|clear|metricas|métricas|metrics|stats)\b/i.test(text.trim());
  const isCommandAttempt = text.trim().startsWith("/");

  if (isCommandAttempt && !isBasicCommand) {
    try {
      const caps = await resolveUserCapabilities(userId);
      if (!hasExecutiveToolsAccess(caps)) {
        trackEvent(ANALYTICS_EVENTS.TG_BILLING_BLOCKED, "telegram", userId);
        const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
        const coreUrl = buildPlanCheckoutUrl(baseUrl, userId, "coreagent");
        const proUrl = buildPlanCheckoutUrl(baseUrl, userId, "pro_setter");
        const suiteUrl = buildPlanCheckoutUrl(baseUrl, userId, "suite");
        const authUrl = getAuthUrl(userId);
        const live = isLiveCheckoutEnabled();
        const showPrices = arePublicPricesVisible();
        await safeReply(
          ctx,
          `🔒 **Modo Gratuito Conversacional activo**\n\n` +
          `${caps.isBlocked ? "Tu periodo de prueba de 7 días ha finalizado." : "Aún no has conectado Google Workspace ni activado un plan."}\n` +
          `Puedes seguir hablando conmigo gratis en lenguaje natural sobre tu negocio o pedir información de Silvania (sin herramientas ni OCR).\n\n` +
          `📦 **Para desbloquear comandos y herramientas:**\n` +
          `${authUrl ? `• **Prueba 7 días CoreAgent Básico / Oficina:** [Conectar Google (/auth)](${authUrl})\n` : `• **Prueba 7 días CoreAgent Básico / Oficina:** ejecuta \`/auth\`\n`}` +
          `• **${getPlanTierDisplayLabel("coreagent", showPrices)}:** Workspace, OCR, YouTube y Voz → [Solicitar CoreAgent](${coreUrl})\n` +
          `• **${getPlanTierDisplayLabel("pro_setter", showPrices)}:** + WhatsApp QR, WhatsApp Jefe, Setter IA y Widget Web → [Solicitar Pro Negocio](${proUrl})\n` +
          `• **${getPlanTierDisplayLabel("suite", showPrices)}:** + Marketing Studio HITL → [Solicitar Premium](${suiteUrl})\n\n` +
          `${live ? "👉 Elige la opción que prefieras para activarlo." : "🛡️ _Sin tarifas públicas ni cobro automático todavía: puedes probar 7 días gratis con `/auth` o solicitar activación asistida._"}`
        );
        return;
      }
    } catch (err: any) {
      console.error("❌ Error comprobando estado de facturación:", err.message);
    }
  }
  await next();
});

// Middleware ligero de telemetría de interacciones en Telegram (texto, voz, foto, documento, vídeo)
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  const msg = ctx.message;
  if (userId && msg) {
    const rawTxt = msg.text || "";
    if (!rawTxt.startsWith("/")) {
      const mediaType = msg.voice
        ? "voice"
        : msg.photo
          ? "photo"
          : msg.document
            ? "document"
            : msg.video_note
              ? "video_note"
              : msg.video
                ? "video"
                : "text";
      trackEvent(ANALYTICS_EVENTS.TG_MESSAGE, "telegram", userId, { mediaType });
    }
  }
  await next();
});

async function handleHelpCommand(ctx: any) {
  const userId = ctx.from?.id;
  const caps = userId ? await resolveUserCapabilities(userId) : null;
  const lines: string[] = [
    `🧭 **Menú de Comandos y Capacidades (por categorías)**`,
    ``,
    `🚀 **Inicio y Cuenta**`,
    `• \`/start\` — Presentación o recargar configuración y prompts de Drive`,
    `• \`/auth\` — Vincular Google y crear carpetas según tu plan`,
    `• \`/plan\` — Tu nivel actual, planes disponibles y enlaces de activación`,
    ...(!caps || hasExternalChannelsAccess(caps)
      ? [
          `• \`/whatsapp\` — Conectar WhatsApp QR y \`/whatsapp jefe\` (CoreAgent en tu móvil)`,
          `• \`/widget\` — Tu script web con IA, citas en Calendar y alertas Telegram`,
        ]
      : [
          `• 🔒 _Canales Pro (\`/whatsapp\`, \`/whatsapp jefe\` y \`/widget\`): disponibles desde **${getPlanTierDisplayLabel("pro_setter")}**_`,
        ]),
    ``,
    `🧩 **Configuración, Negocio y Prompts**`,
    `• \`/perfil\` — Perfil personal, firma para correos y objetivos`,
    `• \`/negocio\` — Ficha de empresa, objetivos y rol (\`/negocio rol ...\`)`,
    `• _(Prompts fijos)_ — Guarda archivos \`.md\`/\`.txt\` en \`silvania/prompts/\` de Drive y ejecuta \`/start\` para cargarlos`,
    ``,
    `🎙️ **Voz y Lectura en Voz Alta**`,
    `• \`/voz\` — Elegir entre voz **Álvaro** o **Lucía**`,
    `• Comandos naturales: _"lee esto"_, _"habla"_, _"para voz"_, _"activa la voz"_, _"pon la voz de Lucía"_`,
    ``,
    `📄 **Productividad por Lenguaje Natural o Voz**`,
    `• Agenda Google Calendar, envío de emails (\`gmail.send\`), Google Sheets/facturas, PDFs/Word/Google Docs, PowerPoint/Google Slides, vídeos resumen 2D e investigación web.`,
  ];

  if (caps?.modules.setter) {
    lines.push(
      ``,
      `🎯 **Setter IA (activo en tu plan)**`,
      `• \`/setter\` — Estado y modo \`HITL\` / \`Autónomo\``,
      `• \`/setter config\` — Oferta, ICP/exclusiones y objeciones (\`silvania/setter/\`)`
    );
  }

  if (caps?.modules.marketing) {
    lines.push(
      ``,
      `🎨 **Marketing Studio (activo en tu plan)**`,
      `• \`/marketing\` — Vídeos, shorts, WhatsApp y posts HITL`,
      `• \`/marketing config\` / \`/marketing setup\` — Ficha de marca y carpetas Drive (\`silvania/marketing/\`)`
    );
  }

  lines.push(
    ``,
    `🛠️ **Ayuda y Sistema**`,
    `• \`/tareas\` — Ver, aprobar, cancelar o pausar avisos proactivos`,
    `• \`/eva\` — Información sobre Eva (logopedia en la web)`,
    `• \`/canal\` — Canal oficial de novedades y demos`,
    `• \`/clear\` — Reiniciar memoria de conversación`,
    ...(caps?.isAdmin ? [`• \`/metricas\` — Métricas de uso y crecimiento (admin)`] : []),
    ``,
    `💡 _Pulsa \`/\` en el cuadro de texto para abrir este menú interactivo o háblame normal para ir completando tus fichas._`
  );

  await safeReply(ctx, lines.join("\n"));
}

async function handleMetricasCommand(ctx: any, rawArgInput: string = "") {
  const userId = ctx.from?.id || 0;
  if (!isMetricsAdminUser(userId)) {
    return await ctx.reply("Comando solo para administradores.");
  }

  const rawArg = String(rawArgInput || "").trim().toLowerCase();
  const baseUrl = PUBLIC_URL || `http://localhost:${PORT}`;
  const dashboardUrl = `${baseUrl}/founder/metrics`;

  if (rawArg === "exportar" || rawArg === "csv") {
    try {
      const csvContent = buildAnalyticsCsv("30d");
      const localDataPath = path.join(process.cwd(), "data");
      if (!fs.existsSync(localDataPath)) {
        fs.mkdirSync(localDataPath, { recursive: true });
      }
      const tempPath = path.join(localDataPath, `metricas_silvania_${Date.now()}.csv`);
      fs.writeFileSync(tempPath, csvContent, "utf8");
      await ctx.replyWithDocument(new InputFile(tempPath), {
        caption: `📊 Eventos de crecimiento y conversión de los últimos 30 días (CSV).\nDescarga directa: ${baseUrl}/api/founder/metrics.csv?range=30d`
      });
      try { fs.unlinkSync(tempPath); } catch {}
      return;
    } catch (err: any) {
      return await safeReply(
        ctx,
        `❌ Error enviando el adjunto CSV (${err.message}).\nPuedes descargarlo directamente aquí: [Descargar CSV métricas](${baseUrl}/api/founder/metrics.csv?range=30d)`
      );
    }
  }

  const range = normalizeRange(rawArg || "7d");
  const report = formatTelegramMetricsReport(range, dashboardUrl);
  return await safeReply(ctx, report);
}

// Comando /start - Presentación completa con capacidades Workspace (pre-auth) y recarga/descubrimiento natural (post-auth)
bot.command("start", async (ctx) => {
  try {
    const startUserId = ctx.from?.id;
    const startPayload = String(ctx.match || "").trim().toLowerCase();
    if (startPayload === "deck_vivian" && startUserId && isMetricsAdminUser(startUserId)) {
      await ctx.reply("📊 Generando tu presentación ejecutiva de 10 diapositivas para el directo B2B (.pptx + Google Slides)...");
      const { createPresentationTool } = await import("./tools/documents.js");
      const { VIVIAN_B2B_DECK_PARAMS } = await import("./config/vivianDeck.js");
      const deckResult = await createPresentationTool({
        ...VIVIAN_B2B_DECK_PARAMS,
        parent_id: "silvania/presentaciones",
        userId: startUserId,
      });
      await sendPendingGeneratedDocuments(ctx, startUserId);
      await safeReply(ctx, deckResult);
      return;
    }

    const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
    const authUrl = startUserId ? getAuthUrl(startUserId) : null;
    const coreUrl = startUserId ? buildPlanCheckoutUrl(baseUrl, startUserId, "coreagent") : `${baseUrl}/coreagent`;
    const proUrl = startUserId ? buildPlanCheckoutUrl(baseUrl, startUserId, "pro_setter") : `${baseUrl}/coreagent`;
    const suiteUrl = startUserId ? buildPlanCheckoutUrl(baseUrl, startUserId, "suite") : `${baseUrl}/#marketing`;
    let welcomeKeyboard: InlineKeyboard | undefined;

    let welcomeText =
      `👋 ¡Hola! Soy **Silvania CoreAgent**, tu **oficina digital** modular en Telegram: agentes especializados que impulsan tu trabajo, no lo reemplazan.\n\n` +
      `🆓 **Modo Gratuito Conversacional ya activo:** puedes hablar conmigo ahora mismo por aquí para resolver dudas sobre tu negocio o conocer qué hace Silvania (*sin herramientas de Google Workspace, sin OCR, sin WhatsApp ni Widget web*).\n\n` +
      `🚀 **Niveles y herramientas que puedes activar cuando quieras:**\n` +
      `• 💼 **Básico / Oficina (CoreAgent · 7 días gratis con \`/auth\`):** Google Drive (\`silvania/\`), Calendar, Sheets (presupuestos/facturas/CRM), Docs, Gmail con tu confirmación, YouTube, OCR/documentos, Web Research y Voz Álvaro/Lucía → ${authUrl ? `[Conectar Google (/auth)](${authUrl})` : "ejecuta `/auth`"} · [Ver/Solicitar Básico](${coreUrl})\n` +
      `• 📲 **Pro Negocio:** Todo lo de Básico/Oficina + **WhatsApp IA QR** (\`/whatsapp\`), **WhatsApp Jefe** en tu móvil (\`/whatsapp jefe\`), **Setter IA** y **Script Web 24/7** (\`/widget\`) → [Ver/Solicitar Pro](${proUrl})\n` +
      `• 🎨 **Premium (+ Marketing Studio HITL):** Todo lo de Pro + creación de contenidos y vídeos con aprobación humana (\`/marketing\`, acceso anticipado guiado) → [Ver/Solicitar Premium](${suiteUrl})\n\n` +
      `💬 _Pregúntame lo que necesites en lenguaje natural, o pulsa \`/\` / \`/plan\` para ver opciones y \`/voz\` para elegir entre Lucía y Álvaro._`;

    if (startUserId) {
      const isNewUser = !dbService.hasLocalHistory(startUserId);
      trackEvent(ANALYTICS_EVENTS.TG_START, "telegram", startUserId, { isNewUser });

      const token = await dbService.getUserToken(startUserId).catch(() => null);
      const isLinked = Boolean(token && token.refresh_token);
      const caps = await resolveUserCapabilities(startUserId);
      syncTelegramCommandMenuForUser(startUserId, caps).catch(() => {});

      if (!isLinked) {
        const kb = new InlineKeyboard();
        let hasKbBtns = false;
        if (authUrl && /^https:\/\//i.test(authUrl)) {
          kb.url("🔐 Conectar Google (/auth · 7 días gratis)", authUrl).row();
          hasKbBtns = true;
        }
        if (/^https:\/\//i.test(baseUrl)) {
          kb
            .url("💼 Plan Básico", coreUrl)
            .url("🚀 Plan Pro (WhatsApp)", proUrl)
            .row()
            .url("🎨 Plan Premium (Marketing)", suiteUrl);
          hasKbBtns = true;
        }
        if (hasKbBtns) welcomeKeyboard = kb;
      }

      if (isLinked) {
        const [{ driveMemoryService }, { agentProfilesService }, { userWorkspaceProfile }] = await Promise.all([
          import("./services/driveMemory.js"),
          import("./services/agentProfiles.js"),
          import("./services/userWorkspaceProfile.js"),
        ]);

        const promptsSync = await driveMemoryService.syncPromptsFromDrive(startUserId, true).catch(() => ({ count: 0, files: [] as string[] }));
        await configManager.loadConfig(startUserId).catch(() => null);
        await bootstrapUserDriveFolders(startUserId, caps).catch(() => {});

        const coreProf = await agentProfilesService.ensureCoreAgentStructure(startUserId, false).catch(() => null);
        const negProf = userWorkspaceProfile.getLocalProfile(startUserId, false);
        const userName = coreProf?.nombre || "";
        const businessName = negProf?.nombreMarca || coreProf?.empresa || "";
        const sectorOrWork = negProf?.sectorActividad || coreProf?.sector || "";
        const knownWho = Boolean(userName || businessName || sectorOrWork);

        if (knownWho) {
          const activeMods = [
            "CoreAgent",
            ...(caps.modules.setter ? ["Setter IA"] : []),
            ...(caps.modules.marketing ? ["Marketing Studio"] : []),
          ].join(" + ");
          const contextParts = [
            businessName ? `proyecto **${businessName}**` : "",
            sectorOrWork ? `sector **${sectorOrWork}**` : "",
          ].filter(Boolean);
          welcomeText =
            `👋 ¡Hola${userName ? `, **${userName}**` : ""}! Soy **Silvania CoreAgent**.\n\n` +
            `🔄 **Configuración y prompts recargados desde Google Drive (\`silvania/\`)**:\n` +
            `• ${contextParts.length > 0 ? `Contexto activo: ${contextParts.join(" · ")}\n• ` : ""}` +
            `Instrucciones en \`silvania/prompts/\`: **${promptsSync.count} archivo(s)** cargados\n` +
            `• Plan activo: **${activeMods}** (${caps.planLabel})\n\n` +
            `¿En qué trabajamos hoy? _(Puedes hablarme natural, mandar nota de voz o pulsar \`/\` para ver todos los comandos.)_`;
        } else {
          welcomeText =
            `👋 ¡Hola! Soy **Silvania CoreAgent**, tu asistente ejecutivo en Telegram (tus carpetas y prompts en Drive están sincronizados).\n\n` +
            `Para poder prestarte un mejor servicio y llenar tus carpetas de configuración inicial en \`silvania/\`, cuéntame de forma natural (por texto o nota de voz):\n` +
            `¿**Con quién tengo el gusto**, **cómo se llama tu negocio**, **a qué se dedica exactamente** y **qué horario o servicios principales manejas**?\n\n` +
            (hasExternalChannelsAccess(caps)
              ? `📲 _También puedes usar \`/whatsapp\` para vincular tu WhatsApp por QR, \`/whatsapp jefe\` para tu móvil personal o \`/widget\` para obtener el script IA para tu web._`
              : `💡 _Tus 7 días de CoreAgent Básico / Oficina están listos. Usa \`/plan\` si quieres ver Pro (WhatsApp QR + Widget) o Premium (Marketing)._`);
        }
      }

      await dbService.addMessage(startUserId, "user", "/start");
      await dbService.addMessage(startUserId, "assistant", welcomeText);
    }

    if (welcomeKeyboard) {
      await ctx.reply(welcomeText.replace(/\*\*/g, ""), {
        reply_markup: welcomeKeyboard,
        link_preview_options: { is_disabled: true },
      });
    } else {
      await safeReply(ctx, welcomeText);
    }
  } catch (err: any) {
    console.error("❌ Error en comando /start:", err.message);
    try {
      await ctx.reply(
        "👋 ¡Hola! Soy Silvania CoreAgent.\n\n¿Con quién tengo el gusto y a qué te dedicas?\nUsa /auth cuando quieras vincular tu Google Drive y /help para ver el menú.",
        { link_preview_options: { is_disabled: true } }
      );
    } catch {}
  }
});

// Comando /help y /ayuda
bot.command(["help", "ayuda"], async (ctx) => {
  await handleHelpCommand(ctx);
});

// Comando /canal para consultar o acceder al canal vitrina
bot.command("canal", async (ctx) => {
  const channelUrl = config.marketing?.telegramChannelUrl?.trim() || "https://t.me/silvania_ai";
  await ctx.reply(
    `📢 **Canal Oficial de Novedades y Demos (Silvania AI):**\n\n` +
    `Sigue el desarrollo en abierto (build-in-public), nuevos casos de uso y demostraciones en vídeo:\n` +
    `👉 ${channelUrl}\n\n` +
    `_Espacio oficial de lectura para estar al día de las últimas mejoras._`,
    { link_preview_options: { is_disabled: false } }
  );
});

// Comando /clear para resetear la memoria
bot.command("clear", async (ctx) => {
  const userId = ctx.from!.id;
  await dbService.clearHistory(userId);
  try {
    const { driveMemoryService } = await import("./services/driveMemory.js");
    await driveMemoryService.clearMemoryOnDrive(userId);
  } catch (err: any) {
    console.error("Error borrando memoria de Drive:", err.message);
  }
  ctx.reply("🧠 Memoria de conversación reseteada.");
});

// Comando /seguridad (solo para administradores)
bot.command("seguridad", async (ctx) => {
  const userId = ctx.from!.id;
  const adminId = config.telegram.allowedUsers[0] || 1572946817;

  if (userId !== adminId) {
    return ctx.reply("❌ No tienes permisos para ejecutar este comando.");
  }

  const arg = ctx.match ? ctx.match.toString().trim().toLowerCase() : "";

  // 1. Exportar en formato CSV
  if (arg === "exportar") {
    try {
      const all = await dbService.getAllIncidentsForExport();
      if (all.length === 0) {
        return ctx.reply("📊 No hay incidentes registrados para exportar.");
      }

      let csvContent = "ID,UserID,Username,Reason,Timestamp\n";
      for (const row of all) {
        const username = row.username || "";
        const reason = row.reason.replace(/"/g, '""');
        csvContent += `${row.id},${row.userId},"${username}","${reason}","${row.timestamp}"\n`;
      }

      const localDataPath = path.join(process.cwd(), "data");
      if (!fs.existsSync(localDataPath)) {
        fs.mkdirSync(localDataPath, { recursive: true });
      }
      const tempPath = path.join(localDataPath, `reporte_seguridad_${Date.now()}.csv`);
      fs.writeFileSync(tempPath, csvContent, "utf8");

      await ctx.replyWithDocument(new InputFile(tempPath), {
        caption: "📊 Reporte completo de incidentes de seguridad en formato CSV."
      });
      fs.unlinkSync(tempPath);
      return;
    } catch (err: any) {
      console.error("Error al exportar incidentes:", err.message);
      return ctx.reply("❌ Ocurrió un error al exportar los datos de seguridad.");
    }
  }

  // 2. Reporte General e Incidentes Filtrados
  try {
    const stats = await dbService.getSecurityStats();

    if (stats.total === 0) {
      return ctx.reply("✅ Todo seguro en las últimas 24 horas. No hay incidentes registrados.");
    }

    // Determinar estado de salud
    let statusEmoji = "🟢";
    let statusText = "Todo seguro";
    if (stats.today > 5) {
      statusEmoji = "🔴";
      statusText = "Bajo ataque activo";
    } else if (stats.today > 0) {
      statusEmoji = "🟡";
      statusText = "Actividad sospechosa bloqueada";
    }

    let filterText = "Últimos 10 incidentes";
    let filterKey: string | undefined = undefined;

    if (arg === "hoy") {
      filterText = "Incidentes de hoy";
      filterKey = "hoy";
    } else if (arg === "semana") {
      filterText = "Incidentes de la semana";
      filterKey = "semana";
    }

    const incidents = await dbService.getRecentIncidents(filterKey, 10);

    let report = `🛡️ **REPORTE DE SEGURIDAD - SILVANIA COREAGENT** 🛡️\n\n`;
    report += `📊 **Resumen General:**\n`;
    report += `• Estado General: ${statusEmoji} **${statusText}**\n`;
    report += `• Total de Incidentes: \`${stats.total}\`\n`;
    report += `• Incidentes Hoy: \`${stats.today}\`\n`;
    report += `• Incidentes esta Semana: \`${stats.week}\`\n\n`;

    report += `📈 **Estadísticas por Tipo:**\n`;
    let hasStats = false;
    for (const [type, count] of Object.entries(stats.byType)) {
      if (count > 0) {
        report += `• ${type}: \`${count}\`\n`;
        hasStats = true;
      }
    }
    if (!hasStats) {
      report += `_No hay datos registrados._\n`;
    }
    report += `\n`;

    report += `🚨 **${filterText.toUpperCase()}:**\n`;
    if (incidents.length === 0) {
      report += `_No se registraron incidentes en este periodo._\n`;
    } else {
      for (const inc of incidents) {
        let type = "Inyección de Comando 💻";
        let action = "Bloqueado y Advertido ⚠️";
        const r = inc.reason;

        if (r.includes("CSP")) {
          type = "CSP Violation 🌐";
          action = "Reportado 📊";
        } else if (r.includes("Rate Limit")) {
          type = "Rate Limit ⏳";
          action = "IP Bloqueada (429) ⛔";
        } else if (r.includes("ejecutable") || r.includes("extensión") || r.includes("Archivo ejecutable")) {
          type = "Archivo Prohibido 📁";
          action = "Bloqueado 🚫";
        }

        const userDisplay = inc.username ? `@${inc.username}` : `ID: ${inc.userId}`;
        const shortDetail = inc.reason.length > 50 ? inc.reason.substring(0, 47) + "..." : inc.reason;
        
        // Escapar caracteres especiales para que no rompa Markdown de Telegram
        const escapedUser = escapeMarkdown(userDisplay);
        const escapedDetail = escapeMarkdown(shortDetail);

        report += `• **#${inc.id}** [${inc.timestamp}]\n`;
        report += `  👤 *Usuario*: ${escapedUser}\n`;
        report += `  🎯 *Tipo*: ${type}\n`;
        report += `  📝 *Detalle*: _${escapedDetail}_\n`;
        report += `  🛡️ *Acción*: ${action}\n`;
        report += `  ───────────────────\n`;
      }
    }

    report += `\n💡 **Acciones Rápidas:**\n`;
    report += `• Ver hoy: \`/seguridad hoy\`\n`;
    report += `• Ver semana: \`/seguridad semana\`\n`;
    report += `• Exportar CSV completo: \`/seguridad exportar\`\n`;

    await ctx.reply(report, { parse_mode: "Markdown" });
  } catch (err: any) {
    console.error("Error en comando /seguridad:", err.message);
    await ctx.reply("❌ Ocurrió un error al obtener la bitácora de seguridad.");
  }
});

// Comando /metricas (solo administradores) — Resumen de crecimiento + CSV
bot.command(["metricas", "metrics", "stats"], async (ctx) => {
  const rawArg = ctx.match ? ctx.match.toString().trim() : "";
  await handleMetricasCommand(ctx, rawArg);
});

// Intercepción explícita de /métricas con tilde para que nunca caiga en el LLM
bot.hears(/^\/m[eé]tricas(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i, async (ctx) => {
  const rawArg = (ctx.match && ctx.match[1]) ? String(ctx.match[1]).trim() : "";
  await handleMetricasCommand(ctx, rawArg);
});

// Comando /auth y /login para generar y entregar el enlace oficial
bot.command(["auth", "login"], async (ctx) => {
  const userId = ctx.from!.id;
  trackEvent(ANALYTICS_EVENTS.TG_AUTH_REQUESTED, "oauth", userId, { source: "command" });
  const authUrl = getAuthUrl(userId);
  if (!authUrl) {
    return ctx.reply("❌ Error: No se encontraron las credenciales de Google del bot en el servidor.");
  }

  await ctx.reply(
    `🔗 **Enlace de Vinculación de Google:**\n\n` +
    `Conecta tu cuenta de Google pulsando en este enlace:\n` +
    `${authUrl}\n\n` +
    `Este enlace te redirigirá a Google para que elijas qué cuenta deseas conectar de forma segura y automática.`,
    { link_preview_options: { is_disabled: true } }
  );
});

bot.command("yt_auth", async (ctx) => {
  const userId = ctx.from!.id;
  const adminIds = config.marketing?.adminIds || [1572946817];
  if (!adminIds.includes(userId)) {
    return ctx.reply("❌ No tienes permisos para reconectar el canal oficial de YouTube.");
  }
  const { sendYouTubeOAuthPrompt } = await import("./services/youtubeAuthPrompt.js");
  await sendYouTubeOAuthPrompt(bot, userId);
});

async function handleTareasCommand(ctx: any, rawArgsInput: string = "") {
  const userId = ctx.from?.id || 0;
  if (!userId) return;
  const arg = String(rawArgsInput || "").trim().toLowerCase();
  if (arg === "limpiar" || arg === "borrar" || arg === "purge") {
    const res = await handleOwnerBackgroundControlMessage(
      { userId, text: "borra mi historial de tareas", channel: "telegram" },
      buildBackgroundTaskDeps()
    );
    await safeReply(ctx, res.replyText || "🧹 Historial limpiado.");
    return;
  }
  const view = formatOwnerTasksSummary(userId);
  await safeSendMessageWithResult(bot, userId, view.text, { inlineKeyboard: view.inlineKeyboard });
}

async function handleTareaCommand(ctx: any, rawArgsInput: string = "") {
  const userId = ctx.from?.id || 0;
  if (!userId) return;
  const trimmed = String(rawArgsInput || "").trim();
  const cmdText = trimmed ? `/tarea ${trimmed}` : "/tarea";
  const res = await handleOwnerBackgroundControlMessage(
    { userId, text: cmdText, channel: "telegram" },
    buildBackgroundTaskDeps()
  );
  if (res.handled && res.replyText) {
    if (res.inlineKeyboard && res.inlineKeyboard.length > 0) {
      await safeSendMessageWithResult(bot, userId, res.replyText, { inlineKeyboard: res.inlineKeyboard });
    } else {
      await safeReply(ctx, res.replyText);
    }
    return;
  }
  await safeReply(
    ctx,
    "Uso: `/tarea <cuándo y qué hacer>`.\nEjemplo: `/tarea en dos minutos envíame una nota de audio con el resumen de hoy`."
  );
}

bot.command("tarea", async (ctx) => {
  await handleTareaCommand(ctx, ctx.match ? ctx.match.toString() : "");
});

bot.command(["tareas", "tasks"], async (ctx) => {
  await handleTareasCommand(ctx, ctx.match ? ctx.match.toString() : "");
});

// Comando /eva con explicación honesta de 0 scopes, privacidad y estado en laboratorio
bot.command("eva", async (ctx) => {
  if (ctx.from?.id) {
    trackEvent(ANALYTICS_EVENTS.MODULE_EVA, "modules", ctx.from.id, { source: "command" });
  }
  await ctx.reply(
    `🗣️ **Eva — Logopedia y Entrenamiento de Voz Infantil y Familiar**\n\n` +
    `Eva es la entrenadora de voz y logopedia interactiva de Silvania, diseñada con estricta privacidad para menores y familias: audio efímero en memoria y **0 scopes de Google** (no accede a correos de Gmail ni archivos de Drive de menores).\n\n` +
    `🧪 **Estado actual:** En pruebas internas de laboratorio (sin apertura general todavía).\n` +
    `🌐 Más información: https://silvania.ai/#eva`,
    { parse_mode: "Markdown" }
  );
});

// Comando /perfil para revisar o configurar progresivamente la identidad y objetivos en silvania/coreagent/
bot.command("perfil", async (ctx) => {
  const userId = ctx.from!.id;
  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  try {
    const { agentProfilesService } = await import("./services/agentProfiles.js");
    if (rawArgs) {
      const qMsg = agentProfilesService.startGuidedOnboarding(userId, "coreagent");
      const stepRes = await agentProfilesService.handleOnboardingStep(userId, rawArgs);
      if (stepRes.handled && stepRes.replyText) {
        const kb = stepRes.confirmButtonPrefix
          ? new InlineKeyboard()
              .text("✅ Confirmar y Guardar", stepRes.confirmButtonPrefix)
              .text("❌ Cancelar", "onb_cancel")
          : undefined;
        return await ctx.reply(stepRes.replyText, { parse_mode: "Markdown", ...(kb ? { reply_markup: kb } : {}) });
      }
      return await ctx.reply(qMsg, { parse_mode: "Markdown" });
    }

    const prof = await agentProfilesService.ensureCoreAgentStructure(userId, true);
    const kb = new InlineKeyboard().text("✨ Configurar / Editar Perfil Guiado", "core_onb_start");
    const statusBody = prof.configured
      ? `• *Nombre:* ${prof.nombre || "-"}\n` +
        `• *Empresa:* ${prof.empresa || "-"}\n` +
        `• *Cargo:* ${prof.cargo || "-"}\n` +
        `• *Objetivos:* ${prof.objetivos || "-"}\n` +
        `• *Tono/Idioma:* ${prof.tono || "-"}\n` +
        `• *Zona horaria:* ${prof.zonaHoraria || "-"}\n` +
        `• *Firma:* ${prof.firma || "-"}`
      : `_Tu plantilla en \`silvania/coreagent/perfil_y_objetivos.md\` está en blanco. Puedes configurarla por pasos o dejar que anote tus preferencias cuando me las cuentes._`;

    return await ctx.reply(
      `👤 *Perfil y Objetivos (CoreAgent)*\n` +
      `───────────────────────────\n\n` +
      `${statusBody}\n\n` +
      `📁 Archivo en Drive: \`silvania/coreagent/perfil_y_objetivos.md\``,
      { parse_mode: "Markdown", reply_markup: kb }
    );
  } catch (err: any) {
    return await ctx.reply(`❌ Error cargando perfil: ${err.message}`);
  }
});

// Comando /negocio para ver perfil unificado en silvania/negocio/ o cambiar rol activo (/negocio rol marketing)
bot.command("negocio", async (ctx) => {
  const userId = ctx.from!.id;
  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  try {
    const { userWorkspaceProfile } = await import("./services/userWorkspaceProfile.js");
    await userWorkspaceProfile.bootstrapUserWorkspace(userId).catch(() => {});

    const rolMatch = rawArgs.match(/^(?:rol|role|modo)\s+(.+)$/i);
    if (rolMatch) {
      const requestedRole = rolMatch[1].trim();
      const updated = await userWorkspaceProfile.updateProfile(userId, { role: requestedRole });
      const activeLabel =
        updated.profile.role === "custom" && updated.profile.customRoleLabel
          ? `custom (${updated.profile.customRoleLabel})`
          : updated.profile.role;
      return await safeReply(
        ctx,
        `✅ **Rol actualizado a \`${activeLabel}\`** en \`silvania/negocio/roles.md\` y \`config.json\`.\n${userWorkspaceProfile.getRoleDescription(updated.profile.role, updated.profile.customRoleLabel)}`
      );
    }

    const summary = userWorkspaceProfile.formatTelegramSummary(userId);
    return await safeReply(ctx, summary);
  } catch (err: any) {
    return await ctx.reply(`❌ Error consultando perfil de negocio: ${err.message}`);
  }
});

// --- SILVANIA MARKETING STUDIO & LEADSETTER (HUMAN-IN-THE-LOOP) ---
bot.on("callback_query:data", async (ctx, next) => {
  const data = ctx.callbackQuery?.data || "";
  if (data.startsWith("onb_confirm_") || data === "onb_cancel" || data === "core_onb_start" || data === "mkt_onb_start" || data === "mkt_onb_preset_silvania") {
    await ctx.answerCallbackQuery().catch(() => {});
    const userId = ctx.from!.id;
    const { agentProfilesService } = await import("./services/agentProfiles.js");

    if (data === "onb_cancel") {
      agentProfilesService.cancelOnboarding(userId);
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      await ctx.reply("👌 Configuración cancelada. Puedes retomarla cuando la necesites.");
      return;
    }

    if (data.startsWith("onb_confirm_")) {
      const activeSession = agentProfilesService.getActiveOnboarding(userId);
      if (activeSession?.agent === "setter" && !isMetricsAdminUser(userId)) {
        const caps = await resolveUserCapabilities(userId);
        if (!caps.modules.setter && !hasExternalChannelsAccess(caps)) {
          agentProfilesService.cancelOnboarding(userId);
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
          return await replyChannelPaywall(ctx, userId, "Silvania Setter IA (/setter)");
        }
      }
      const res = await agentProfilesService.confirmOnboardingAndSave(userId);
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      if (res.saved) {
        const folderNote =
          res.agent === "setter"
            ? "`silvania/setter/` (empresa, ICP y objeciones)"
            : res.agent === "marketing"
            ? "`silvania/marketing/marca_y_reglas.md`"
            : "`silvania/coreagent/perfil_y_objetivos.md`";
        await ctx.reply(
          `✅ *Configuración guardada en Google Drive* (${folderNote}).\n\n` +
          (res.agent === "setter"
            ? `Tu Setter IA ya adapta su tono, notas de invitación y respuestas a tu negocio.\nPrueba: \`/setter buscar [sector ciudad]\` o \`/setter\`.`
            : res.agent === "marketing"
            ? `Marketing Studio ya aplicará la identidad de tu marca.\nPrueba: \`/marketing video [tema]\` o \`/marketing post linkedin [tema]\`.`
            : `CoreAgent ya conoce tu perfil y objetivos para personalizar cada tarea.`),
          { parse_mode: "Markdown" }
        );
      } else {
        await ctx.reply("⚠️ No hay una configuración pendiente por confirmar.");
      }
      return;
    }

    if (data === "core_onb_start") {
      await ctx.reply(agentProfilesService.startGuidedOnboarding(userId, "coreagent"), { parse_mode: "Markdown" });
      return;
    }

    if (data === "mkt_onb_start") {
      await ctx.reply(agentProfilesService.startGuidedOnboarding(userId, "marketing"), { parse_mode: "Markdown" });
      return;
    }

    if (data === "mkt_onb_preset_silvania") {
      if (!agentProfilesService.isAdminUser(userId)) {
        await ctx.reply("⛔ Preset reservado para administradores de Silvania.");
        return;
      }
      const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
      const { driveMemoryService } = await import("./services/driveMemory.js");
      const folders = await brandDriveAssets.ensureBrandDriveStructure(userId);
      const fsMod = await import("fs");
      const pathMod = await import("path");
      const presetMd =
        `# Marca y Reglas de Marketing\n\n` +
        `- Nombre de marca / negocio: Silvania AI\n` +
        `- Sector y propuesta de valor: Ecosistema de agentes IA ejecutivos en Telegram sobre Google Workspace (CoreAgent, Marketing Studio y Eva)\n` +
        `- Slogan o lema principal: Tu oficina ejecutiva inteligente en Telegram\n` +
        `- Tono de comunicación (ej: ejecutivo, cercano, inspirador): Ejecutivo, sobrio, directo y humano\n` +
        `- Web oficial / enlace principal: https://silvania.ai\n` +
        `- Bot o WhatsApp de contacto: https://t.me/Silvania_Core_Agent_Bot\n` +
        `- Redes sociales: @silvania_ai en Telegram/YouTube/Instagram/X\n` +
        `- Reglas explícitas de vídeo e imágenes: Usar 01_inicio y 03_cierre cuando aplique\n`;
      const localPath = pathMod.default.join(process.cwd(), "data", `user_${userId}`, "agents", "marketing", "marca_y_reglas.md");
      fsMod.default.mkdirSync(pathMod.default.dirname(localPath), { recursive: true });
      fsMod.default.writeFileSync(localPath, presetMd, "utf8");
      if (folders) {
        await driveMemoryService.uploadOrReplace(userId, localPath, "marca_y_reglas.md", folders.rootFolderId);
      }
      await ctx.reply("✅ *Preset Silvania AI cargado en `silvania/marketing/marca_y_reglas.md`.*", { parse_mode: "Markdown" });
      return;
    }
  }

  if (data === "bg_pause" || data === "bg_resume" || data.startsWith("bg_app_") || data.startsWith("bg_cancel_") || data.startsWith("bg_reject_")) {
    const cbUserId = ctx.from?.id || 0;
    await ctx.answerCallbackQuery().catch(() => {});
    if (!cbUserId) return;

    if (data === "bg_pause") {
      const r = await handleOwnerBackgroundControlMessage(
        { userId: cbUserId, text: "pausa avisos", channel: "telegram" },
        buildBackgroundTaskDeps()
      );
      await ctx.reply(r.replyText || "⏸️ Avisos pausados.").catch(() => {});
      return;
    }
    if (data === "bg_resume") {
      const r = await handleOwnerBackgroundControlMessage(
        { userId: cbUserId, text: "reanuda avisos", channel: "telegram" },
        buildBackgroundTaskDeps()
      );
      await ctx.reply(r.replyText || "▶️ Avisos reanudados.").catch(() => {});
      return;
    }

    const actionMatch = data.match(/^bg_(app|cancel|reject)_(tsk_[a-z0-9_]+)$/i);
    if (actionMatch) {
      const op = actionMatch[1].toLowerCase();
      const tId = actionMatch[2];
      const existing = dbService.getBackgroundTaskById(tId, cbUserId);
      if (!existing || existing.userId !== cbUserId) {
        await ctx.reply("⛔ Tarea no encontrada para tu cuenta.").catch(() => {});
        return;
      }
      const cmdText = op === "app" ? `aprueba ${tId}` : op === "reject" ? `rechaza ${tId}` : `cancela ${tId}`;
      const r = await handleOwnerBackgroundControlMessage(
        { userId: cbUserId, text: cmdText, channel: "telegram" },
        buildBackgroundTaskDeps()
      );
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      if (r.replyText) {
        await safeReply(ctx, r.replyText);
      }
    }
    return;
  }

  if (data.startsWith("mkt_")) {
    try {
      const { telegramReview } = await import("./marketing/telegramReview.js");
      const handled = await telegramReview.handleCallback(bot, ctx);
      if (handled) return;
    } catch (err: any) {
      console.error("❌ Error manejando callback de marketing:", err);
    }
  } else if (data.startsWith("waout_")) {
    try {
      const { whatsappOutreachService } = await import("./services/whatsappOutreach.js");
      const handled = await whatsappOutreachService.handleCallback(ctx);
      if (handled) return;
    } catch (err: any) {
      console.error("❌ Error manejando callback de prospección WhatsApp:", err);
    }
  } else if (data.startsWith("setter_")) {
    try {
      const { leadSetter } = await import("./services/leadSetter.js");
      const handled = await leadSetter.handleCallback(bot, ctx);
      if (handled) return;
    } catch (err: any) {
      console.error("❌ Error manejando callback de setter:", err);
    }
  } else if (data === "set_voice_alvaro" || data === "set_voice_lucia") {
    const userId = ctx.from!.id;
    const isAlvaro = data === "set_voice_alvaro";
    const voiceChoice = isAlvaro ? "Alvaro" : "Lucia";
    await dbService.setUserVoice(userId, voiceChoice);

    const keyboard = new InlineKeyboard()
      .text(isAlvaro ? "👨 Álvaro (Activo ✅)" : "👨 Álvaro (Masculino)", "set_voice_alvaro")
      .text(isAlvaro ? "👩 Lucía (Femenino)" : "👩 Lucía (Activa ✅)", "set_voice_lucia");

    const ack = isAlvaro 
      ? "✅ Has seleccionado la voz de *Álvaro (Masculina Neural)*. A partir de ahora te responderé con esta voz."
      : "✅ Has seleccionado la voz de *Lucía (Femenina Neural)*. A partir de ahora te responderé con esta voz.";

    try {
      await ctx.editMessageText(
        `🎙️ *Selector de Voz de Silvania CoreAgent*\n` +
        `───────────────────────────\n\n` +
        ack,
        { parse_mode: "Markdown", reply_markup: keyboard }
      );
    } catch {}

    try {
      const sampleText = isAlvaro 
        ? "¡Hola! Soy Álvaro, tu asistente ejecutivo en Silvania CoreAgent. ¿En qué te ayudo hoy?"
        : "¡Hola! Soy Lucía, tu asistente ejecutiva en Silvania CoreAgent. ¿En qué te ayudo hoy?";
      const audioPaths = await voiceService.textToSpeech(sampleText, userId, voiceChoice);
      if (audioPaths && audioPaths[0]) {
        await ctx.replyWithVoice(new InputFile(audioPaths[0]));
      }
    } catch (e: any) {
      console.warn("⚠️ No se pudo enviar nota de muestra de voz:", e.message);
    }
    return;
  }

  if (data === "quick_connect_whatsapp") {
    await ctx.answerCallbackQuery({ text: "Abriendo enlace QR de WhatsApp..." }).catch(() => {});
    await handleWhatsAppCommand(ctx, "");
    return;
  }

  if (data === "quick_get_widget") {
    await ctx.answerCallbackQuery({ text: "Generando tu script web..." }).catch(() => {});
    await handleWidgetCommand(ctx);
    return;
  }

  const adminOnMatch = data.match(/^admin_plan_on_(\d+)_(coreagent|pro_setter|suite)$/);
  if (adminOnMatch) {
    if (!isMetricsAdminUser(ctx.from?.id || 0)) {
      await ctx.answerCallbackQuery({ text: "⛔ Solo administradores", show_alert: true }).catch(() => {});
      return;
    }
    const targetUserId = parseInt(adminOnMatch[1], 10);
    const targetPlan = adminOnMatch[2] as PaidPlanKey;
    await adminSetUserSubscriptionPlan(targetUserId, "activate", targetPlan, true);
    const tier = SILVANIA_PLAN_TIERS[targetPlan];
    await ctx.answerCallbackQuery({ text: `✅ ${tier.shortLabel} activado` }).catch(() => {});
    await ctx.editMessageText(
      `✅ Activado manualmente: usuario ${targetUserId} → ${tier.shortLabel}\nPuedes desconectarlo cuando quieras con /plan desconectar ${targetUserId}.`
    ).catch(() => {});
    return;
  }

  const adminOffMatch = data.match(/^admin_plan_off_(\d+)$/);
  if (adminOffMatch) {
    if (!isMetricsAdminUser(ctx.from?.id || 0)) {
      await ctx.answerCallbackQuery({ text: "⛔ Solo administradores", show_alert: true }).catch(() => {});
      return;
    }
    const targetUserId = parseInt(adminOffMatch[1], 10);
    await adminSetUserSubscriptionPlan(targetUserId, "deactivate", "coreagent", true);
    await ctx.answerCallbackQuery({ text: "⛔ Usuario desconectado" }).catch(() => {});
    await ctx.editMessageText(`⛔ Usuario ${targetUserId} desconectado/pausado manualmente.`).catch(() => {});
    return;
  }

  if (data.startsWith("wa_promote_")) {
    const callerId = ctx.from?.id || 0;
    const isAdmin = isMetricsAdminUser(callerId);
    if (!isAdmin) {
      const caps = await resolveUserCapabilities(callerId).catch(() => null);
      if (!caps || !hasExternalChannelsAccess(caps)) {
        await ctx
          .answerCallbackQuery({
            text: `🔒 WhatsApp Jefe requiere ${getPlanTierDisplayLabel("pro_setter")}`,
            show_alert: true,
          })
          .catch(() => {});
        await replyChannelPaywall(ctx, callerId, "WhatsApp Jefe (CoreAgent en WhatsApp)").catch(() => {});
        return;
      }
    }
    const targetChatId = data.replace("wa_promote_", "").trim();
    if (!targetChatId) {
      await ctx.answerCallbackQuery({ text: "Chat inválido" }).catch(() => {});
      return;
    }
    const recentMap: Map<
      number,
      Array<{ chatId: string; senderName: string; senderProviderId?: string; at: number }>
    > = ((globalThis as any).__silvaniaRecentWaChats ||= new Map());
    const matchedRecent = (recentMap.get(callerId) || []).find((r) => r.chatId === targetChatId);
    dbService.addWhatsAppOwnerIdentifier(
      callerId,
      targetChatId,
      matchedRecent ? `Dueño (${matchedRecent.senderName})` : "Chat WhatsApp Dueño"
    );
    if (matchedRecent?.senderProviderId) {
      dbService.addWhatsAppOwnerIdentifier(callerId, matchedRecent.senderProviderId, `LID (${matchedRecent.senderName})`);
    }
    await ctx.answerCallbackQuery({ text: "⚡ CoreAgent activado en ese chat" }).catch(() => {});
    await ctx.reply(
      `👑 **Modo CoreAgent Ejecutivo activado** para el chat WhatsApp \`${targetChatId}\`.\n\n` +
        `A partir de tu siguiente mensaje desde ese chat podrás ejecutar herramientas reales de Workspace (\`gmail_send\`, Calendar, Drive, Sheets, OCR, Web Research).\n` +
        `_(Para revocarlo cuando quieras: \`/whatsapp quitarjefe ${targetChatId}\`.)_`,
      { parse_mode: "Markdown" }
    ).catch(() => {});
    return;
  }

  await next();
});

// Comando /voz o /voice (Selector de Voz Álvaro / Lucía)
bot.command(["voz", "voice"], async (ctx) => {
  const userId = ctx.from!.id;
  const currentVoice = await dbService.getUserVoice(userId);
  const isLucia = currentVoice.toLowerCase().includes("lucia") || currentVoice.toLowerCase().includes("elvira");

  const keyboard = new InlineKeyboard()
    .text(isLucia ? "👨 Álvaro (Masculino)" : "👨 Álvaro (Activo ✅)", "set_voice_alvaro")
    .text(isLucia ? "👩 Lucía (Activa ✅)" : "👩 Lucía (Femenino)", "set_voice_lucia");

  await ctx.reply(
    `🎙️ *Selector de Voz de Silvania CoreAgent*\n` +
    `───────────────────────────\n\n` +
    `Voz actual: *${isLucia ? "👩 Lucía (Femenina Neural)" : "👨 Álvaro (Masculina Neural)"}*\n\n` +
    `Toca abajo para elegir la voz que prefieras para tus notas de voz y vídeos:`,
    { parse_mode: "Markdown", reply_markup: keyboard }
  );
});

// Comando /campaña (Campaña Omnicanal Multired)
// Nota: Telegram Bot API no reconoce 'ñ' en bot_command, por eso usamos bot.hears antes de message:text.
bot.hears(/^\/(?:campa[ñn]a|campaign)(?:@\w+)?(?:\s+([\s\S]+))?$/i, async (ctx) => {
  const userId = ctx.from!.id;
  const adminIds = config.marketing?.adminIds || [1572946817];

  if (!adminIds.includes(userId)) {
    return ctx.reply("❌ No tienes permisos para acceder a Silvania Marketing Studio.");
  }

  const topic = (ctx.match && ctx.match[1] ? ctx.match[1] : "").trim();
  if (topic && /^(?:publica|publicar|difunde|envia|enviar)\b.*\b(?:short|v[ií]deo|anterior|borrador|redes)\b/i.test(topic)) {
    const guardMsg = await buildMarketingPublishGuardMessage(userId);
    await safeSendMessage(bot, userId, guardMsg);
    return;
  }
  if (!topic) {
    return ctx.reply(
      "🚀 *Campaña Omnicanal de Silvania*\n\n" +
      "Genera a partir de una sola idea todo el ecosistema coordinado de contenidos:\n" +
      "• 🎬 *YouTube Largo (16:9)*: Vídeo extendido (admite hasta 30 escenas y duración > 2-3 min)\n" +
      "• 📱 *TikTok / Shorts (9:16)*: Vídeo vertical condensado (3-4 microescenas clave, ~40s)\n" +
      "• 💼 *LinkedIn*: Copy profesional con storytelling y aprendizajes de negocio\n" +
      "• 𝕏 *X / Twitter*: Gancho viral sintético (< 280 caracteres)\n" +
      "• ✈️ *Telegram*: Digest con viñetas para lectura en móvil en el canal\n\n" +
      "_Uso:_ `/campaña [tu idea o tema]`\n" +
      "_Ejemplo:_ `/campaña Historia de David y Goliat 30 escenas` o `/campaña Productividad ejecutiva con Google Calendar`",
      { parse_mode: "Markdown" }
    );
  }

  try {
    const { marketingManager } = await import("./marketing/manager.js");
    await marketingManager.createCampaignPack(topic, userId, bot);
  } catch (err: any) {
    console.error("❌ Error en Campaña Omnicanal:", err);
    await ctx.reply(`❌ Error generando la campaña omnicanal: ${err.message}`);
  }
});

// Comando /whatsapp y /conectar_whatsapp: enlace QR Hosted Auth (multi-cliente) + gestión de cupo de 10 cuentas Unipile
async function handleWhatsAppCommand(ctx: any, rawArgsInput: string = "") {
  const userId = ctx.from?.id || 0;
  const isAdmin = isMetricsAdminUser(userId);
  const rawArgs = String(rawArgsInput || "").trim();
  const parts = rawArgs ? rawArgs.split(/\s+/) : [];
  const sub = (parts[0] || "").toLowerCase();
  const maxSlots = Math.max(1, parseInt(process.env.UNIPILE_MAX_ACCOUNTS || "10", 10) || 10);

  const { unipileService } = await import("./services/unipileService.js");

  // 1. Listar cuentas vinculadas y estado del cupo (admins ven todas; clientes solo sus propias cuentas)
  if (sub === "listar" || sub === "list" || sub === "estado" || sub === "status" || sub === "canales") {
    const accounts = isAdmin ? dbService.getAllUnipileAccounts() : dbService.getUserUnipileAccounts(userId);
    const activeTotal = dbService.countActiveUnipileAccounts();
    let msg = `📱 **Canales Unipile Conectados** (${isAdmin ? `Cupo global: ${activeTotal}/${maxSlots}` : "Tus canales"})\n\n`;
    if (accounts.length === 0) {
      msg += `_Aún no hay cuentas registradas en la base de datos local._\n`;
    } else {
      for (const acc of accounts) {
        msg += `• **${acc.provider}** · ID \`${acc.accountId}\` · Usuario TG: \`${acc.userId}\` (${acc.status})\n`;
      }
    }
    const caps = isAdmin ? null : await resolveUserCapabilities(userId).catch(() => null);
    if (isAdmin || (caps && hasExternalChannelsAccess(caps))) {
      msg +=
        `\n👑 **WhatsApp Jefe (CoreAgent desde tu móvil personal):**\n` +
        `• \`/whatsapp jefe ultimo\` — Autorizar tu último chat entrante\n` +
        `• \`/whatsapp jefe [teléfono|chatId]\` — Autorizar tu número personal (ej: 34600111222)\n` +
        `• \`/whatsapp jefes\` — Ver autorizados y chats recientes con botón 1-clic\n` +
        `• \`/whatsapp quitarjefe [id]\` — Revocar acceso ejecutivo de ese chat`;
    }
    if (isAdmin) {
      msg += `\n\n🛠️ **Comandos Admin:**\n` +
        `• \`/whatsapp nuevo\` — Forzar QR nuevo (sin reconectar ID antiguo)\n` +
        `• \`/whatsapp sync\` — Sincronizar cuentas reales y limpiar fantasma locales\n` +
        `• \`/whatsapp webhook\` / \`/whatsapp webhook registrar\` — Ver o activar webhooks en Unipile\n` +
        `• \`/whatsapp vincular [accountId] [userId] [WHATSAPP|LINKEDIN]\` — Asignar manualmente\n` +
        `• \`/whatsapp desvincular [accountId]\` — Liberar plaza en Unipile y BD\n` +
        `• \`/whatsapp linkedin\` — Generar enlace Hosted Auth para tu LinkedIn`;
    }
    return await safeReply(ctx, msg);
  }

  // 1A. Autorizar / listar / revocar números o chatId de dueño para CoreAgent por WhatsApp (Admins y Pro/Suite)
  if (["jefe", "owner", "adminchat", "jefes", "owners", "quitarjefe", "revocarjefe"].includes(sub)) {
    if (!isAdmin) {
      const caps = await resolveUserCapabilities(userId);
      if (!hasExternalChannelsAccess(caps)) {
        return await replyChannelPaywall(ctx, userId, "WhatsApp Jefe (CoreAgent desde WhatsApp)");
      }
    }
    const recentMap: Map<
      number,
      Array<{ chatId: string; senderName: string; senderProviderId?: string; at: number }>
    > = ((globalThis as any).__silvaniaRecentWaChats ||= new Map());
    const recentList = recentMap.get(userId) || [];

    if (sub === "jefes" || sub === "owners") {
      const saved = dbService.listWhatsAppOwnerIdentifiers(userId);
      const envList = isAdmin ? String(process.env.WHATSAPP_OWNER_PHONES || "").trim() : "";
      const lines = saved.map((s) => `• \`${s.identifier}\`${s.label ? ` (${s.label})` : ""}`);
      if (envList) lines.push(`• Env \`WHATSAPP_OWNER_PHONES\`: \`${envList}\``);

      const kb = new InlineKeyboard();
      let hasButtons = false;
      const recentLines: string[] = [];
      for (const r of recentList.slice(0, 5)) {
        const already = dbService.isAuthorizedWhatsAppOwner(userId, r.chatId, r.senderProviderId, [], {
          includeEnvPhones: isAdmin,
        });
        recentLines.push(`• *${r.senderName}* · chat \`${r.chatId}\` ${already ? "✅ CoreAgent activo" : "(Setter)"}`);
        if (!already) {
          kb.text(`⚡ Activar CoreAgent: ${r.senderName.slice(0, 18)}`, `wa_promote_${r.chatId}`).row();
          hasButtons = true;
        }
      }

      const body =
        `👑 **Números / Chats autorizados para CoreAgent por WhatsApp**\n\n` +
        (lines.length > 0 ? lines.join("\n") : "_Aún no hay ninguno autorizado._") +
        (recentLines.length > 0 ? `\n\n📩 **Chats recientes en WhatsApp:**\n${recentLines.join("\n")}` : "") +
        `\n\n👉 Comandos: \`/whatsapp jefe ultimo\` · \`/whatsapp jefe [teléfono o chatId]\` · \`/whatsapp quitarjefe [id]\``;

      if (hasButtons) {
        return await ctx.reply(body.replace(/[*_`]/g, ""), { reply_markup: kb, link_preview_options: { is_disabled: true } });
      }
      return await safeReply(ctx, body);
    }
    if (sub === "quitarjefe" || sub === "revocarjefe") {
      const target = parts.slice(1).join("").trim();
      if (!target) return await safeReply(ctx, "Uso: `/whatsapp quitarjefe [teléfono o chatId]`");
      const ok = dbService.removeWhatsAppOwnerIdentifier(userId, target);
      return await safeReply(ctx, ok ? `🧹 Eliminado de dueños WhatsApp: \`${target}\`` : `ℹ️ No estaba registrado \`${target}\`.`);
    }
    const rawTarget = parts.slice(1).join(" ").trim();
    if (!rawTarget) {
      return await safeReply(
        ctx,
        "Uso:\n• `/whatsapp jefe ultimo` — Autorizar el último chat que te escribió por WhatsApp\n• `/whatsapp jefe 34600111222` (o el `chatId` de WhatsApp)\n• `/whatsapp jefes` — Ver autorizados y activar chats recientes con botón"
      );
    }

    if (["ultimo", "último", "last", "reciente"].includes(rawTarget.toLowerCase())) {
      const latest = recentList[0];
      if (!latest) {
        return await safeReply(
          ctx,
          "⚠️ Aún no tengo registrado ningún chat entrante reciente en memoria (tras reiniciar).\nEnvía primero un WhatsApp de prueba a Silvania y luego ejecuta `/whatsapp jefe ultimo` o `/whatsapp jefes`."
        );
      }
      dbService.addWhatsAppOwnerIdentifier(userId, latest.chatId, `Dueño (${latest.senderName})`);
      if (latest.senderProviderId) {
        dbService.addWhatsAppOwnerIdentifier(userId, latest.senderProviderId, `LID (${latest.senderName})`);
      }
      return await safeReply(
        ctx,
        `👑 **CoreAgent activado para último chat WhatsApp:** *${latest.senderName}* (\`${latest.chatId}\`).\n\nYa puedes pedir correos reales, Calendar, Drive y Sheets desde ese chat.`
      );
    }

    const savedId = dbService.addWhatsAppOwnerIdentifier(userId, rawTarget, "Móvil/Chat Dueño");
    let resolvedChatNote = "";
    for (const r of recentList) {
      const phones = await unipileService.resolveWhatsAppChatPhones(r.chatId).catch(() => [] as string[]);
      if (phones.length > 0 && dbService.isAuthorizedWhatsAppOwner(userId, r.chatId, r.senderProviderId, phones, { includeEnvPhones: isAdmin })) {
        dbService.addWhatsAppOwnerIdentifier(userId, r.chatId, `Auto (${r.senderName})`);
        resolvedChatNote = `\n🔗 Además quedó vinculado automáticamente tu chat reciente **${r.senderName}** (\`${r.chatId}\`).`;
        break;
      }
    }
    return await safeReply(
      ctx,
      `👑 **WhatsApp Dueño autorizado:** \`${savedId}\`${resolvedChatNote}\n\n` +
        `Desde ahora, cuando escribas a tu WhatsApp de Silvania desde ese número/chat, se ejecutará **CoreAgent completo** (envío real de emails con confirmación, Drive, Calendar, Sheets) — y solo responderá con audio completo si envías nota de voz.`
    );
  }

  // 1B. Comprobar / registrar webhooks de mensajería y estado en Unipile [solo admin]
  if (sub === "webhook" || sub === "webhooks") {
    if (!isAdmin) return await ctx.reply("Comando solo para administradores.");
    const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
    const targetUrl = `${baseUrl}/api/unipile/webhook`;
    const action = (parts[1] || "").toLowerCase();

    if (["registrar", "activar", "fix", "crear", "sync"].includes(action)) {
      const reg = await unipileService.ensureWebhookRegistered(targetUrl);
      if (!reg.ok) {
        const { formatUnipileLinkErrorForUser } = await import("./services/unipileService.js");
        return await safeReply(ctx, formatUnipileLinkErrorForUser(reg, "WEBHOOKS", unipileService.getDsnUrl()));
      }
      return await safeReply(
        ctx,
        `🔔 **Webhooks Unipile configurados**\n` +
          `• URL destino: \`${targetUrl}\`\n` +
          `• Creados ahora: ${reg.created.length > 0 ? reg.created.join(", ") : "ninguno"}\n` +
          `• Actualizados con seguridad: ${reg.updated.length > 0 ? reg.updated.join(", ") : "ninguno"}\n` +
          `• Ya al día: ${reg.alreadyPresent.length > 0 ? reg.alreadyPresent.join(", ") : "ninguno"}\n` +
          `• Cabecera \`Unipile-Auth\`: ${reg.hasAuthHeaders ? "✅ activa" : "⚠️ no configurada (define UNIPILE_WEBHOOK_SECRET)"}`
      );
    }

    const whRes = await unipileService.listWebhooks();
    if (!whRes.ok) {
      const { formatUnipileLinkErrorForUser } = await import("./services/unipileService.js");
      return await safeReply(ctx, formatUnipileLinkErrorForUser(whRes, "WEBHOOKS", unipileService.getDsnUrl()));
    }
    const listLines = whRes.webhooks.length > 0
      ? whRes.webhooks.map((w) => `• \`${w.source}\` → ${w.request_url} (${w.hasUnipileAuthHeader ? "🔐 Unipile-Auth" : "⚠️ sin cabecera secreta"})`).join("\n")
      : "_No hay webhooks registrados aún en este DSN de Unipile._";
    return await safeReply(
      ctx,
      `🔔 **Webhooks activos en Unipile (${whRes.webhooks.length})**\n\n${listLines}\n\n` +
        `🎯 URL esperada por Silvania: \`${targetUrl}\`\n` +
        `👉 Si falta alguno o cambió tu URL, ejecuta \`/whatsapp webhook registrar\`.`
    );
  }

  // 2. Sincronizar / inspeccionar cuentas reales en Unipile y depurar cuentas locales inexistentes [solo admin]
  if (sub === "sync" || sub === "remoto" || sub === "limpiar") {
    if (!isAdmin) return await ctx.reply("Comando solo para administradores.");
    const remote = await unipileService.listRemoteAccounts();
    if (!remote.ok) {
      const { formatUnipileLinkErrorForUser } = await import("./services/unipileService.js");
      return await safeReply(ctx, formatUnipileLinkErrorForUser(remote, "WHATSAPP", unipileService.getDsnUrl()));
    }
    const remoteIds = new Set(remote.accounts.map((r) => r.id));
    let prunedCount = 0;
    for (const localAcc of dbService.getAllUnipileAccounts()) {
      if (!remoteIds.has(localAcc.accountId)) {
        if (dbService.unlinkUnipileAccount(localAcc.accountId)) {
          prunedCount++;
        }
      }
    }
    if (remote.accounts.length === 0) {
      return await safeReply(
        ctx,
        `📭 No hay cuentas conectadas en tu panel de Unipile.${prunedCount > 0 ? `\n🧹 Registros fantasma/test eliminados de BD local: **${prunedCount}**.` : ""}\n👉 Ejecuta \`/whatsapp\` para generar tu QR.`
      );
    }
    const envAccId = (process.env.UNIPILE_ACCOUNT_ID || "").trim();
    let out = `🌐 **Cuentas reales detectadas en Unipile (${remote.accounts.length}/${maxSlots}):**\n` +
      (prunedCount > 0 ? `🧹 _Registros locales obsoletos/test limpiados: ${prunedCount}_\n\n` : `\n`);
    for (const r of remote.accounts) {
      const owner = dbService.getUserIdByUnipileAccount(r.id);
      if (!owner) {
        const verified = unipileService.parseHostedAuthCallback({ account_id: r.id, name: r.name, status: "CREATION_SUCCESS", type: r.type });
        if (verified) {
          dbService.upsertUnipileAccount(r.id, verified.userId, r.type, r.name || null, r.status === "CREDENTIALS" ? "disconnected" : "active");
        } else if (envAccId && r.id === envAccId) {
          dbService.upsertUnipileAccount(r.id, userId, r.type, r.name || `${r.type} Fundador`, r.status === "CREDENTIALS" ? "disconnected" : "active");
        }
      }
      const mappedNow = dbService.getUserIdByUnipileAccount(r.id);
      const stTag = r.status ? ` [${r.status}]` : "";
      out += `• **${r.type}**${stTag} · ID \`${r.id}\` · Nombre: _${r.name || "-"}_ → ${mappedNow ? `TG \`${mappedNow}\`` : `⚠️ Sin asignar (\`/whatsapp vincular ${r.id} ${userId} ${r.type}\`)`}\n`;
    }
    return await safeReply(ctx, out);
  }

  // 3. Asignar manualmente un accountId de Unipile a un cliente [solo admin]
  if (sub === "vincular" || sub === "asignar" || sub === "bind") {
    if (!isAdmin) return await ctx.reply("Comando solo para administradores.");
    const accId = (parts[1] || "").trim();
    const targetTg = Number(parts[2] || userId);
    const prov = String(parts[3] || "WHATSAPP").toUpperCase();
    if (!accId || isNaN(targetTg) || targetTg <= 0) {
      return await safeReply(ctx, "Uso: `/whatsapp vincular [accountId] [telegramUserId] [WHATSAPP|LINKEDIN]`");
    }
    dbService.upsertUnipileAccount(accId, targetTg, prov, `${prov} (${targetTg})`, "active");
    trackEvent(ANALYTICS_EVENTS.UNIPILE_ACCOUNT_LINKED, "modules", targetTg, { provider: prov, accountId: accId, manual: true });
    return await safeReply(ctx, `✅ Cuenta \`${accId}\` (${prov}) asignada al usuario de Telegram \`${targetTg}\`.`);
  }

  // 4. Desvincular y liberar plaza facturable en Unipile
  if (sub === "desvincular" || sub === "unlink" || sub === "borrar") {
    const accId = (parts[1] || "").trim();
    if (!accId) {
      return await safeReply(ctx, "Uso: `/whatsapp desvincular [accountId]`");
    }
    const owner = dbService.getUserIdByUnipileAccount(accId);
    if (!isAdmin && owner !== userId) {
      return await ctx.reply("⛔ No tienes permiso para desvincular esa cuenta.");
    }
    const delRemote = await unipileService.deleteRemoteAccount(accId);
    const removedLocal = dbService.unlinkUnipileAccount(accId, isAdmin ? undefined : userId);
    trackEvent(ANALYTICS_EVENTS.UNIPILE_ACCOUNT_UNLINKED, "modules", owner || userId, { accountId: accId });
    return await safeReply(
      ctx,
      `🧹 **Desvinculación completada** (\`${accId}\`)\n• BD local: ${removedLocal ? "Eliminada" : "No estaba"}\n• Unipile remoto: ${delRemote.ok ? "Slot liberado" : `Aviso (${delRemote.error})`}`
    );
  }

  // 5. Enlace QR / Hosted Auth para conectar WhatsApp (o LinkedIn para admin)
  const provider = (sub === "linkedin" && isAdmin) ? "LINKEDIN" : "WHATSAPP";
  const forceNewSession = ["nuevo", "nueva", "new", "fresh", "reset"].includes(sub);
  if (!isAdmin) {
    const caps = await resolveUserCapabilities(userId);
    if (!hasExternalChannelsAccess(caps)) {
      return await replyChannelPaywall(ctx, userId, "la conexión de WhatsApp por código QR");
    }
  }

  if (!unipileService.isConfigured()) {
    return await safeReply(
      ctx,
      `⚠️ Unipile aún no tiene configuradas \`UNIPILE_DSN\` y \`UNIPILE_API_KEY\` en Railway.\n` +
      `En cuanto añadas ambas variables, este comando generará el enlace QR seguro para conectar tu ${provider}.`
    );
  }

  const remoteCheck = await unipileService.listRemoteAccounts();
  if (!remoteCheck.ok) {
    const { formatUnipileLinkErrorForUser } = await import("./services/unipileService.js");
    return await safeReply(ctx, formatUnipileLinkErrorForUser(remoteCheck, provider, unipileService.getDsnUrl()));
  }

  const remoteIds = new Set(remoteCheck.accounts.map((r) => r.id));
  for (const localAcc of dbService.getUserUnipileAccounts(userId)) {
    if (!remoteIds.has(localAcc.accountId)) {
      dbService.unlinkUnipileAccount(localAcc.accountId, userId);
    }
  }

  const userAccounts = dbService.getUserUnipileAccounts(userId);
  let reconnectTargetAcc = userAccounts.find((a) => a.provider.toUpperCase() === provider && remoteIds.has(a.accountId));
  if (!reconnectTargetAcc && isAdmin && process.env.UNIPILE_ACCOUNT_ID) {
    const envId = process.env.UNIPILE_ACCOUNT_ID.trim();
    const envRemote = remoteCheck.accounts.find((r) => r.id === envId && r.type === provider);
    if (envRemote) {
      dbService.upsertUnipileAccount(envRemote.id, userId, provider, envRemote.name || `${provider} Fundador`, envRemote.status === "CREDENTIALS" ? "disconnected" : "active");
      reconnectTargetAcc = dbService.getUserUnipileAccounts(userId).find((a) => a.accountId === envRemote.id);
    }
  }

  const realRemoteCount = remoteCheck.accounts.length;
  if (!reconnectTargetAcc && realRemoteCount >= maxSlots && !isAdmin) {
    return await ctx.reply(
      `⚠️ Todas las plazas piloto disponibles (${realRemoteCount}/${maxSlots}) están ocupadas ahora mismo en Unipile. Escribe a soporte para habilitar tu plaza.`
    );
  }

  const useReconnect = Boolean(!forceNewSession && reconnectTargetAcc);
  const baseUrl = PUBLIC_URL || `http://localhost:${PORT}`;
  const linkRes = await unipileService.createHostedAuthLink({
    userId,
    provider,
    notifyUrl: `${baseUrl}/api/unipile/webhook`,
    successRedirectUrl: `${baseUrl}/unipile/connected`,
    failureRedirectUrl: `${baseUrl}/unipile/error`,
    expiresMinutes: 120,
    type: useReconnect ? "reconnect" : "create",
    reconnectAccountId: useReconnect ? reconnectTargetAcc?.accountId : undefined,
  });

  if (!linkRes.ok) {
    const { formatUnipileLinkErrorForUser } = await import("./services/unipileService.js");
    return await safeReply(ctx, formatUnipileLinkErrorForUser(linkRes, provider, unipileService.getDsnUrl()));
  }

  if (linkRes.qrCodeString && !linkRes.url) {
    if (linkRes.accountId) {
      dbService.upsertUnipileAccount(linkRes.accountId, userId, provider, `${provider} (${userId})`, "pending");
    }
    return await safeReply(
      ctx,
      `📱 **Código QR directo generado (${provider})**\n\n` +
      `Cadena QR: \`${linkRes.qrCodeString}\`\n` +
      `_(Se intentará generar imagen Hosted Auth en cuanto el asistente web de Unipile esté operativo.)_`
    );
  }

  if (!linkRes.url) {
    return await ctx.reply(`❌ No se pudo generar el enlace de vinculación (${provider}): respuesta sin URL.`);
  }

  const kb = new InlineKeyboard().url(
    provider === "WHATSAPP" ? "📱 Conectar WhatsApp (Escanear QR)" : "💼 Conectar LinkedIn Seguro",
    linkRes.url
  );
  await ctx.reply(
    `🔗 *Enlace Seguro de Conexión (${provider})*\n\n` +
    (provider === "WHATSAPP"
      ? `Pulsa el botón de abajo para abrir el asistente y **escanear el código QR con tu WhatsApp** (caduca en 2 horas).\n`
      : `Pulsa el botón para autorizar tu cuenta de LinkedIn en Unipile (caduca en 2 horas).\n`) +
    `\n🛡️ Tu sesión se vinculará automáticamente a tu Telegram y responderás con tu propio negocio (\`/setter config\`).`,
    { parse_mode: "Markdown", reply_markup: kb }
  );
}

bot.command(["whatsapp", "whatsap", "conectar_whatsapp"], async (ctx) => {
  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  await handleWhatsAppCommand(ctx, rawArgs);
});

function escapeTgHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function handleWidgetCommand(ctx: any) {
  const userId = ctx.from?.id || 0;
  if (!userId) return;

  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  const caps = await resolveUserCapabilities(userId);
  if (!hasExternalChannelsAccess(caps)) {
    return await replyChannelPaywall(
      ctx,
      userId,
      "tu Script Web personalizado (/widget)",
      `🔎 Mientras tanto, puedes probar nuestras demos por sector en: ${baseUrl}/demos`
    );
  }

  const token = await dbService.getUserToken(userId).catch(() => null);
  const isLinked = Boolean(token && token.refresh_token);

  if (!isLinked) {
    await safeReply(
      ctx,
      `🌐 **Script Web de Silvania CoreAgent**\n\n` +
        `Primero vincula tu cuenta con \`/auth\` para conectar tu widget web a **tu propio Google Drive** (\`silvania/\`), **tu Google Calendar**, **tu Sheets CRM** y **avisos directos a tu Telegram**.\n\n` +
        `🔎 Mientras tanto, puedes probar nuestras demos por sector en: ${baseUrl}/demos`
    );
    return;
  }

  const [{ agentProfilesService }, { userWorkspaceProfile }, { buildClientWidgetEmbedSnippet }] = await Promise.all([
    import("./services/agentProfiles.js"),
    import("./services/userWorkspaceProfile.js"),
    import("./config/pilotWidgets.js"),
  ]);

  const coreProf = await agentProfilesService.ensureCoreAgentStructure(userId, false).catch(() => null);
  const negProf = userWorkspaceProfile.getLocalProfile(userId, false);
  const voiceName = await dbService.getUserVoice(userId).catch(() => "Lucia");
  const brandName = (negProf?.nombreMarca || coreProf?.empresa || "Mi Negocio").trim();

  const snippet = buildClientWidgetEmbedSnippet({
    baseUrl,
    userId,
    brandName,
    voiceName,
  });

  const htmlMsg =
    `🌐 <b>Tu Script Web de Silvania CoreAgent está listo</b>\n\n` +
    `• <b>ID Agente:</b> <code>cli_${userId}</code>\n` +
    `• <b>Negocio (desde tu Drive):</b> ${escapeTgHtml(brandName)}\n` +
    `• <b>Conexiones activas:</b> Perfil <code>silvania/</code> + tu Google Calendar + tu Sheets (<code>Leads</code>) + alertas aquí en Telegram\n\n` +
    `📋 <b>Copia y pega este script antes de</b> <code>&lt;/body&gt;</code> <b>en tu web:</b>\n` +
    `<pre>${escapeTgHtml(snippet)}</pre>\n\n` +
    `💡 <i>Si actualizas tu oferta, servicios o reglas en Drive (<code>silvania/</code> o <code>/setter config</code>), ejecuta <code>/start</code> y el asistente de tu web se actualizará automáticamente sin cambiar el código.</i>\n` +
    `🎯 Demos por sector: ${escapeTgHtml(baseUrl)}/demos`;

  try {
    await ctx.reply(htmlMsg, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch {
    await ctx.reply(
      `🌐 Tu Script Web Silvania (cli_${userId})\n\nPega esto antes de </body> en tu web:\n\n${snippet}\n\nDemos: ${baseUrl}/demos`,
      { link_preview_options: { is_disabled: true } }
    );
  }
}

bot.command(["widget", "script", "embed"], async (ctx) => {
  await handleWidgetCommand(ctx);
});

async function handlePlanCommand(ctx: any, rawArgsInput: string = "") {
  const userId = ctx.from?.id || 0;
  if (!userId) return;

  const isAdmin = isMetricsAdminUser(userId);
  const rawArgs = String(rawArgsInput || "").trim();
  const parts = rawArgs ? rawArgs.split(/\s+/) : [];
  const sub = (parts[0] || "").toLowerCase();

  if (isAdmin && ["activar", "on", "conectar", "enable", "alta"].includes(sub)) {
    const targetId = parseInt(parts[1] || "", 10);
    if (!targetId || isNaN(targetId)) {
      return await safeReply(ctx, "Uso admin: `/plan activar <userId> [coreagent|pro|suite]`");
    }
    const planKey = parseRequestedPaidPlanKey(parts[2] || "pro_setter");
    await adminSetUserSubscriptionPlan(targetId, "activate", planKey, true);
    return await safeReply(
      ctx,
      `✅ Plan **${SILVANIA_PLAN_TIERS[planKey].shortLabel}** conectado manualmente para usuario \`${targetId}\` (aviso enviado al usuario y menú actualizado).`
    );
  }

  if (isAdmin && ["desconectar", "desactivar", "off", "pausar", "cancelar", "baja"].includes(sub)) {
    const targetId = parseInt(parts[1] || "", 10);
    if (!targetId || isNaN(targetId)) {
      return await safeReply(ctx, "Uso admin: `/plan desconectar <userId>`");
    }
    await adminSetUserSubscriptionPlan(targetId, "deactivate", "coreagent", true);
    return await safeReply(
      ctx,
      `⛔ Usuario \`${targetId}\` desconectado/pausado manualmente y menú actualizado.`
    );
  }

  if (isAdmin && ["listar", "list", "usuarios", "clientes"].includes(sub)) {
    const subs = dbService.listSubscriptions(30);
    if (subs.length === 0) {
      return await safeReply(ctx, "📭 No hay suscripciones registradas aún en SQLite.");
    }
    const rows = subs.map(
      (s) => `• \`${s.userId}\` · **${s.status}** · plan: \`${s.plan || "trial"}\``
    );
    return await safeReply(
      ctx,
      `💳 **Suscripciones Registradas (últimas ${subs.length})**\n\n${rows.join("\n")}\n\n` +
        `🛠️ **Gestión manual:**\n` +
        `• \`/plan activar <userId> coreagent\` (Básico / Oficina)\n` +
        `• \`/plan activar <userId> pro\` (Pro · WhatsApp + Jefe + Widget + Setter)\n` +
        `• \`/plan activar <userId> suite\` (Premium · + Marketing Studio)\n` +
        `• \`/plan desconectar <userId>\``
    );
  }

  const baseUrl = (PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
  const caps = await resolveUserCapabilities(userId);
  const live = isLiveCheckoutEnabled();
  const showPrices = arePublicPricesVisible();
  const coreUrl = buildPlanCheckoutUrl(baseUrl, userId, "coreagent");
  const proUrl = buildPlanCheckoutUrl(baseUrl, userId, "pro_setter");
  const suiteUrl = buildPlanCheckoutUrl(baseUrl, userId, "suite");
  const authUrl = getAuthUrl(userId);

  const lines: string[] = [
    `💳 **Niveles y Opciones de Silvania AI**`,
    ``,
    `• **Tu nivel actual:** ${caps.planLabel}`,
    `• **Herramientas Workspace y OCR:** ${hasExecutiveToolsAccess(caps) ? "✅ Activas" : "🔒 Inactivas en Free (se activan 7 días gratis con `/auth`)"}`,
    `• **Canales WhatsApp (/whatsapp, /whatsapp jefe) y Widget Web (/widget):** ${hasExternalChannelsAccess(caps) ? "✅ Activos" : `🔒 Disponibles desde ${getPlanTierDisplayLabel("pro_setter", showPrices)}`}`,
    `• **Pasarela:** ${live ? "Stripe automático activo" : "Fase de validación / activación asistida (sin tarifas públicas ni cobro automático)"}`,
    ``,
    `0️⃣ **Plan Gratuito (Free · Conversacional)**`,
    `   Chat libre por Telegram para resolver dudas sobre Silvania y tu negocio *(sin herramientas Workspace, sin OCR, sin WhatsApp ni Widget web)*.`,
    ``,
    `1️⃣ **${getPlanTierDisplayLabel("coreagent", showPrices)}**`,
    `   ${SILVANIA_PLAN_TIERS.coreagent.featuresSummary}`,
    authUrl ? `   🔐 Activar 7 días gratis con Google: [Conectar Google (/auth)](${authUrl})` : `   🔐 Activa 7 días gratis ejecutando \`/auth\``,
    `   👉 ${live ? "Contratar" : "Solicitar alta asistida"}: ${coreUrl}`,
    ``,
    `2️⃣ **${getPlanTierDisplayLabel("pro_setter", showPrices)}** _(Recomendado Negocios)_`,
    `   ${SILVANIA_PLAN_TIERS.pro_setter.featuresSummary}`,
    `   👉 ${live ? "Contratar" : "Solicitar alta asistida"}: ${proUrl}`,
    ``,
    `3️⃣ **${getPlanTierDisplayLabel("suite", showPrices)}**`,
    `   ${SILVANIA_PLAN_TIERS.suite.featuresSummary}`,
    `   👉 ${live ? "Contratar" : "Solicitar alta asistida"}: ${suiteUrl}`,
  ];

  if (isAdmin) {
    lines.push(
      ``,
      `🛠️ **Comandos Admin:**`,
      `• \`/plan listar\` — Ver clientes y estados`,
      `• \`/plan activar <userId> <coreagent|pro|suite>\` — Conectar manual`,
      `• \`/plan desconectar <userId>\` — Desconectar manual`
    );
  }

  await safeReply(ctx, lines.join("\n"));
}

bot.command(["plan", "planes", "suscripcion"], async (ctx) => {
  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  await handlePlanCommand(ctx, rawArgs);
});

const KNOWN_SETTER_SUBCOMMANDS = new Set([
  "",
  "whatsapp",
  "canales",
  "conectar",
  "config",
  "setup",
  "perfil",
  "test",
  "simular",
  "more",
  "10",
  "auto",
  "autonomo",
  "autónomo",
  "hitl",
  "asistido",
  "manual",
  "modo",
  "mode",
  "buscar",
  "busca",
  "buscame",
  "search",
  "leads",
  "responder",
  "reply",
  "inmobiliaria",
  "autonomos",
  "autónomos",
  "comerciales",
  "emprendedores",
]);

async function handleSetterCommand(ctx: any, rawArgs: string): Promise<any> {
  const userId = ctx.from!.id;
  const isAdmin = isMetricsAdminUser(userId);
  const parts = rawArgs.split(/\s+/);
  const subCmd = parts[0]?.toLowerCase() || "";
  if (rawArgs && !KNOWN_SETTER_SUBCOMMANDS.has(subCmd)) {
    return false;
  }

  if (!isAdmin) {
    const caps = await resolveUserCapabilities(userId);
    if (!caps.modules.setter && !hasExternalChannelsAccess(caps)) {
      return await replyChannelPaywall(ctx, userId, "Silvania Setter IA (/setter)");
    }
  }

  // Atajos cómodos dentro de /setter para gestionar WhatsApp/canales multi-cliente
  if (subCmd === "whatsapp" || subCmd === "canales" || subCmd === "conectar") {
    await handleWhatsAppCommand(ctx, parts.slice(1).join(" "));
    return;
  }

  trackEvent(ANALYTICS_EVENTS.MODULE_SETTER, "modules", userId, { subCmd: subCmd || "status" });

  // Si no hay argumentos ni cuenta configurada, presentar de forma cercana y progresiva
  if (!rawArgs) {
    const accounts = dbService.getUserUnipileAccounts(userId);
    const waConnected = accounts.some(a => a.status === "active" && a.provider.toUpperCase() === "WHATSAPP");
    const mode = (await import("./services/leadSetter.js")).leadSetter.getSetterMode(userId);
    const { agentProfilesService } = await import("./services/agentProfiles.js");
    const setterProf = await agentProfilesService.ensureSetterStructure(userId, false).catch(() => null);
    const kb = new InlineKeyboard()
      .text("✨ Configurar Mi Negocio", "setter_onb_start")
      .row()
      .text(mode === "auto" ? "🤖 Autónomo Total ✅" : "🤖 Modo Autónomo", "setter_mode_auto")
      .text(mode === "hitl" ? "🛡️ Asistido HITL ✅" : "🛡️ Modo HITL", "setter_mode_hitl");

    const introNote = setterProf?.configured
      ? `✅ Ficha activa para **${setterProf.companyName || "tu negocio"}** (${mode === "auto" ? "Modo Autónomo" : "Modo HITL"}). Si editas \`silvania/setter/\` en Drive, ejecuta \`/start\` para recargarlo.\n\n`
      : `Para poder prestarte un mejor servicio y no responder nunca con mensajes genéricos, voy a conocer mejor tu oferta: **cuéntame con tus palabras (por texto o nota de voz) qué vendes, a quién buscas y qué tono quieres** y lo iré guardando en \`silvania/setter/\`.\n_(Ej: "Para el setter busco dueños de clínicas en Madrid, excluye franquicias y si preguntan precio...")_\n\n`;

    await safeReply(
      ctx,
      `🎯 **Silvania Setter IA (${waConnected ? "WhatsApp conectado ✅" : "Pendiente conectar canal"})**\n\n` +
      introNote +
      `• \`/whatsapp\` — Conectar tu WhatsApp mediante código QR o ver estado\n` +
      `• \`/setter config\` — Configurar empresa, servicios, precios y objeciones en 3 pasos\n` +
      `• \`/setter modo\` — Cambiar entre **Aprobación en 1 clic (HITL)** y **Autónomo**\n` +
      `• \`/setter test\` — Simular un mensaje entrante para probar las respuestas\n` +
      (isAdmin ? `• \`/setter buscar [sector ciudad]\` — Prospección B2B en LinkedIn (admin)\n` : ""),
    );
    await ctx.reply("⚙️ *Accesos rápidos del Setter IA:*", { parse_mode: "Markdown", reply_markup: kb });
    return;
  }

  const { leadSetter } = await import("./services/leadSetter.js");

  // 0. Configuración del negocio / personalidad de silvania/setter/
  if (subCmd === "config" || subCmd === "setup" || subCmd === "perfil") {
    const { agentProfilesService } = await import("./services/agentProfiles.js");
    const arg = parts[1]?.toLowerCase() || "";
    const restText = parts.slice(1).join(" ").trim();

    if (arg === "reset" || arg === "blanco" || arg === "limpiar") {
      await agentProfilesService.resetSetterToBlank(userId);
      return ctx.reply("🧹 Carpetas `silvania/setter/` reiniciadas a plantilla en blanco. Usa `/setter config` cuando quieras rellenarlo.", { parse_mode: "Markdown" });
    }
    if (arg === "silvania" || arg === "default") {
      if (!agentProfilesService.isAdminUser(userId)) {
        return ctx.reply("⛔ El preset Silvania es solo para administradores. Usa `/setter config` para configurar tu propio negocio.");
      }
      await agentProfilesService.loadSilvaniaSetterPreset(userId);
      return ctx.reply("🚀 *Preset Silvania AI activado* en `silvania/setter/`.", { parse_mode: "Markdown" });
    }
    if (restText && restText.length > 6) {
      agentProfilesService.startGuidedOnboarding(userId, "setter");
      const res = await agentProfilesService.handleOnboardingStep(userId, restText);
      if (res.handled && res.replyText) {
        const kb = res.confirmButtonPrefix
          ? new InlineKeyboard().text("✅ Confirmar y Guardar", res.confirmButtonPrefix).text("❌ Cancelar", "onb_cancel")
          : undefined;
        return ctx.reply(res.replyText, { parse_mode: "Markdown", ...(kb ? { reply_markup: kb } : {}) });
      }
    }

    const prof = await agentProfilesService.ensureSetterStructure(userId, true);
    const kb = new InlineKeyboard().text("✨ Configurar / Editar Negocio (3 pasos)", "setter_onb_start");
    if (agentProfilesService.isAdminUser(userId)) {
      kb.row().text("🚀 Cargar Preset Silvania AI", "setter_onb_preset_silvania");
    }
    const summary = prof.configured
      ? `• *Empresa:* ${prof.companyName || "-"}\n` +
        `• *Remitente:* ${prof.senderName || "-"} (${prof.roleTitle || "-"})\n` +
        `• *Oferta:* ${prof.valuePropShort || prof.offerSummary || "-"}\n` +
        `• *Objetivo CTA:* ${prof.goalCta || "-"}\n` +
        `• *ICP:* ${prof.targetRoles.join(", ") || "-"}`
      : `_Las plantillas de \`silvania/setter/\` están en blanco. Pulsa abajo para configurarlas en 3 pasos o dicta una nota de voz con tu empresa y clientes._`;

    return ctx.reply(
      `🎯 *Configuración Actual del Setter IA*\n` +
      `───────────────────────────\n\n` +
      `${summary}\n\n` +
      `📁 Drive: \`silvania/setter/{empresa_y_oferta,icp_y_exclusiones,objeciones_y_tono}.md\``,
      { parse_mode: "Markdown", reply_markup: kb }
    );
  }

  // 1. Simulación o Test Nivel 2 (Asistente con Aprobación en 1 Clic)
  if (subCmd === "test" || subCmd === "simular") {
    const rest = rawArgs.substring(subCmd.length).trim();
    let name = "Juan Pérez";
    let role = "Agente Inmobiliario en Madrid";
    let message = "Me parece interesante pero esta semana voy a tope de visitas.";

    if (rest.includes("|")) {
      const subParts = rest.split("|").map(s => s.trim());
      if (subParts[0]) name = subParts[0];
      if (subParts[1]) role = subParts[1];
      if (subParts[2]) message = subParts[2];
    }

    const pending = await leadSetter.createPendingLeadReply({
      leadName: name,
      leadRole: role,
      messageText: message,
      personaKey: "inmobiliaria",
      chatId: userId,
      unipileChatId: `sim_unipile_${Date.now()}`,
      channel: "LINKEDIN",
    });

    await leadSetter.sendApprovalAlert(bot, userId, pending);
    return;
  }

  // 2. Desbloquear lote adicional (/setter more o /setter 10)
  if (subCmd === "more" || subCmd === "10") {
    leadSetter.unlockExtraBatch(userId);
    return ctx.reply(
      "🛡️ *Lote Adicional Desbloqueado (10 prospectos)*\n" +
      "───────────────────────────\n\n" +
      "Has desbloqueado un cupo adicional de 10 prospectos bajo tu supervisión.\n" +
      "Puedes solicitar tu playbook ejecutando:\n" +
      "👉 `/setter inmobiliaria [ciudad]` (o `autonomos`, `comerciales`, `emprendedores`).",
      { parse_mode: "Markdown" }
    );
  }

  // 2A. Selector de Modo Híbrido (/setter auto | /setter hitl | /setter modo)
  if (subCmd === "auto" || subCmd === "autonomo") {
    leadSetter.setSetterMode(userId, "auto");
    const kb = new InlineKeyboard()
      .text("🤖 Autónomo Total (Activo ✅)", "setter_mode_auto")
      .text("🛡️ Asistido HITL", "setter_mode_hitl");
    return ctx.reply(
      "🤖 *MODO AUTÓNOMO TOTAL ACTIVADO*\nEl Setter IA responderá automáticamente los mensajes entrantes por Unipile y enviará invitaciones directas (tope seguro 10/día) enviándote el resumen a Telegram.",
      { parse_mode: "Markdown", reply_markup: kb }
    );
  }
  if (subCmd === "hitl" || subCmd === "asistido" || subCmd === "manual") {
    leadSetter.setSetterMode(userId, "hitl");
    const kb = new InlineKeyboard()
      .text("🤖 Autónomo Total", "setter_mode_auto")
      .text("🛡️ Asistido HITL (Activo ✅)", "setter_mode_hitl");
    return ctx.reply(
      "🛡️ *MODO ASISTIDO HITL ACTIVADO*\nEl Setter IA preparará cada respuesta e invitación y esperará tu clic en Telegram antes de enviarla.",
      { parse_mode: "Markdown", reply_markup: kb }
    );
  }
  if (subCmd === "modo" || subCmd === "mode") {
    const current = leadSetter.getSetterMode(userId);
    const kb = new InlineKeyboard()
      .text(current === "auto" ? "🤖 Autónomo Total (Activo ✅)" : "🤖 Autónomo Total", "setter_mode_auto")
      .text(current === "hitl" ? "🛡️ Asistido HITL (Activo ✅)" : "🛡️ Asistido HITL", "setter_mode_hitl");
    return ctx.reply(
      `⚙️ *Modo Actual del Setter IA:* ${current === "auto" ? "🤖 Autónomo Total" : "🛡️ Asistido HITL"}\n\nElige cómo quieres operar:`,
      { parse_mode: "Markdown", reply_markup: kb }
    );
  }

  // 2B. Búsqueda en vivo de prospectos en LinkedIn vía Unipile + Invitaciones HITL (admin o usuario con su propio LinkedIn vinculado)
  if (subCmd === "buscar" || subCmd === "busca" || subCmd === "buscame" || subCmd === "search" || subCmd === "leads") {
    const hasOwnLi = dbService.getUserUnipileAccounts(userId).some(a => a.status === "active" && a.provider.toUpperCase() === "LINKEDIN");
    if (!isAdmin && !hasOwnLi) {
      return ctx.reply("⛔ La búsqueda activa en LinkedIn requiere tener tu propia cuenta de LinkedIn vinculada o permisos de administrador. Para WhatsApp de clientes usa /whatsapp y /setter config.");
    }
    const query = parts.slice(1).join(" ").trim();
    if (!query) {
      return ctx.reply("⚠️ Uso: `/setter buscar [sector y ciudad]`\nEjemplo: `/setter buscar agente inmobiliario Madrid`", { parse_mode: "Markdown" });
    }
    await leadSetter.searchAndPresentProspects(bot, userId, query, 5);
    return;
  }

  // 3. Responder a un mensaje específico: /setter responder [leadName | mensaje]
  if (subCmd === "responder" || subCmd === "reply") {
    const checkCfg = await leadSetter.ensureConfiguredOrPromptOnboarding(bot, userId);
    if (!checkCfg.ok) return;

    const rest = rawArgs.substring(subCmd.length).trim();
    if (!rest) {
      return ctx.reply("⚠️ Uso: `/setter responder [Nombre | Mensaje del prospecto]`\nEjemplo: `/setter responder María Gómez | ¿Cuánto cuesta la suscripción?`", { parse_mode: "Markdown" });
    }

    let leadName = "Prospecto LinkedIn";
    let leadRole = "Contacto Profesional";
    let msgText = rest;

    if (rest.includes("|")) {
      const sub = rest.split("|").map(s => s.trim());
      leadName = sub[0];
      msgText = sub.slice(1).join(" | ");
    }

    const pending = await leadSetter.createPendingLeadReply({
      leadName,
      leadRole,
      messageText: msgText,
      chatId: userId
    });

    await leadSetter.sendApprovalAlert(bot, userId, pending);
    return;
  }

  // 4. Verificación de perfil configurado + límite diario seguro (Máx 10 por defecto anti-baneo)
  const checkCfg = await leadSetter.ensureConfiguredOrPromptOnboarding(bot, userId);
  if (!checkCfg.ok) return;

  const limitCheck = leadSetter.checkDailyLimit(userId);
  if (!limitCheck.allowed) {
    return ctx.reply(
      "🛡️ *LÍMITE DIARIO DE SEGURIDAD ALCANZADO (10/10 LEADS)*\n" +
      "───────────────────────────\n\n" +
      "Para blindar tu cuenta de LinkedIn contra baneos o restricciones algorítmicas, Silvania limita el envío a un máximo de 10 prospectos al día.\n\n" +
      "⚠️ *¿Deseas prospectar 10 más bajo tu propio criterio?*\n" +
      "Escribe `/setter more` o `/setter 10` para autorizar un nuevo lote de 10.",
      { parse_mode: "Markdown" }
    );
  }

  // 5. Playbook de prospección adaptado al perfil configurado (o preset Silvania)
  const personaKey = parts[0] || "autonomos";
  const city = parts.slice(1).join(" ") || "España";

  try {
    const pack = leadSetter.getPack(personaKey, city, checkCfg.profile);
    if (!pack) {
      await ctx.reply("⚠️ Nicho no encontrado. Opciones: `inmobiliaria`, `autonomos`, `comerciales`, `emprendedores`.", { parse_mode: "Markdown" });
      return;
    }

    // Contabilizar las 10 prospecciones seguras del día
    leadSetter.incrementDailyCount(userId, 10);

    const report = leadSetter.formatTelegramReport(pack, city, checkCfg.profile);
    await ctx.reply(report, { parse_mode: "Markdown" });
  } catch (err: any) {
    console.error("❌ Error en LeadSetter:", err);
    await ctx.reply(`❌ Error en LeadSetter: ${err.message}`);
  }
}

bot.command(["setter", "prospecting", "leads"], async (ctx, next) => {
  const userId = ctx.from?.id || 0;
  if (userId && !isMetricsAdminUser(userId)) {
    const caps = await resolveUserCapabilities(userId);
    if (!caps.modules.setter && !hasExternalChannelsAccess(caps)) {
      return await replyChannelPaywall(ctx, userId, "Silvania Setter IA (/setter)");
    }
  }
  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  const firstArg = (rawArgs.split(/\s+/)[0] || "").toLowerCase();
  if (rawArgs && !KNOWN_SETTER_SUBCOMMANDS.has(firstArg)) {
    return await next();
  }
  await handleSetterCommand(ctx, rawArgs);
});

bot.command("motion916", async (ctx) => {
  const userId = ctx.from!.id;
  const caps = await resolveUserCapabilities(userId);
  if (!caps.modules.marketing) {
    return ctx.reply("🔒 Silvania Marketing Studio no está habilitado en tu plan actual.");
  }
  const { marketingDb } = await import("./marketing/database.js");
  const { convertMotionDraftToVertical916 } = await import("./marketing/telegramReview.js");
  const recent = marketingDb.listUserDrafts(userId, 10);
  const lastHorizontal = recent.find((d) => d.format === "youtube_long") || recent[0] || null;
  await ctx.reply("📱 *Convirtiendo tu último vídeo Motion a vertical 9:16 (WhatsApp / Shorts)...*", { parse_mode: "Markdown" });
  void (async () => {
    try {
      const res = await convertMotionDraftToVertical916({ userId, bot, draft: lastHorizontal });
      if (!res.ok) {
        await ctx.api.sendMessage(userId, `❌ ${res.error || "No se pudo convertir el vídeo Motion a 9:16."}`).catch(() => {});
      }
    } catch (err: any) {
      await ctx.api.sendMessage(userId, `❌ Error convirtiendo Motion a 9:16: ${err?.message || err}`).catch(() => {});
    }
  })();
});

bot.command(["marketing", "marketin", "marketingstudio"], async (ctx) => {
  const userId = ctx.from!.id;
  const adminIds = config.marketing?.adminIds || [1572946817];
  const isAdmin = userId === 1572946817 || adminIds.includes(userId);
  const caps = await resolveUserCapabilities(userId);

  if (!caps.modules.marketing) {
    return ctx.reply("❌ Silvania Marketing Studio no está incluido en tu plan actual (acceso anticipado bajo habilitación).");
  }

  const rawArgs = ctx.match ? ctx.match.toString().trim() : "";
  trackEvent(ANALYTICS_EVENTS.MODULE_MARKETING, "modules", userId, {
    subCmd: rawArgs ? rawArgs.split(/\s+/)[0].toLowerCase() : "help"
  });
  if (!rawArgs) {
    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const configured = brandDriveAssets.isMarketingConfigured(userId);
    const introMsg = configured
      ? "✅ Tu ficha `silvania/marketing/marca_y_reglas.md` ya tiene tu marca cargada. Si haces cambios en Drive, ejecuta `/start` para recargarlos.\n\n"
      : "🎨 Tus carpetas en Drive (`silvania/marketing/` con `marca_y_reglas.md`, `01_inicio..03_cierre`, `banco_visual`, `clips_cortos`, `proyectos`, `videos`) están listas.\n" +
        "Para darte un mejor resultado desde la primera pieza, cuéntame de forma natural **cómo se llama tu marca, qué ofreces, tu tono y web/CTA** — o pídeme directo tu primer vídeo/post — y completaré tu ficha orgánicamente.\n_(Ej: \"Mi marca es..., usa tono cercano y CTA a mi web...\")_\n\n";

    return ctx.reply(
      "🚀 *Silvania Marketing Studio (Omnicanal & Low-Cost)*\n\n" +
      introMsg +
      "Uso del comando:\n" +
      "• `/marketing config` - Configurar marca paso a paso\n" +
      "• `/marketing proyecto [nuevo|usar|listar|salir] [nombre]` - Carpetas aisladas por campaña\n" +
      "• `/marketing montar [proyecto] [tema]` - Montar vídeo con tus clips `.mp4` + fotos\n" +
      "• `Envía un .mp4 con caption /marketing publicar [texto]` - Publicar vídeo directo con tarjeta HITL\n" +
      "• `/marketing video [youtube] [tema]` - Vídeo horizontal 16:9 extendido\n" +
      "• `/marketing short [tiktok] [tema]` - Vídeo vertical 9:16 ágil\n" +
      "• `/marketing whatsapp [tema]` - Vídeo vertical 9:16 de 30s para WhatsApp\n" +
      "• `/marketing motion916` (o `/motion916`) - Convertir último Motion 16:9 a vertical 9:16\n" +
      "• `/marketing post [linkedin|x|telegram] [tema]` - Post adaptado con imagen y audio\n" +
      "• `/marketing setup` - Revisar/crear carpetas visuales de marca en Drive\n" +
      (isAdmin
        ? "• `/marketing youtube [token ...]` - Reconectar YouTube oficial (admin)\n• `/marketing draft [coreagent|eva|marketing]` | `/marketing status`\n\n"
        : "• `/marketing status` - Ver estado de tu último borrador\n\n") +
      "_Tip:_ Envía fotos, PNGs sin comprimir o vídeos cortos `.mp4` con caption `/marketing logo` o `/marketing` para guardarlos en Drive.",
      { parse_mode: "Markdown" }
    );
  }

  const parts = rawArgs.split(/\s+/);
  const subCmd = parts[0].toLowerCase();

  if (
    subCmd === "publica" ||
    subCmd === "publicar" ||
    subCmd === "publish" ||
    (/^(?:campa[ñn]a|campana|pack)$/i.test(subCmd) && /^(?:publica|publicar|difunde)\b/i.test(parts[1] || "")) ||
    (parts.some((p) => /^publica/i.test(p)) && /\b(?:short|v[ií]deo|anterior|borrador|redes)\b/i.test(rawArgs))
  ) {
    const guardMsg = await buildMarketingPublishGuardMessage(userId);
    await safeSendMessage(bot, userId, guardMsg);
    return;
  }

  // Subcomando de diagnóstico y reconexión OAuth de YouTube (@silvania_ai)
  if (
    subCmd === "youtube_auth" ||
    subCmd === "yt_auth" ||
    (subCmd === "youtube" && /^(auth|token|status|estado|reconectar|conectar|vincular|oauth|enlace|link|check|beta)?$/i.test(parts[1] || "")) ||
    (/^(conectar|vincular|reconectar|oauth|auth)$/i.test(subCmd) && /^y(ou)?t(ube)?$/i.test(parts[1] || ""))
  ) {
    const subAction = (parts[1] || "").toLowerCase();
    if (subAction === "token" && parts[2]) {
      if (!isAdmin) {
        return ctx.reply("⛔ La reconexión del canal oficial de YouTube (@silvania_ai) está reservada para administradores.");
      }
      const providedToken = parts[2].trim();
      await ctx.deleteMessage().catch(() => {});
      const { youtubePublisher } = await import("./marketing/services/youtubePublisher.js");
      const saved = await youtubePublisher.saveYouTubeRefreshToken(providedToken, { updatedBy: userId });
      if (!saved.ok) {
        return ctx.reply(`❌ El token proporcionado no es válido:\n${saved.error || "Error desconocido"}`);
      }
      return ctx.reply(
        `✅ Token de YouTube validado y activado en caliente.\n📺 Canal: ${saved.channelTitle || "@silvania_ai"}\n🔒 Tu mensaje anterior fue eliminado por seguridad.`
      );
    }
    if (!isAdmin) {
      return ctx.reply("⛔ La gestión OAuth del canal oficial de YouTube (@silvania_ai) está reservada para administradores.");
    }
    const { sendYouTubeOAuthPrompt } = await import("./services/youtubeAuthPrompt.js");
    const modeArg = subAction === "beta" ? "beta" : "prod";
    await sendYouTubeOAuthPrompt(bot, userId, modeArg);
    return;
  }

  // Subcomando de configuración guiada de negocio/marca en silvania/marketing/
  if (subCmd === "config" || subCmd === "perfil") {
    const { agentProfilesService } = await import("./services/agentProfiles.js");
    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const restText = parts.slice(1).join(" ").trim();
    if (restText && restText.length > 6 && !/^(ver|estado|info)$/i.test(restText)) {
      agentProfilesService.startGuidedOnboarding(userId, "marketing");
      const res = await agentProfilesService.handleOnboardingStep(userId, restText);
      if (res.handled && res.replyText) {
        const kb = res.confirmButtonPrefix
          ? new InlineKeyboard().text("✅ Confirmar y Guardar", res.confirmButtonPrefix).text("❌ Cancelar", "onb_cancel")
          : undefined;
        return ctx.reply(res.replyText, { parse_mode: "Markdown", ...(kb ? { reply_markup: kb } : {}) });
      }
    }
    await brandDriveAssets.ensureBrandDriveStructure(userId);
    const configured = brandDriveAssets.isMarketingConfigured(userId);
    const kb = new InlineKeyboard().text("✨ Configurar / Editar Marca (3 pasos)", "mkt_onb_start");
    if (agentProfilesService.isAdminUser(userId)) {
      kb.row().text("🚀 Cargar Preset Silvania AI", "mkt_onb_preset_silvania");
    }
    return ctx.reply(
      `🎨 *Configuración de Marca (Marketing Studio)*\n` +
      `───────────────────────────\n\n` +
      (configured
        ? `✅ Ficha \`silvania/marketing/marca_y_reglas.md\` configurada.\nPulsa abajo para actualizarla por pasos o dicta una nota de voz tras pulsar Configurar.`
        : `_Tu plantilla \`silvania/marketing/marca_y_reglas.md\` está en blanco. Pulsa abajo para configurarla en 3 preguntas (sin bloquear vídeos de storytelling puro)._`),
      { parse_mode: "Markdown", reply_markup: kb }
    );
  }

  // Subcomando de gestión de proyectos aislados (silvania/marketing/proyectos/<nombre>/)
  if (subCmd === "proyecto" || subCmd === "proyectos" || subCmd === "project") {
    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const action = (parts[1] || "listar").toLowerCase();
    const projectNameArg = parts.slice(2).join(" ").trim();

    if (action === "listar" || action === "list") {
      const projs = await brandDriveAssets.listProjects(userId);
      const active = brandDriveAssets.getActiveProject(userId);
      const listStr = projs.length > 0
        ? projs.map((p) => `• \`${p.name}\`${p.name === active ? " *(activo ✅)*" : ""} — [Abrir](https://drive.google.com/drive/folders/${p.id})`).join("\n")
        : "_Aún no has creado subcarpetas de proyectos._";
      return ctx.reply(
        `📁 *Proyectos en \`silvania/marketing/proyectos/\`*\n\n${listStr}\n\n` +
        `📌 *Proyecto activo:* \`${active || "ninguno (modo global)"}\`\n` +
        `• Crear/activar: \`/marketing proyecto nuevo mi_video\`\n` +
        `• Volver a global: \`/marketing proyecto salir\``,
        { parse_mode: "Markdown", link_preview_options: { is_disabled: true } }
      );
    }

    if (action === "salir" || action === "global" || action === "ninguno" || action === "clear") {
      brandDriveAssets.setActiveProject(userId, "");
      return ctx.reply("👌 Proyecto desactivado. Ahora se usarán las carpetas globales `banco_visual/` y `clips_cortos/`.");
    }

    const rawName = (action === "nuevo" || action === "usar" || action === "crear" || action === "use")
      ? projectNameArg
      : parts.slice(1).join(" ").trim();
    if (!rawName) {
      return ctx.reply("⚠️ Indica el nombre del proyecto. Ejemplo: `/marketing proyecto nuevo lanzamiento_mayo`", { parse_mode: "Markdown" });
    }

    const proj = await brandDriveAssets.ensureProjectFolderStructure(userId, rawName, true);
    if (!proj) {
      return ctx.reply("⚠️ No pude crear la carpeta del proyecto en Drive. Verifica `/auth`.");
    }
    return ctx.reply(
      `✅ *Proyecto activo:* \`${proj.slug}\`\n\n` +
      `• 📁 [Carpeta Proyecto](https://drive.google.com/drive/folders/${proj.projectFolderId})\n` +
      `• 🖼️ [imagenes](https://drive.google.com/drive/folders/${proj.imagesFolderId})\n` +
      `• 🎞️ [clips](https://drive.google.com/drive/folders/${proj.clipsFolderId})\n\n` +
      `📤 Ahora envía fotos o vídeos cortos `.concat("`.mp4`") + ` con caption \`/marketing\` y se guardarán dentro de este proyecto.\n` +
      `🎬 Para montarlo: \`/marketing montar ${proj.slug} [tema o instrucciones]\``,
      { parse_mode: "Markdown" }
    );
  }

  // Subcomando de montaje híbrido: clips .mp4 + imágenes + voz + subtítulos
  if (subCmd === "montar" || subCmd === "assemble") {
    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const active = brandDriveAssets.getActiveProject(userId);
    const maybeProj = parts[1] || "";
    let targetProj = active;
    let topicIdx = 1;
    if (maybeProj && /^[a-z0-9_-]{2,40}$/i.test(maybeProj)) {
      const existing = await brandDriveAssets.listProjects(userId);
      if (existing.some((p) => p.name.toLowerCase() === maybeProj.toLowerCase()) || !active) {
        targetProj = maybeProj;
        topicIdx = 2;
      }
    }
    const assembleTopic = parts.slice(topicIdx).join(" ").trim() || (targetProj ? `Montaje audiovisual de ${targetProj}` : "");
    if (!assembleTopic) {
      return ctx.reply("⚠️ Uso: `/marketing montar <nombre_proyecto> [tema o guion]`", { parse_mode: "Markdown" });
    }
    await ctx.reply(`🎬 *Montaje Híbrido (Clips MP4 + Imágenes + Voz + Subtítulos) en marcha...*\nProyecto: \`${targetProj || "global"}\`\nTema: _${assembleTopic}_...`, { parse_mode: "Markdown" });
    void (async () => {
      try {
        const { marketingManager } = await import("./marketing/manager.js");
        const draft = await marketingManager.createAndReviewDraft(assembleTopic, "youtube_long", userId, bot, { projectName: targetProj || undefined });
        if (draft && draft.videoPath) {
          const realDurStr = draft.realDurationSeconds
            ? `${Math.floor(draft.realDurationSeconds / 60)}:${Math.round(draft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(draft.realDurationSeconds % 60)}`
            : `${Math.round(draft.videoScript?.totalEstimatedDurationSeconds || 60)}s`;
          await ctx.api.sendMessage(
            userId,
            `🎬 *Vídeo Montado:* MP4 ${realDurStr}${draft.brandDriveSummary ? ` (${draft.brandDriveSummary})` : ""}.\nRevisa el borrador arriba para aprobar y publicar.`,
            { parse_mode: "Markdown" }
          );
        }
      } catch (err: any) {
        await ctx.api.sendMessage(userId, `❌ Error montando el vídeo: ${String(err?.message || err).slice(0, 400)}`).catch(() => {});
      }
    })();
    return;
  }

  // Subcomando de LeadSetter
  if (subCmd === "setter" || subCmd === "prospecting" || subCmd === "leads") {
    const personaKey = parts[1] || "autonomos";
    const city = parts.slice(2).join(" ") || "España";
    try {
      const { leadSetter } = await import("./services/leadSetter.js");
      const checkCfg = await leadSetter.ensureConfiguredOrPromptOnboarding(bot, userId);
      if (!checkCfg.ok) return;
      const pack = leadSetter.getPack(personaKey, city, checkCfg.profile);
      if (!pack) {
        return ctx.reply("⚠️ Nicho no encontrado. Opciones: `inmobiliaria`, `autonomos`, `comerciales`, `emprendedores`.", { parse_mode: "Markdown" });
      }
      const report = leadSetter.formatTelegramReport(pack, city, checkCfg.profile);
      return ctx.reply(report, { parse_mode: "Markdown" });
    } catch (err: any) {
      return ctx.reply(`❌ Error en LeadSetter: ${err.message}`);
    }
  }

  if (subCmd === "motion916" || subCmd === "vertical" || subCmd === "9:16") {
    const { marketingDb } = await import("./marketing/database.js");
    const { convertMotionDraftToVertical916 } = await import("./marketing/telegramReview.js");
    const recent = marketingDb.listUserDrafts(userId, 10);
    const lastHorizontal = recent.find((d) => d.format === "youtube_long") || recent[0] || null;
    await ctx.reply("📱 *Convirtiendo tu último vídeo Motion a vertical 9:16 (WhatsApp / Shorts)...*", { parse_mode: "Markdown" });
    void (async () => {
      try {
        const res = await convertMotionDraftToVertical916({ userId, bot, draft: lastHorizontal });
        if (!res.ok) {
          await ctx.api.sendMessage(userId, `❌ ${res.error || "No se pudo convertir el vídeo Motion a 9:16."}`).catch(() => {});
        }
      } catch (err: any) {
        await ctx.api.sendMessage(userId, `❌ Error convirtiendo Motion a 9:16: ${err?.message || err}`).catch(() => {});
      }
    })();
    return;
  }

  // Subcomando de Campaña Omnicanal
  if (subCmd === "campaña" || subCmd === "campana" || subCmd === "campaign" || subCmd === "pack") {
    const topic = parts.slice(1).join(" ").trim();
    if (!topic) {
      return ctx.reply("⚠️ Indica el tema de la campaña. Ejemplo: `/marketing campaña David y Goliat 30 escenas`", { parse_mode: "Markdown" });
    }
    try {
      const { marketingManager } = await import("./marketing/manager.js");
      await marketingManager.createCampaignPack(topic, userId, bot);
      return;
    } catch (err: any) {
      return ctx.reply(`❌ Error generando campaña: ${err.message}`);
    }
  }

  // Subcomando de borrador rotativo diario bajo demanda (HITL)
  if (subCmd === "draft" || subCmd === "cron" || subCmd === "rotativo") {
    if (!isAdmin) {
      return ctx.reply("⛔ Los borradores rotativos internos de Silvania son solo para administradores. Usa `/marketing video [tema]`, `/marketing post [tema]` o `/marketing setup` para tu marca.");
    }
    await ctx.reply("⏳ Generando propuesta diaria rotativa de producto para revisión HITL...");
    try {
      const { runMarketingDailyDraft } = await import("./marketing/cron.js");
      let forceIdx: number | undefined;
      const targetProd = parts[1]?.toLowerCase();
      if (targetProd?.includes("core")) forceIdx = 0;
      else if (targetProd?.includes("eva")) forceIdx = 1;
      else if (targetProd?.includes("market")) forceIdx = 2;

      const draft = await runMarketingDailyDraft(bot, userId, forceIdx);
      if (!draft) {
        await ctx.reply("❌ No se pudo generar el borrador rotativo. Revisa la consola o las claves LLM.");
      }
      return;
    } catch (err: any) {
      return ctx.reply(`❌ Error generando borrador rotativo: ${err.message}`);
    }
  }

  // Subcomando de inicialización / verificación de carpetas de marca en Google Drive
  if (subCmd === "setup" || subCmd === "drive" || subCmd === "marca") {
    await ctx.reply("📂 Revisando tu Google Drive y creando carpetas de marca si faltan...");
    try {
      const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
      const folders = await brandDriveAssets.ensureBrandDriveStructure(userId);
      if (!folders) {
        return ctx.reply("⚠️ No pude acceder a tu Google Drive. Verifica que tu cuenta esté vinculada con `/auth`.");
      }
      return ctx.reply(
        `✅ *Estructura de Marca y Proyectos en Google Drive lista:*\n\n` +
        `• 📁 [silvania/marketing](https://drive.google.com/drive/folders/${folders.rootFolderId})\n` +
        `• 📂 [proyectos](https://drive.google.com/drive/folders/${folders.proyectosFolderId}) _(subcarpetas aisladas por vídeo)_\n` +
        `• 🎞️ [clips_cortos](https://drive.google.com/drive/folders/${folders.clipsCortosFolderId}) _(tus vídeos cortos MP4)_\n` +
        `• 🖼️ [banco_visual](https://drive.google.com/drive/folders/${folders.bancoVisualFolderId}) _(tus fotos del negocio)_\n` +
        `• 🏷️ [01_inicio](https://drive.google.com/drive/folders/${folders.inicioFolderId}) | [02_medio](https://drive.google.com/drive/folders/${folders.medioFolderId}) | [03_cierre](https://drive.google.com/drive/folders/${folders.cierreFolderId})\n` +
        `• 🎬 [videos](https://drive.google.com/drive/folders/${folders.videosFolderId})\n\n` +
        `📝 Configura tu negocio paso a paso con \`/marketing config\` o crea un proyecto con \`/marketing proyecto nuevo mi_video\`.`,
        { parse_mode: "Markdown" }
      );
    } catch (err: any) {
      return ctx.reply(`❌ Error preparando carpetas en Drive: ${err.message}`);
    }
  }

  // Subcomando de estado
  if (subCmd === "status") {
    try {
      const { marketingManager } = await import("./marketing/manager.js");
      const lastDraft = marketingManager.getLastDraft(userId);
      if (!lastDraft) {
        return ctx.reply("ℹ️ No hay borradores de marketing registrados todavía.");
      }
      const realDurStr = lastDraft.realDurationSeconds
        ? `${Math.floor(lastDraft.realDurationSeconds / 60)}:${Math.round(lastDraft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(lastDraft.realDurationSeconds % 60)} (audio real)`
        : null;
      const scenesInScript = lastDraft.videoScript?.scenes.length || lastDraft.sceneImageCount || 0;
      const net = lastDraft.networkImageCount ?? (lastDraft.distinctImageCount || 0);
      const loc = lastDraft.localFallbackImageCount ?? 0;
      const imgBreakdown = net > 0 && loc > 0 ? `${net} red, ${loc} slides corporativos` : net > 0 ? `${net} red` : loc > 0 ? `${loc} slides corporativos` : `${lastDraft.distinctImageCount || 0} imágenes`;
      const videoStatusStr = lastDraft.videoPath
        ? `Listo (${realDurStr ? `MP4 ${realDurStr} · ` : ""}${scenesInScript} escenas [${imgBreakdown}])`
        : (lastDraft.videoError ? `Error: ${lastDraft.videoError}` : "N/A");

      return ctx.reply(
        `📊 *Último Borrador:* #${lastDraft.id.slice(0, 8)}\n\n` +
        `📌 *Tema:* ${lastDraft.topic}\n` +
        `📦 *Formato:* ${lastDraft.format}\n` +
        `🚦 *Estado:* \`${lastDraft.status}\`\n` +
        `🎬 *Vídeo MP4:* ${videoStatusStr}\n` +
        `🎙️ *Voz:* ${lastDraft.voiceProvider || "edge"}\n` +
        `🎨 *Imagen:* ${lastDraft.imageProvider || "flux"}\n` +
        `🤖 *Modelo LLM:* ${lastDraft.llmModel || "gemini"}\n` +
        `📅 *Creado:* ${new Date(lastDraft.createdAt).toLocaleString("es-ES")}`,
        { parse_mode: "Markdown" }
      );
    } catch (err: any) {
      return ctx.reply(`❌ Error consultando status: ${err.message}`);
    }
  }

  // Enrutamiento de subcomandos y redes específicas
  let format: any = "social_post";
  let targetPlatform: any = undefined;
  let topicStartIndex = 1;

  if (subCmd === "post") {
    const nextArg = (parts[1] || "").toLowerCase();
    if (nextArg === "linkedin" || nextArg === "x" || nextArg === "twitter" || nextArg === "telegram") {
      targetPlatform = nextArg === "twitter" ? "x" : nextArg;
      topicStartIndex = 2;
    }
  } else if (subCmd === "video" || subCmd === "youtube") {
    format = "youtube_long";
    if (subCmd === "video" && (parts[1] || "").toLowerCase() === "youtube") {
      topicStartIndex = 2;
    }
  } else if (subCmd === "short" || subCmd === "shorts") {
    format = "youtube_short";
    if ((parts[1] || "").toLowerCase() === "tiktok") {
      format = "tiktok";
      topicStartIndex = 2;
    }
  } else if (subCmd === "tiktok") {
    format = "tiktok";
  } else if (subCmd === "whatsapp" || subCmd === "wa") {
    format = "whatsapp_video";
    targetPlatform = "whatsapp";
  } else if (subCmd === "linkedin") {
    format = "social_post";
    targetPlatform = "linkedin";
  } else if (subCmd === "x" || subCmd === "twitter") {
    format = "social_post";
    targetPlatform = "x";
  }

  const topic = parts.slice(topicStartIndex).join(" ").trim();

  if (!topic) {
    return ctx.reply("⚠️ Por favor indica el tema después del subcomando. Ejemplo: `/marketing post linkedin mi tema` o `/marketing video 30 escenas de fe`", { parse_mode: "Markdown" });
  }

  if (/^(mi\s+negocio|mi\s+empresa|anuncio|promocion|promoci[oó]n)$/i.test(topic)) {
    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const { agentProfilesService } = await import("./services/agentProfiles.js");
    await brandDriveAssets.ensureBrandDriveStructure(userId);
    if (!brandDriveAssets.isMarketingConfigured(userId)) {
      const kb = new InlineKeyboard().text("✨ Configurar Mi Negocio (3 pasos)", "mkt_onb_start");
      if (agentProfilesService.isAdminUser(userId)) {
        kb.row().text("🚀 Cargar Preset Silvania AI", "mkt_onb_preset_silvania");
      }
      return ctx.reply(
        `🎨 *Tu ficha \`silvania/marketing/marca_y_reglas.md\` está en blanco.*\nPara no inventar otra marca, dime qué negocio impulsas o pulsa abajo para redactarlo contigo paso a paso.`,
        { parse_mode: "Markdown", reply_markup: kb }
      );
    }
  }

  const platformBadge = targetPlatform ? ` [${targetPlatform.toUpperCase()}]` : "";
  await ctx.reply(`🧠 *Silvania Marketing Studio en marcha...*\nInvestigando y preparando propuesta${platformBadge} para:\n_${topic}_...`, { parse_mode: "Markdown" });

  // Ejecutar en segundo plano para responder 200 OK inmediato a Telegram y evitar reintentos del webhook tras 60s
  void (async () => {
    try {
      const { marketingManager } = await import("./marketing/manager.js");
      const draft = await marketingManager.createAndReviewDraft(topic, format, userId, bot, { targetPlatform });
      if (draft && draft.videoPath) {
        const realDurStr = draft.realDurationSeconds
          ? `${Math.floor(draft.realDurationSeconds / 60)}:${Math.round(draft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(draft.realDurationSeconds % 60)}`
          : `${Math.round(draft.videoScript?.totalEstimatedDurationSeconds || 60)}s`;
        const scenesInScript = draft.videoScript?.scenes.length || draft.sceneImageCount || 1;
        const net = draft.networkImageCount ?? (draft.distinctImageCount || 0);
        const loc = draft.localFallbackImageCount ?? 0;
        const imgBreakdown = net > 0 && loc > 0 ? `${net} red, ${loc} slides corporativos` : net > 0 ? `${net} red` : loc > 0 ? `${loc} slides corporativos` : `${draft.distinctImageCount || 0} imágenes`;
        await ctx.api.sendMessage(
          userId,
          `🎬 *Vídeo MP4 generado:* MP4 ${realDurStr} (audio real) · ${scenesInScript} escenas (${imgBreakdown}).\nRevisa el resultado interactivo arriba con los controles HITL de aprobación.`,
          { parse_mode: "Markdown" }
        );
      }
    } catch (err: any) {
      console.error("❌ Error en Marketing Studio:", err);
      await ctx.api.sendMessage(userId, `❌ Error generando el borrador de marketing: ${String(err?.message || err).slice(0, 500)}`).catch(() => {});
    }
  })();
});

// ─── CAMBIO RÁPIDO DE VOZ EN LENGUAJE NATURAL (Álvaro / Lucía) ───
async function handleVoiceChangeIntent(userId: number, rawText: string, ctx: any): Promise<boolean> {
  const norm = rawText.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  
  const isLucia = norm.includes("voz de lucia") || norm.includes("voz femenina") || 
                  norm.includes("cambia a voz de mujer") || norm.includes("pon la voz de lucia") ||
                  norm.includes("con la voz de lucia") || norm.includes("quiero la voz de lucia") ||
                  norm.includes("pon a lucia") || norm.includes("voz lucia");
                  
  const isAlvaro = norm.includes("voz de alvaro") || norm.includes("voz masculina") || 
                   norm.includes("cambia a voz de hombre") || norm.includes("pon la voz de alvaro") ||
                   norm.includes("con la voz de alvaro") || norm.includes("quiero la voz de alvaro") ||
                   norm.includes("pon a alvaro") || norm.includes("voz alvaro");

  if (isLucia) {
    await dbService.setUserVoice(userId, "Lucia");
    const ack = "👩 He cambiado mi voz a Lucía. A partir de ahora te responderé con mi voz femenina.";
    await ctx.reply(ack);
    let audios: string[] = [];
    try {
      audios = await voiceService.textToSpeech(ack, userId, "Lucia");
      if (audios && audios[0]) await ctx.replyWithVoice(new InputFile(audios[0]));
    } catch {} finally {
      for (const fp of audios) {
        try { if (fp && fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
      }
    }
    return true;
  }

  if (isAlvaro) {
    await dbService.setUserVoice(userId, "Alvaro");
    const ack = "👨 He cambiado mi voz a Álvaro. A partir de ahora te responderé con mi voz masculina.";
    await ctx.reply(ack);
    let audios: string[] = [];
    try {
      audios = await voiceService.textToSpeech(ack, userId, "Alvaro");
      if (audios && audios[0]) await ctx.replyWithVoice(new InputFile(audios[0]));
    } catch {} finally {
      for (const fp of audios) {
        try { if (fp && fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
      }
    }
    return true;
  }

  return false;
}

// ─── ONBOARDING ESCALONADO ACTIVO POR VOZ O TEXTO ───
async function handleActiveOnboardingReply(userId: number, rawText: string, ctx: any): Promise<boolean> {
  const { agentProfilesService } = await import("./services/agentProfiles.js");
  const session = agentProfilesService.getActiveOnboarding(userId);
  if (!session || rawText.trim().startsWith("/")) return false;

  if (session.agent === "setter" && !isMetricsAdminUser(userId)) {
    const caps = await resolveUserCapabilities(userId);
    if (!caps.modules.setter && !hasExternalChannelsAccess(caps)) {
      agentProfilesService.cancelOnboarding(userId);
      await replyChannelPaywall(ctx, userId, "Silvania Setter IA (/setter)");
      return true;
    }
  }

  const res = await agentProfilesService.handleOnboardingStep(userId, rawText);
  if (!res.handled) return false;

  if (res.replyText) {
    const kb = res.confirmButtonPrefix
      ? new InlineKeyboard()
          .text("✅ Confirmar y Guardar en Drive", res.confirmButtonPrefix)
          .text("❌ Cancelar", "onb_cancel")
      : undefined;
    await ctx.reply(res.replyText, { parse_mode: "Markdown", ...(kb ? { reply_markup: kb } : {}) });
  }
  return true;
}

// Manejador de mensajes de texto
bot.on("message:text", async (ctx) => {
  const userId = ctx.from.id;
  const rawText = ctx.message.text;
  const trimmedCmd = rawText.trim();

  // Garantía dura pre-LLM: nunca delegar /metricas, /métricas o /help al agente
  const metricasFallback = trimmedCmd.match(/^\/(?:m[eé]tricas|metrics|stats)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (metricasFallback) {
    await handleMetricasCommand(ctx, metricasFallback[1] || "");
    return;
  }
  if (/^\/(?:help|ayuda)(?:@[a-z0-9_]+)?$/i.test(trimmedCmd)) {
    await handleHelpCommand(ctx);
    return;
  }
  const tareaFallback = trimmedCmd.match(/^\/tarea(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (tareaFallback) {
    await handleTareaCommand(ctx, tareaFallback[1] || "");
    return;
  }
  const tareasFallback = trimmedCmd.match(/^\/(?:tareas|tasks)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (tareasFallback) {
    await handleTareasCommand(ctx, tareasFallback[1] || "");
    return;
  }
  const whatsappFallback = trimmedCmd.match(/^\/(?:whatsap{1,2}|conectar_whatsapp)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (whatsappFallback) {
    await handleWhatsAppCommand(ctx, whatsappFallback[1] || "");
    return;
  }
  if (/^\/(?:widget|script|embed)(?:@[a-z0-9_]+)?$/i.test(trimmedCmd)) {
    await handleWidgetCommand(ctx);
    return;
  }
  const planFallback = trimmedCmd.match(/^\/(?:plan|planes|suscripcion)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (planFallback) {
    await handlePlanCommand(ctx, planFallback[1] || "");
    return;
  }
  const setterFallback = trimmedCmd.match(/^\/(?:setter|prospecting|leads)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (setterFallback) {
    const rawSetterArgs = (setterFallback[1] || "").trim();
    const firstSetterArg = (rawSetterArgs.split(/\s+/)[0] || "").toLowerCase();
    if (!rawSetterArgs || KNOWN_SETTER_SUBCOMMANDS.has(firstSetterArg)) {
      await handleSetterCommand(ctx, rawSetterArgs);
      return;
    }
  }

  const text = correctTranscription(rawText);

  // Escaneo de seguridad del texto ingresado
  const threat = checkMaliciousPattern(text);
  if (threat) {
    const warning = await handleSecurityAlert(userId, ctx.from.username || "Usuario de Telegram", threat);
    return await ctx.reply(warning);
  }

  // Interceptar la primera interacción (cuando el historial está vacío) para usuarios nuevos
  try {
    const hasLocal = dbService.hasLocalHistory(userId);
    if (!hasLocal) {
      const history = await dbService.getHistory(userId);
      if (false && history.length === 0 && !text.startsWith("/")) { // Desactivado: delegar primer mensaje a runAgent sin re-pitch de /start
        const welcome = `¡Hola! Soy Silvania CoreAgent, tu asistente ejecutivo integrado con Google Workspace.\n` +
          `Puedo ayudarte a gestionar tu agenda de Calendar, hojas de cálculo en Sheets, tus archivos en Drive y coordinar tareas ejecutivas con herramientas reales.\n\n` +
          `¿En qué te puedo ayudar hoy?`;

        await dbService.addMessage(userId, "user", text);
        await dbService.addMessage(userId, "assistant", welcome);
        return await ctx.reply(welcome);
      }
    }
  } catch (err: any) {
    console.error("❌ Error interceptando primera interacción de usuario:", err.message);
  }

  // Interceptar cortesías cortas de forma programática ha sido desactivado para permitir el ruteo de gpt-4o-mini dinámico.
  /*
  try {
    const isAwaiting = await dbService.isAwaitingSearchResponse(userId).catch(() => false);
    if (!isAwaiting) {
      const courtesyReply = checkCourtesyGreeting(text);
      if (courtesyReply) {
        await dbService.addMessage(userId, "user", text);
        await dbService.addMessage(userId, "assistant", courtesyReply);
        return await ctx.reply(courtesyReply);
      }
    }
  } catch (err: any) {
    console.error("❌ Error interceptando cortesía de usuario:", err.message);
  }
  */

  const textLower = text.toLowerCase();
  
  // ─── LECTURA DIRECTA EN AUDIO DE LA RESPUESTA ANTERIOR ("léeme esto", "dame la respuesta hablada") ───
  if (parseReadAloudPreviousMessageIntent(text).matched) {
    await handleTelegramReadAloudTurn(userId, text, {
      sendTextReply: async (_uid, txt) => {
        await safeReply(ctx, txt);
      },
    });
    return;
  }

  // ─── CONTROL DE MUTE / SILENCIADO DE VOZ ───
  const muteKeywords = ["para voz", "para de hablar", "no hables", "desactiva voz", "modo silencio", "cállate", "callate", "silencio", "mutear"];
  const unmuteKeywords = ["activa voz", "activa la voz", "habla", "vuelve a hablar", "desmutea", "con voz", "escucha"];

  const wantsMute = muteKeywords.some(keyword => textLower.includes(keyword));
  const wantsUnmute = unmuteKeywords.some(keyword => textLower.includes(keyword));

  if (wantsMute) {
    await dbService.setMuteVoice(userId, true);
    return await ctx.reply("🔇 **Modo Silencioso Activado**\n\nDe acuerdo, he desactivado mi voz. A partir de ahora te responderé únicamente por texto.\n\n_Si deseas que vuelva a hablarte, dímelo escribiendo 'activa la voz' o pidiéndome que hable._");
  }

  if (wantsUnmute) {
    const isMuted = await dbService.getMuteVoice(userId);
    if (isMuted) {
      await dbService.setMuteVoice(userId, false);
      const ackText = "🔊 ¡Modo de voz activado de nuevo! A partir de ahora te responderé con notas de voz cuando lo solicites.";
      await ctx.reply(ackText);
      await sendTelegramVoiceChunks(userId, ackText);
      return;
    }
  }

  // ─── ONBOARDING ESCALONADO ACTIVO (CoreAgent / Marketing / Setter) ───
  if (await handleActiveOnboardingReply(userId, text, ctx)) {
    return;
  }

  // ─── CAMBIO RÁPIDO DE VOZ EN LENGUAJE NATURAL (Álvaro / Lucía) ───
  if (await handleVoiceChangeIntent(userId, text, ctx)) {
    return;
  }

  // ─── CONTROL EN LENGUAJE NATURAL DE TAREAS PROACTIVAS Y "OK" DE LECTURA ───
  const isAwaitingBg = await dbService.isAwaitingSearchResponse(userId).catch(() => false);
  const bgCtrlRes = await handleOwnerBackgroundControlMessage(
    {
      userId,
      text,
      channel: "telegram",
      hasOpenPendingQuestion: Boolean(isAwaitingBg),
    },
    buildBackgroundTaskDeps()
  );
  if (bgCtrlRes.handled && bgCtrlRes.replyText) {
    if (bgCtrlRes.inlineKeyboard && bgCtrlRes.inlineKeyboard.length > 0) {
      await safeSendMessageWithResult(bot, userId, bgCtrlRes.replyText, { inlineKeyboard: bgCtrlRes.inlineKeyboard });
    } else {
      await safeReply(ctx, bgCtrlRes.replyText);
    }
    return;
  }

  // ─── PROSPECCIÓN ACTIVA EN LINKEDIN VÍA UNIPILE (ADMIN HITL) ───
  const adminIds = config.marketing?.adminIds || [1572946817];
  const isGmailOrOtherTask = /\b(gmail|correo|correos|email|emails|hilo|hilos|bandeja|no\s+uses\s+setter|no\s+utilices\s+(?:el\s+)?setter|sin\s+setter)\b/i.test(text);
  const wantsLinkedInProspecting =
    text.length <= 180 &&
    !isGmailOrOtherTask &&
    /\ben\s+linkedin\b/i.test(text) &&
    /\b(busca|b[uú]scame|encuentra|prospectos|leads)\b/i.test(text);
  if (adminIds.includes(userId) && wantsLinkedInProspecting) {
    const cleanedQuery = text
      .replace(/^(por favor|oye|silvania|coreagent)[,\s]*/i, "")
      .replace(/\b(b[uú]scame|busca|encuentra|invita)\b\s*(leads|prospectos|contactos|personas|perfiles|a)?\s*(en\s*linkedin|linkedin)?\s*(de|sobre|para)?\s*/gi, "")
      .replace(/\s*(en\s*linkedin|con\s*invitaci[oó]n|para\s*invitarlos|y\s*m[aá]ndales.*|y\s*inv[ií]talos.*)$/gi, "")
      .trim();
    if (cleanedQuery.length >= 3) {
      const { leadSetter } = await import("./services/leadSetter.js");
      await leadSetter.searchAndPresentProspects(bot, userId, cleanedQuery, 5);
      return;
    }
  }

  // Notificar que está pensando sin bloquear si Telegram da timeout en sendChatAction
  const stopTyping = startTypingIndicator(ctx);

  try {
    // Asegurar bootstrap idempotente en el primer uso con Google vinculado (si aún no existe en disco)
    const negocioMarker = path.join(process.cwd(), "data", `user_${userId}`, "negocio", "perfil_negocio.md");
    if (!fs.existsSync(negocioMarker)) {
      const tok = await dbService.getUserToken(userId);
      if (tok && tok.refresh_token) {
        const { userWorkspaceProfile } = await import("./services/userWorkspaceProfile.js");
        await userWorkspaceProfile.bootstrapUserWorkspace(userId).catch(() => {});
      }
    }

    const response = await runAgent(userId, text);
    stopTyping();
    
    // Enviar respuesta de texto
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);

    // OPCIONAL: Enviar también audio (TTS) si se solicita o hay palabras clave y el bot no está silenciado
    const explicitVoiceKeywords = [
      "hablada", "hablado", "nota de audio", "nota de voz", "en audio", "por audio",
      "respuesta hablada", "con voz", "en voz alta", "en voz", "por voz",
      "léeme", "leeme", "léela", "leela", "léelo", "leelo", "reprodúcelo", "reproducilo",
      "dilo", "dímelo hablado", "lee esto", "léeme esto", "leeme esto"
    ];
    const genericVoiceKeywords = [
      "habla", "di ", "di,", "reproduce", "voz", "audio",
      "escucha", "pronuncia", "lee ", "lee,", "lee\n", "lee la"
    ];
    const explicitVoiceRequested = explicitVoiceKeywords.some(keyword => textLower.includes(keyword));
    const shouldSendVoice =
      explicitVoiceRequested ||
      genericVoiceKeywords.some(keyword => textLower.includes(keyword)) ||
      textLower === "lee" ||
      textLower === "léeme" ||
      textLower === "leeme";

    const isMuted = await dbService.getMuteVoice(userId);
    if (explicitVoiceRequested && isMuted) {
      await dbService.setMuteVoice(userId, false).catch(() => {});
    }
    if (shouldSendVoice && (!isMuted || explicitVoiceRequested)) {
      if (explicitVoiceRequested || !isProspectionOrTableResponse(response)) {
        const voiceSendRes = await sendTelegramVoiceChunks(userId, response, {
          forceSummaryOnTable: explicitVoiceRequested,
        });
        if (!voiceSendRes.ok && explicitVoiceRequested) {
          await ctx.reply(
            `⚠️ No pude generar ni enviar la nota de audio (${voiceSendRes.error || "TTS no disponible"}). Arriba tienes la respuesta completa por escrito.`
          ).catch(() => {});
        }
      }
    }
  } catch (error: any) {
    stopTyping();
    console.error("Error procesando mensaje:", error);
    await ctx.reply(formatAgentFailureReply(error, "texto", userId)).catch(() => {});
  } finally {
    stopTyping();
  }
});

function startTypingIndicator(ctx: any, safetyMs?: number): () => void {
  ctx.replyWithChatAction("typing").catch(() => {});
  const typingInterval = setInterval(() => {
    ctx.replyWithChatAction("typing").catch(() => {});
  }, 4000);
  const safetyTimeout = safetyMs
    ? setTimeout(() => {
        clearInterval(typingInterval);
      }, safetyMs)
    : null;
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    clearInterval(typingInterval);
    if (safetyTimeout) clearTimeout(safetyTimeout);
  };
}

function formatAgentFailureReply(
  error: any,
  channelKind: "texto" | "voz" | "video" | "videonota",
  userId: number
): string {
  const errMsg = String(error?.message || error?.description || "");
  const isTelegramTimeout = channelKind === "voz" && (errMsg.includes("504") || /Timeout/i.test(errMsg));
  if (isTelegramTimeout) {
    return "❌ Los servidores de Telegram tardaron demasiado en entregar el mensaje de voz (504 Timeout). Por favor, prueba a enviarlo de nuevo.";
  }

  const adminIds = new Set<number>([
    ...(config.marketing?.adminIds || []),
    ...(config.telegram?.allowedUsers?.slice(0, 1) || []),
    1572946817,
  ]);
  const isAdmin = adminIds.has(userId);
  const isCreditsError = Boolean(error?.creditExhausted) || /OPENROUTER_CREDITS_EXHAUSTED|insufficient credits|\b402\b/i.test(errMsg);
  const isSizeOrRateLimit = Boolean(error?.isPayloadOrRateLimit) || /\b413\b|rate_limit_exceeded|request too large/i.test(errMsg);

  if (isCreditsError) {
    return isAdmin
      ? "💳 El proveedor principal (OpenRouter) se quedó sin créditos suficientes y el respaldo temporal no pudo completar esta petición. Recarga saldo en OpenRouter o usa /clear si vienes de pegar un texto enorme."
      : "⏳ El servicio de IA está momentáneamente saturado. Por favor, inténtalo de nuevo en unos segundos.";
  }

  if (isSizeOrRateLimit) {
    return "⚠️ Tu historial reciente o el texto enviado supera temporalmente el límite de tamaño del modelo de respaldo. Envía mensajes más cortos o ejecuta `/clear` para reiniciar la conversación (no borra tu Google Workspace) y reinténtalo.";
  }

  if (channelKind === "voz") return "❌ No pude procesar tu mensaje de voz en este momento. Inténtalo de nuevo.";
  if (channelKind === "video") return "❌ No pude transcribir o procesar el audio del video.";
  if (channelKind === "videonota") return "❌ No pude transcribir o procesar tu videonota.";
  return "❌ Ups, ocurrió un error en mi matriz de pensamiento.";
}

async function handleTelegramMarketingImageUpload(
  ctx: any,
  userId: number,
  telegramFileId: string,
  caption: string,
  originalExt: string = ".jpg"
): Promise<void> {
  const caps = await resolveUserCapabilities(userId);
  if (!caps.modules.marketing) {
    await ctx.reply("❌ No tienes permisos para subir activos de marca a Silvania Marketing Studio en tu plan actual.");
    return;
  }
  const lowerCap = caption.toLowerCase();
  const safeExt = /\.(png|jpe?g|webp|gif|svg)$/i.test(originalExt) ? originalExt.toLowerCase() : ".jpg";
  await ctx.reply("📤 Subiendo imagen a tu carpeta de marca en Google Drive...");
  let tmpPhotoPath = "";
  try {
    const file = await ctx.api.getFile(telegramFileId);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const resp = await fetch(fileUrl);
    const buf = Buffer.from(await resp.arrayBuffer());
    const fsMod = await import("fs");
    const pathMod = await import("path");
    tmpPhotoPath = pathMod.default.resolve(process.cwd(), `temp_media/tg_brand_${userId}_${Date.now()}${safeExt}`);
    fsMod.default.mkdirSync(pathMod.default.dirname(tmpPhotoPath), { recursive: true });
    fsMod.default.writeFileSync(tmpPhotoPath, buf);

    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const { driveMemoryService } = await import("./services/driveMemory.js");
    const folders = await brandDriveAssets.ensureBrandDriveStructure(userId);
    if (!folders) {
      await ctx.reply("⚠️ No pude acceder a tu Google Drive. Verifica `/auth`.");
      return;
    }

    let targetFolderId = folders.bancoVisualFolderId;
    let folderLabel = "banco_visual";
    let fileName = `brand_photo_${Date.now()}${safeExt}`;
    const capProjMatch = caption.match(/\bproyecto:([^\s]+)/i);
    const targetProjName = capProjMatch ? capProjMatch[1].trim() : brandDriveAssets.getActiveProject(userId);

    if (/(01_?inicio|inicio|logo|intro|portada|emblema)/.test(lowerCap)) {
      targetFolderId = folders.inicioFolderId;
      folderLabel = "imagenes_intrinsecas/01_inicio";
      fileName = `logo_inicio${safeExt}`;
    } else if (/(02_?medio|medio|slogan|producto)/.test(lowerCap)) {
      targetFolderId = folders.medioFolderId;
      folderLabel = "imagenes_intrinsecas/02_medio";
      fileName = `placa_medio${safeExt}`;
    } else if (/(03_?cierre|cierre|final|cta)/.test(lowerCap)) {
      targetFolderId = folders.cierreFolderId;
      folderLabel = "imagenes_intrinsecas/03_cierre";
      fileName = `placa_cierre${safeExt}`;
    } else if (targetProjName) {
      const proj = await brandDriveAssets.ensureProjectFolderStructure(userId, targetProjName, Boolean(capProjMatch));
      if (proj) {
        targetFolderId = proj.imagesFolderId;
        folderLabel = `proyectos/${proj.slug}/imagenes`;
      }
    }

    const uploadedId = await driveMemoryService.uploadOrReplace(userId, tmpPhotoPath, fileName, targetFolderId);
    const driveUrl = uploadedId
      ? `https://drive.google.com/file/d/${uploadedId}/view`
      : `https://drive.google.com/drive/folders/${targetFolderId}`;
    await ctx.reply(
      `✅ *Imagen de marca guardada en Drive:*\n` +
      `📁 Carpeta: \`silvania/marketing/${folderLabel}\`\n` +
      `📄 Archivo: \`${fileName}\`\n` +
      `🔗 [Ver en Drive](${driveUrl})\n\n` +
      `_Se detectará automáticamente en tus próximos vídeos (incl. 01_inicio si es logo)._`,
      { parse_mode: "Markdown" }
    );
  } catch (err: any) {
    await ctx.reply(`❌ Error subiendo imagen de marca: ${err.message}`);
  } finally {
    if (tmpPhotoPath) {
      try {
        const fsMod = await import("fs");
        if (fsMod.default.existsSync(tmpPhotoPath)) fsMod.default.unlinkSync(tmpPhotoPath);
      } catch {}
    }
  }
}

// Manejador de fotos
bot.on("message:photo", async (ctx) => {
  const userId = ctx.from.id;
  const photo = ctx.message.photo.pop();
  if (!photo) return;

  const caption = (ctx.message.caption || "").trim();
  if (/^\/marketing\b/i.test(caption)) {
    return await handleTelegramMarketingImageUpload(ctx, userId, photo.file_id, caption, ".jpg");
  }

  const caps = await resolveUserCapabilities(userId);
  if (!hasExecutiveToolsAccess(caps)) {
    return await replyFreeOcrPaywall(ctx, userId, "Visión OCR de imágenes y Drive");
  }

  const burst = registerTelegramImageTurn(userId, ctx.message.media_group_id, photo.file_size);
  if (!burst.allowed) {
    if (burst.shouldNotify && burst.assessment.userMessage) {
      await safeReply(ctx, `⚠️ ${burst.assessment.userMessage}`);
    }
    return;
  }

  const stopTyping = startTypingIndicator(ctx);

  try {
    const file = await ctx.api.getFile(photo.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const originalName = `photo_${Date.now()}.jpg`;

    // Subir la foto automáticamente a Drive, pero pasando saveDescriptionFile = false
    const { descriptiveName, description, fileId, capacityAssessment } = await userContextStore.run({ userId }, () =>
      fileManager.processAndUpload(userId, fileUrl, originalName, true, undefined, false)
    );
    stopTyping();

    if (capacityAssessment && !capacityAssessment.allowVisionOrLlm) {
      await safeReply(ctx, `⚠️ ${capacityAssessment.userMessage || description}`);
      return;
    }
    
    const fileLink = generateDriveLink(fileId, false);
    const batchNotice = burst.assessment.userMessage ? `\nControl de capacidad: ${burst.assessment.userMessage}` : "";
    const agentContext = `El usuario ha enviado una imagen que ya he subido automáticamente a su Google Drive como "${descriptiveName}" (ID: ${fileId || "no disponible"}).
    Enlace de visualización directa: ${fileLink}
    
    Descripción visual de lo que hay en la imagen: "${description}".${caption ? `\nInstrucción adjunta del usuario: "${caption}".` : ""}${batchNotice}
    
    Por favor, informa al usuario que has guardado el archivo en su Google Drive (dándole el enlace directo de apertura), describe la imagen en pantalla y, si incluyó una instrucción (como replicar una factura o tabla en Google Sheets), ejecútala directamente; si no pidió acción concreta, pregúntale qué desea hacer a continuación.
    
    REGLA: NO guardes la descripción en un archivo de texto en Drive ni crees ningún documento de descripción a menos que el usuario te lo pida explícitamente.`;

    const response = await runAgent(userId, agentContext);
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);
  } catch (error) {
    console.error("Error procesando foto:", formatSafeErrorForLog(error));
    await ctx.reply("❌ No pude procesar o subir la imagen.");
  } finally {
    stopTyping();
  }
});

// Manejador de documentos
bot.on("message:document", async (ctx) => {
  const userId = ctx.from.id;
  const doc = ctx.message.document;
  
  // Escaneo de seguridad del nombre de archivo
  const docNameThreat = checkMaliciousFilename(doc.file_name || "");
  if (docNameThreat) {
    const warning = await handleSecurityAlert(userId, ctx.from.username || "Usuario de Telegram", docNameThreat);
    return await ctx.reply(warning);
  }

  // Permitir subir imágenes sin comprimir (PNG transparente, JPG, WEBP) para Marketing Studio con /marketing
  const docCaption = (ctx.message.caption || "").trim();
  const docName = doc.file_name || "";
  const docMime = String(doc.mime_type || "").toLowerCase();
  const docSizeBytes = Number(doc.file_size || 0);
  const isImageDoc = docMime.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg)$/i.test(docName);
  const isVideoDoc = docMime.startsWith("video/") || /\.(mp4|mov|m4v|webm)$/i.test(docName);
  const isPdfDoc = docMime === "application/pdf" || /\.pdf$/i.test(docName);
  if (/^\/marketing\b/i.test(docCaption) && isImageDoc) {
    const extMatch = docName.match(/\.(png|jpe?g|webp|gif|svg)$/i);
    const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : (docMime.includes("png") ? ".png" : ".jpg");
    return await handleTelegramMarketingImageUpload(ctx, userId, doc.file_id, docCaption, ext);
  }
  if (isVideoDoc && /^\/(?:marketing|marketin|marketingstudio)\b/i.test(docCaption)) {
    const handled = await handleTelegramMarketingVideoUpload(
      ctx,
      userId,
      {
        fileId: doc.file_id,
        fileSize: docSizeBytes,
        fileName: docName,
      },
      docCaption
    );
    if (handled) return;
  }

  const caps = await resolveUserCapabilities(userId);
  if (!hasExecutiveToolsAccess(caps)) {
    return await replyFreeOcrPaywall(ctx, userId, "Lectura OCR de documentos/PDF y Drive");
  }

  if (isImageDoc) {
    const imgBurst = registerTelegramImageTurn(userId, ctx.message.media_group_id, docSizeBytes);
    if (!imgBurst.allowed) {
      if (imgBurst.shouldNotify && imgBurst.assessment.userMessage) {
        await safeReply(ctx, `⚠️ ${imgBurst.assessment.userMessage}`);
      }
      return;
    }
  } else {
    const preDocCheck = classifyWorkload({
      kind: isPdfDoc ? "pdf" : "document",
      fileName: docName || "documento",
      fileSizeBytes: docSizeBytes,
      userText: docCaption,
    });
    if (!preDocCheck.allowVisionOrLlm) {
      await safeReply(ctx, `⚠️ ${preDocCheck.userMessage}`);
      return;
    }
  }

  const stopTyping = startTypingIndicator(ctx);

  try {
    const file = await ctx.api.getFile(doc.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const originalName = doc.file_name || `doc_${Date.now()}`;

    const { descriptiveName, description, fileId, descriptionFileId, capacityAssessment } = await userContextStore.run({ userId }, () =>
      fileManager.processAndUpload(userId, fileUrl, originalName, false)
    );
    stopTyping();

    if (capacityAssessment && !capacityAssessment.allowVisionOrLlm && !docCaption) {
      const fileLink = fileId ? `\n🔗 [Abrir archivo en Drive](${generateDriveLink(fileId, false)})` : "";
      await safeReply(ctx, `⚠️ ${capacityAssessment.userMessage || description}${fileLink}`);
      dispatchProactiveBusinessEvent(
        {
          userId,
          eventType: "document_received",
          entityId: String(fileId || originalName),
          title: `Documento grande guardado pendiente de revisión: ${descriptiveName}`,
          details: `Subido a tu Drive (${fileId ? generateDriveLink(fileId, false) : descriptiveName}). Dime qué secciones quieres extraer cuando quieras revisarlo.`,
        },
        buildBackgroundTaskDeps()
      ).catch(() => {});
      return;
    }
    
    const descFileLink = descriptionFileId ? generateDriveLink(descriptionFileId, false) : "";
    const capacityLine = capacityAssessment?.userMessage
      ? `\nEstado de capacidad detectado: "${capacityAssessment.userMessage}".`
      : "";
    const agentContext = `He subido un documento llamado "${descriptiveName}" (ID: ${fileId || "no disponible"}). Descripción: ${description}. 
    ${descriptionFileId ? `Se ha generado una nota persistente (ID: ${descriptionFileId}, Enlace: ${descFileLink}).` : ""}${docCaption ? `\nInstrucción adicional adjunta del usuario: "${docCaption}".` : ""}${capacityLine}
    Infórmale al usuario (incluyendo cualquier aviso de capacidad si aplica) y pregúntale qué quiere hacer con él (o ejecuta directamente su instrucción adjunta si está dentro de los límites).`;
    
    const response = await runAgent(userId, agentContext);
    
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);
  } catch (error) {
    console.error("Error procesando documento:", formatSafeErrorForLog(error));
    await ctx.reply("❌ No pude procesar o subir el documento.");
  } finally {
    stopTyping();
  }
});


// Manejador de voz
bot.on("message:voice", async (ctx) => {
  const userId = ctx.from.id;
  const stopTyping = startTypingIndicator(ctx, 90000);

  try {
    const file = await ctx.api.getFile(ctx.message.voice.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const fileName = `voice_${userId}_${Date.now()}.ogg`;
    // 1. Transcribir
    const rawTranscribedText = await audioService.downloadAndTranscribe(fileUrl, fileName);
    const transcribedText = correctTranscription(rawTranscribedText);
    console.log(`🎙️ Nota de voz recibida actor=${formatSafeUserAlias(userId)} chars=${rawTranscribedText.length}`);
    
    // Escaneo de seguridad del audio transcrito
    const voiceThreat = checkMaliciousPattern(transcribedText);
    if (voiceThreat) {
      stopTyping();
      const warning = await handleSecurityAlert(userId, ctx.from.username || "Usuario de Telegram", `Transcripción de voz: "${transcribedText}" (${voiceThreat})`);
      return await ctx.reply(warning);
    }

    await ctx.reply(`🎙️ _Escuché:_ "${escapeMarkdown(transcribedText)}"`, { parse_mode: "Markdown" });

    // Onboarding escalonado activo por voz
    if (await handleActiveOnboardingReply(userId, transcribedText, ctx)) {
      stopTyping();
      return;
    }

    // Intención de cambio de voz detectada en nota de voz
    if (await handleVoiceChangeIntent(userId, transcribedText, ctx)) {
      stopTyping();
      return;
    }

    // Verificar cortesía rápido desactivado para permitir ruteo dinámico.
    /*
    const isAwaiting = await dbService.isAwaitingSearchResponse(userId).catch(() => false);
    if (!isAwaiting) {
      const courtesyReply = checkCourtesyGreeting(transcribedText);
      if (courtesyReply) {
        stopTyping();
        await dbService.addMessage(userId, "user", transcribedText);
        await dbService.addMessage(userId, "assistant", courtesyReply);
        await ctx.reply(courtesyReply);
        const isMuted = await dbService.getMuteVoice(userId);
        if (!isMuted) {
          const audioPaths = await voiceService.textToSpeech(courtesyReply, userId);
          if (audioPaths && audioPaths.length > 0) {
            for (const audioPath of audioPaths) {
              await ctx.replyWithVoice(new InputFile(audioPath));
            }
          }
        }
        return;
      }
    }
    */

    // 2. Procesar con el agente (marcando origen de nota de voz para validar correos escritos)
    const response = await runAgent(userId, transcribedText, { inboundWasAudio: true });
    stopTyping();
    
    // 3. Responder con texto
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);

    // 4. Responder con voz (TTS) - Siempre en respuesta a un audio (si no está silenciado ni es prospección/tabla)
    const isMuted = await dbService.getMuteVoice(userId);
    if (!isMuted && !isProspectionOrTableResponse(response)) {
      const voiceOut = await sendTelegramVoiceChunks(userId, response);
      if (!voiceOut.ok) {
        console.warn(`⚠️ [Voice] No se pudo enviar respuesta en audio actor=${formatSafeUserAlias(userId)}: ${voiceOut.error || "tts"}`);
      }
    }
  } catch (error: any) {
    console.error("Error procesando audio:", formatSafeErrorForLog(error));
    await ctx.reply(formatAgentFailureReply(error, "voz", userId)).catch(() => {});
  } finally {
    stopTyping();
  }
});

// Manejador de videonotas (mensajes de video redondos)
bot.on("message:video_note", async (ctx) => {
  const userId = ctx.from.id;
  const stopTyping = startTypingIndicator(ctx);

  try {
    const file = await ctx.api.getFile(ctx.message.video_note.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const fileName = `videonote_${userId}_${Date.now()}.mp4`;

    // 1. Descargar y transcribir
    const rawTranscribedText = await audioService.downloadAndTranscribe(fileUrl, fileName);
    const transcribedText = correctTranscription(rawTranscribedText);
    console.log(`📹 Videonota recibida actor=${formatSafeUserAlias(userId)} chars=${rawTranscribedText.length}`);

    // Escaneo de seguridad del texto
    const threat = checkMaliciousPattern(transcribedText);
    if (threat) {
      stopTyping();
      const warning = await handleSecurityAlert(userId, ctx.from.username || "Usuario de Telegram", `Transcripción de videonota: "${transcribedText}" (${threat})`);
      return await ctx.reply(warning);
    }

    await ctx.reply(`📹 _Videonota transcrita:_ "${escapeMarkdown(transcribedText)}"`, { parse_mode: "Markdown" });

    // Verificar cortesía rápido
    const isAwaiting = await dbService.isAwaitingSearchResponse(userId).catch(() => false);
    if (!isAwaiting) {
      const courtesyReply = checkCourtesyGreeting(transcribedText);
      if (courtesyReply) {
        stopTyping();
        await dbService.addMessage(userId, "user", transcribedText);
        await dbService.addMessage(userId, "assistant", courtesyReply);
        await ctx.reply(courtesyReply);
        const isMuted = await dbService.getMuteVoice(userId);
        if (!isMuted) {
          await sendTelegramVoiceChunks(userId, courtesyReply);
        }
        return;
      }
    }

    // 2. Procesar con el agente (marcando origen de nota de voz para validar correos escritos)
    const response = await runAgent(userId, transcribedText, { inboundWasAudio: true });
    stopTyping();

    // 3. Responder con texto
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);

    // 4. Responder con voz si no está silenciado ni es prospección/tabla
    const isMuted = await dbService.getMuteVoice(userId);
    if (!isMuted && !isProspectionOrTableResponse(response)) {
      await sendTelegramVoiceChunks(userId, response);
    }
  } catch (error) {
    console.error("Error procesando videonota:", formatSafeErrorForLog(error));
    await ctx.reply(formatAgentFailureReply(error, "videonota", userId)).catch(() => {});
  } finally {
    stopTyping();
  }
});

interface TelegramMarketingVideoMeta {
  fileId: string;
  fileSize?: number;
  fileName?: string;
  width?: number;
  height?: number;
  duration?: number;
}

/**
 * Procesa vídeos MP4/MOV enviados para Marketing Studio (`/marketing publica ...` o subida de clip)
 * tanto si llegan como `message:video` como si Telegram los envía como `message:document`.
 */
async function handleTelegramMarketingVideoUpload(
  ctx: any,
  userId: number,
  videoMeta: TelegramMarketingVideoMeta,
  caption: string
): Promise<boolean> {
  const publishMatch = caption.match(
    /^\/(?:marketing|marketin|marketingstudio)\s+(?:publicar|publica|hitl|redes|enviar)(?:\s+([\s\S]*))?$/i
  );
  const isMarketingCmd = /^\/(?:marketing|marketin|marketingstudio)\b/i.test(caption);
  if (!publishMatch && !isMarketingCmd) {
    return false;
  }

  const caps = await resolveUserCapabilities(userId);
  if (publishMatch) {
    if (!caps.modules.marketing) {
      await ctx.reply("🔒 Silvania Marketing Studio (HITL) requiere el plan Suite Completo o permisos de administrador. Consulta /plan.");
      return true;
    }
    if (videoMeta.fileSize && videoMeta.fileSize > 19.5 * 1024 * 1024) {
      await ctx.reply(
        "⚠️ Este vídeo supera los ~19.5 MB permitidos para descarga directa de Telegram Bot API.\n" +
          "💡 Si lo generaste con CoreAgent (Motion), no hace falta reenviarlo: pídeme en el chat \"envía el último vídeo a Marketing para publicar\"."
      );
      return true;
    }

    const customCopy = (publishMatch[1] || "").trim();
    await ctx.reply("📥 Preparando tu vídeo MP4 y textos en tarjeta HITL de Silvania Marketing Studio...");
    let tempVideoPath = "";
    try {
      const fileInfo = await ctx.api.getFile(videoMeta.fileId);
      if (!fileInfo.file_path) throw new Error("Telegram no devolvió ruta del archivo de vídeo.");
      const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${fileInfo.file_path}`;
      const resp = await axios.get(fileUrl, { responseType: "arraybuffer", timeout: 45000 });
      const tmpDir = path.join(process.cwd(), "temp");
      if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
      tempVideoPath = path.join(tmpDir, `mkt_pub_${userId}_${Date.now()}.mp4`);
      fs.writeFileSync(tempVideoPath, Buffer.from(resp.data));

      const rawName = videoMeta.fileName || "";
      const isVertical =
        videoMeta.height && videoMeta.width
          ? videoMeta.height > videoMeta.width
          : /(?:9x16|9_16|vertical|short|reel|tiktok)/i.test(rawName);

      const { marketingManager } = await import("./marketing/manager.js");
      const res = await marketingManager.createDraftFromExternalVideo({
        userId,
        videoPath: tempVideoPath,
        filename: rawName || `video_${Date.now()}.mp4`,
        customCopy: customCopy || undefined,
        aspectRatio: isVertical ? "9:16" : "16:9",
        durationSeconds: videoMeta.duration,
        bot,
      });
      if (!res.ok) {
        await ctx.reply(`❌ No se pudo preparar el borrador HITL: ${res.error || "error"}`);
      }
    } catch (err: any) {
      const safeErr = formatSafeErrorForLog(err);
      console.error("❌ Error en /marketing publicar (video):", safeErr);
      await ctx.reply(`❌ Error preparando tu vídeo para publicar: ${safeErr}`);
    } finally {
      if (tempVideoPath && fs.existsSync(tempVideoPath)) {
        try { fs.unlinkSync(tempVideoPath); } catch {}
      }
    }
    return true;
  }

  if (!caps.modules.marketing) {
    await ctx.reply("❌ No tienes permisos para subir clips de vídeo a Marketing Studio en tu plan actual.");
    return true;
  }
  if ((videoMeta.fileSize || 0) > 19.5 * 1024 * 1024) {
    await ctx.reply("⚠️ Este vídeo supera el límite de descarga directa de Telegram Bot API (~20 MB). Comprímelo o recórtalo en clips cortos (<20 MB) para guardarlo en `silvania/marketing/`.", { parse_mode: "Markdown" });
    return true;
  }

  await ctx.reply("🎞️ Subiendo clip corto MP4 a tu carpeta de Marketing en Google Drive...");
  let tmpClipPath = "";
  try {
    const file = await ctx.api.getFile(videoMeta.fileId);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const resp = await fetch(fileUrl);
    const buf = Buffer.from(await resp.arrayBuffer());
    const fsMod = await import("fs");
    const pathMod = await import("path");
    tmpClipPath = pathMod.default.resolve(process.cwd(), `temp_media/tg_clip_${userId}_${Date.now()}.mp4`);
    fsMod.default.mkdirSync(pathMod.default.dirname(tmpClipPath), { recursive: true });
    fsMod.default.writeFileSync(tmpClipPath, buf);

    const { brandDriveAssets } = await import("./marketing/services/brandDriveAssets.js");
    const { driveMemoryService } = await import("./services/driveMemory.js");
    const folders = await brandDriveAssets.ensureBrandDriveStructure(userId);
    if (!folders) {
      await ctx.reply("⚠️ No pude acceder a tu Google Drive. Verifica `/auth`.");
      return true;
    }

    const capProjMatch = caption.match(/\bproyecto:([^\s]+)/i);
    const targetProjName = capProjMatch ? capProjMatch[1].trim() : brandDriveAssets.getActiveProject(userId);
    let targetFolderId = folders.clipsCortosFolderId;
    let folderLabel = "clips_cortos";
    let projSlug = "";
    if (targetProjName) {
      const proj = await brandDriveAssets.ensureProjectFolderStructure(userId, targetProjName, Boolean(capProjMatch));
      if (proj) {
        targetFolderId = proj.clipsFolderId;
        folderLabel = `proyectos/${proj.slug}/clips`;
        projSlug = proj.slug;
      }
    }

    const fileName = `clip_${Date.now()}.mp4`;
    const uploadedId = await driveMemoryService.uploadOrReplace(userId, tmpClipPath, fileName, targetFolderId);
    const driveUrl = uploadedId
      ? `https://drive.google.com/file/d/${uploadedId}/view`
      : `https://drive.google.com/drive/folders/${targetFolderId}`;
    const durSec = videoMeta.duration || 0;
    const mountHint = projSlug
      ? `/marketing montar ${projSlug} [tema o guion]`
      : `/marketing montar [proyecto] [tema]`;

    await ctx.reply(
      `✅ *Clip corto MP4 guardado en Drive* (${durSec}s):\n` +
      `📁 Carpeta: \`silvania/marketing/${folderLabel}\`\n` +
      `📄 Archivo: \`${fileName}\`\n` +
      `🔗 [Ver en Drive](${driveUrl})\n\n` +
      `🎬 Cuando tengas tus clips e imágenes subidos, móntalo todo con:\n\`${mountHint}\``,
      { parse_mode: "Markdown" }
    );
  } catch (err: any) {
    await ctx.reply(`❌ Error subiendo clip MP4: ${err.message}`);
  } finally {
    if (tmpClipPath) {
      try {
        const fsMod = await import("fs");
        if (fsMod.default.existsSync(tmpClipPath)) fsMod.default.unlinkSync(tmpClipPath);
      } catch {}
    }
  }
  return true;
}

// Manejador de videos de Telegram (subida de clips MP4 para /marketing o transcripción para CoreAgent)
bot.on("message:video", async (ctx) => {
  const userId = ctx.from.id;
  const caption = (ctx.message.caption || "").trim();
  const videoFile = ctx.message.video;

  const handled = await handleTelegramMarketingVideoUpload(
    ctx,
    userId,
    {
      fileId: videoFile.file_id,
      fileSize: videoFile.file_size,
      fileName: videoFile.file_name,
      width: videoFile.width,
      height: videoFile.height,
      duration: videoFile.duration,
    },
    caption
  );
  if (handled) return;

  const stopTyping = startTypingIndicator(ctx);

  try {
    const file = await ctx.api.getFile(ctx.message.video.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${config.telegram.token}/${file.file_path}`;
    const fileName = `video_${userId}_${Date.now()}.mp4`;

    // 1. Descargar y transcribir
    const rawTranscribedText = await audioService.downloadAndTranscribe(fileUrl, fileName);
    const transcribedText = correctTranscription(rawTranscribedText);
    console.log(`🎥 Video recibido actor=${formatSafeUserAlias(userId)} chars=${rawTranscribedText.length}`);

    // Escaneo de seguridad del texto
    const threat = checkMaliciousPattern(transcribedText);
    if (threat) {
      stopTyping();
      const warning = await handleSecurityAlert(userId, ctx.from.username || "Usuario de Telegram", `Transcripción de video: "${transcribedText}" (${threat})`);
      return await ctx.reply(warning);
    }

    await ctx.reply(`🎥 _Video transcrito:_ "${escapeMarkdown(transcribedText)}"`, { parse_mode: "Markdown" });

    // 2. Procesar con el agente (marcando origen de nota de voz para validar correos escritos)
    const response = await runAgent(userId, transcribedText, { inboundWasAudio: true });
    stopTyping();

    // 3. Responder con texto
    await safeReply(ctx, response);
    await sendPendingGeneratedDocuments(ctx, userId);
  } catch (error) {
    console.error("Error procesando video:", formatSafeErrorForLog(error));
    await ctx.reply(formatAgentFailureReply(error, "video", userId)).catch(() => {});
  } finally {
    stopTyping();
  }
});

// Iniciar bot
if (!IS_HTTP_TEST_MODE) {
  if (!PUBLIC_URL) {
    console.log("🚀 SilvaniaCoreAgent encendido y activo (Long Polling)...");
    bot.start().catch(err => {
        console.error("❌ Error iniciando el bot:", err);
    });
  } else {
    console.log("🚀 SilvaniaCoreAgent encendido y activo (Webhooks)...");
  }
}

// Manejo de apagado gracioso para evitar errores 409 (Conflict)
const stopBot = async () => {
    console.log("🛑 Apagando SilvaniaCoreAgent...");
    stopBackgroundTaskSystem();
    if (!PUBLIC_URL) {
      await bot.stop();
    }
    process.exit(0);
};

process.on("SIGINT", stopBot);
process.on("SIGTERM", stopBot);
