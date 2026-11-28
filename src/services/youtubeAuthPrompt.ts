import { Bot, InlineKeyboard } from "grammy";
import { getYouTubeAuthUrl } from "./authHelper.js";
import { youtubePublisher } from "../marketing/services/youtubePublisher.js";

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Envía al administrador el estado actual de OAuth de YouTube, por qué puede fallar
 * (`invalid_grant` / app en modo Testing de 7 días) y las opciones de reconexión inmediata
 * usando HTML escapado + botón URL inline (evita errores de entidades Markdown con `_` en URLs).
 */
export async function sendYouTubeOAuthPrompt(bot: Bot, userId: number): Promise<void> {
  const health = await youtubePublisher.checkAuthHealth();
  const ytUrl = getYouTubeAuthUrl(userId, "youtube");

  const kb = new InlineKeyboard();
  if (ytUrl) {
    kb.url("🔗 Autorizar YouTube (@silvania_ai)", ytUrl);
  }

  if (health.ok) {
    const channelSafe = escapeHtml(health.channelTitle || "@silvania_ai");
    const sourceLabel = health.source === "db" ? "Token Dinámico DB" : "Env Railway";
    const htmlMsg =
      `✅ <b>YouTube OAuth Conectado (${escapeHtml(sourceLabel)})</b>\n\n` +
      `📺 <b>Canal:</b> <code>${channelSafe}</code>\n` +
      `🟢 <b>Estado:</b> Token válido y listo para publicar.` +
      (ytUrl ? `\n\nSi deseas cambiar de canal o reautorizar, pulsa el botón de abajo o copia este enlace:\n<code>${escapeHtml(ytUrl)}</code>` : "");

    await bot.api
      .sendMessage(userId, htmlMsg, {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(ytUrl ? { reply_markup: kb } : {}),
      })
      .catch(async () => {
        await bot.api.sendMessage(
          userId,
          `✅ YouTube conectado (${health.channelTitle || "@silvania_ai"}).` + (ytUrl ? `\n\nReautorizar:\n${ytUrl}` : ""),
          { link_preview_options: { is_disabled: true }, ...(ytUrl ? { reply_markup: kb } : {}) }
        );
      });
    return;
  }

  const channelSafe = escapeHtml(health.channelTitle || "@silvania_ai");
  const codeSafe = escapeHtml(health.errorCode || "invalid_grant");
  const descSafe = escapeHtml(health.errorDescription || "Token expirado o revocado.");

  const htmlLines: string[] = [
    `🎬 <b>Reconexión de YouTube (${channelSafe})</b>`,
    ``,
    `❌ <b>Estado actual:</b> <code>${codeSafe}</code>`,
    `<i>${descSafe}</i>`,
    ``,
    `💡 <b>Por qué pasa esto:</b> En Google Cloud Console, si la pantalla de consentimiento OAuth del proyecto (<code>760882162591</code>) está en modo <i>Testing / Pruebas</i>, Google caduca automáticamente el <code>refresh_token</code> cada <b>7 días</b>. Al pasarla a <i>In Production</i>, deja de caducar semanalmente.`,
    ``,
  ];

  if (ytUrl) {
    htmlLines.push(`1️⃣ <b>Reconectar en 1 clic:</b> Pulsa el botón de abajo o abre este enlace:`);
    htmlLines.push(`<code>${escapeHtml(ytUrl)}</code>`);
    htmlLines.push(``);
    htmlLines.push(
      `<i>(Si Google muestra <code>redirect_uri_mismatch</code>, añade <code>https://silvania.ai/auth/google/callback</code> en URIs de redireccionamiento autorizados de tu cliente YouTube en GCP, o usa el método 2)</i>.`
    );
    htmlLines.push(``);
  } else {
    htmlLines.push(`⚠️ Faltan <code>YOUTUBE_CLIENT_ID</code> o <code>YOUTUBE_CLIENT_SECRET</code> en el servidor.`);
    htmlLines.push(``);
  }

  htmlLines.push(`2️⃣ <b>Método alternativo instantáneo (sin redeploy):</b>`);
  htmlLines.push(`Genera un <code>refresh_token</code> en OAuth Playground (scopes <code>youtube.upload</code>, <code>youtube.force-ssl</code>) con tu Client ID/Secret de YouTube y envíamelo aquí con:`);
  htmlLines.push(`<code>/marketing youtube token TU_REFRESH_TOKEN</code>`);
  htmlLines.push(`<i>(Lo validaré, guardaré en Firestore/SQLite y borraré tu mensaje del chat automáticamente).</i>`);

  const htmlText = htmlLines.join("\n");

  await bot.api
    .sendMessage(userId, htmlText, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(ytUrl ? { reply_markup: kb } : {}),
    })
    .catch(async (htmlErr: any) => {
      console.warn("⚠️ [YouTubeAuthPrompt] Falló envío HTML, usando texto plano:", htmlErr?.message);
      const plainText =
        `🎬 Reconexión de YouTube (${health.channelTitle || "@silvania_ai"})\n\n` +
        `Estado: ${health.errorCode || "invalid_grant"} - ${health.errorDescription || "Token expirado o revocado."}\n\n` +
        (ytUrl ? `1) Abre este enlace:\n${ytUrl}\n\n` : "") +
        `2) O pega un refresh token de OAuth Playground con:\n/marketing youtube token TU_REFRESH_TOKEN`;
      await bot.api.sendMessage(userId, plainText, {
        link_preview_options: { is_disabled: true },
        ...(ytUrl ? { reply_markup: kb } : {}),
      });
    });
}
