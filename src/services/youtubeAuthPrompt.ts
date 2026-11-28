import { Bot, InlineKeyboard } from "grammy";
import { getYouTubeAuthUrl, YouTubeClientMode } from "./authHelper.js";
import { youtubePublisher } from "../marketing/services/youtubePublisher.js";
import { dbService } from "../database/db.js";

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Envía al administrador el estado actual de OAuth de YouTube, la cuenta Google vinculada (`login_hint`)
 * y el botón/enlace OAuth sin `redirect_uri_mismatch` (usando el cliente web `prod` del proyecto 760882162591
 * que ya tiene autorizado `https://silvania.ai/auth/google/callback`).
 */
export async function sendYouTubeOAuthPrompt(
  bot: Bot,
  userId: number,
  preferredMode: YouTubeClientMode = "prod"
): Promise<void> {
  const [health, linkedEmail] = await Promise.all([
    youtubePublisher.checkAuthHealth(),
    dbService.getUserEmail(userId).catch(() => null),
  ]);

  const primaryMode: YouTubeClientMode = preferredMode;
  const ytUrl =
    getYouTubeAuthUrl(userId, primaryMode, linkedEmail || undefined) ||
    getYouTubeAuthUrl(userId, "beta", linkedEmail || undefined) ||
    getYouTubeAuthUrl(userId, "youtube", linkedEmail || undefined);
  const betaUrl =
    primaryMode !== "beta" ? getYouTubeAuthUrl(userId, "beta", linkedEmail || undefined) : null;

  const kb = new InlineKeyboard();
  if (ytUrl) {
    kb.url(`🔗 Conectar YouTube (${linkedEmail || "@silvania_ai"})`, ytUrl);
  }
  if (betaUrl) {
    kb.row().url("🧪 Alternativa Cliente Beta", betaUrl);
  }

  const linkedEmailLine = linkedEmail
    ? `📧 <b>Cuenta vinculada en el bot:</b> <code>${escapeHtml(linkedEmail)}</code>\n`
    : "";

  if (health.ok) {
    const channelSafe = escapeHtml(health.channelTitle || "@silvania_ai");
    const sourceLabel = health.source === "db" ? "Token Dinámico DB" : "Env Railway";
    const htmlMsg =
      `✅ <b>YouTube OAuth Conectado (${escapeHtml(sourceLabel)})</b>\n\n` +
      `📺 <b>Canal:</b> <code>${channelSafe}</code>\n` +
      linkedEmailLine +
      `🟢 <b>Estado:</b> Token válido y listo para publicar.` +
      (ytUrl ? `\n\nSi deseas reautorizar o cambiar cuenta, copia y abre este enlace en <b>Chrome</b> (o pulsa el botón):\n<code>${escapeHtml(ytUrl)}</code>` : "");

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
    linkedEmailLine.trimEnd(),
    ``,
    `🌐 <b>Importante sobre el navegador (Edge vs Chrome):</b>`,
    `Telegram en Windows abre el botón en tu navegador predeterminado (Edge, donde tienes abierta la cuenta demo <code>silvania.demo.coreagent@gmail.com</code>).`,
    linkedEmail
      ? `✅ Si no ves <code>${escapeHtml(linkedEmail)}</code> en Edge, <b>toca el enlace de abajo para copiarlo y pégalo en Chrome</b> (donde ya tienes iniciada tu sesión de <code>${escapeHtml(linkedEmail)}</code>), o elige <i>"Usar otra cuenta"</i>.`
      : `✅ Copia el enlace y ábrelo en el navegador donde gestiones el canal <code>@silvania_ai</code>.`,
    ``,
  ].filter((l, idx) => !(idx === 4 && !l));

  if (ytUrl) {
    htmlLines.push(`1️⃣ <b>Enlace directo (cópialo en Chrome o pulsa el botón):</b>`);
    htmlLines.push(`<code>${escapeHtml(ytUrl)}</code>`);
    htmlLines.push(``);
  } else {
    htmlLines.push(`⚠️ Faltan credenciales OAuth de Google/YouTube en el servidor.`);
    htmlLines.push(``);
  }

  htmlLines.push(`💡 <i>Si Google muestra aviso de "app no verificada" para youtube.upload, pulsa "Configuración avanzada → Ir a silvania.ai". Si prefieres que no caduque cada 7 días, publica la pantalla OAuth del proyecto 760882162591 a "In Production".</i>`);
  htmlLines.push(``);
  htmlLines.push(`2️⃣ <b>Alternativa OAuth Playground:</b>`);
  htmlLines.push(`<code>/marketing youtube token TU_REFRESH_TOKEN</code>`);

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
        `🎬 Reconexión de YouTube (${health.channelTitle || "@silvania_ai"})\n` +
        (linkedEmail ? `Cuenta vinculada: ${linkedEmail}\n` : "") +
        `Estado: ${health.errorCode || "invalid_grant"}\n\n` +
        `Copia y abre este enlace en Chrome con ${linkedEmail || "tu cuenta"}:\n${ytUrl || ""}`;
      await bot.api.sendMessage(userId, plainText, {
        link_preview_options: { is_disabled: true },
        ...(ytUrl ? { reply_markup: kb } : {}),
      });
    });
}
