import { Bot, InlineKeyboard, InputFile } from "grammy";
import fs from "fs";
import path from "path";
import { MarketingDraft, CampaignPackDraft } from "./types.js";
import { marketingDb } from "./database.js";
import { dbService } from "../database/db.js";
import { config } from "../config/config.js";
import { socialPublisher } from "./services/socialPublisher.js";
import {
  convertMarkdownToTelegramHtml,
  sendTelegramMarkdownSafe,
  stripTelegramMarkdownSafely,
} from "../services/linkFormatter.js";

function formatImageBreakdown(draft: MarketingDraft): string {
  if (draft.imageProvider === "motion-mp4-directo") {
    return "motion 2D";
  }
  const net = draft.networkImageCount ?? (draft.distinctImageCount || 0);
  const loc = draft.localFallbackImageCount ?? 0;
  if (net > 0 && loc > 0) return `${net} red, ${loc} slides corporativos`;
  if (net > 0 && loc === 0) return `${net} imágenes red`;
  if (loc > 0 && net === 0) return `${loc} slides corporativos`;
  return `${draft.distinctImageCount || draft.sceneImageCount || 1} imágenes`;
}

export const telegramReview = {
  /**
   * Envía la tarjeta de revisión interactiva (Human-in-the-Loop) a Telegram con metadatos de coste y multired.
   */
  async sendReviewCard(bot: Bot, draft: MarketingDraft): Promise<void> {
    const keyboard = new InlineKeyboard()
      .text("🚀 Aprobar y Publicar", `mkt_pub_${draft.id}`)
      .text("🔄 Regenerar", `mkt_reg_${draft.id}`)
      .text("❌ Descartar", `mkt_rej_${draft.id}`)
      .row()
      .text("📦 Pack Multirredes (X, LinkedIn, FB, TikTok)", `mkt_pack_${draft.id}`);

    if (draft.format === "youtube_long" || draft.format === "youtube_short" || draft.format === "tiktok" || draft.format === "whatsapp_video") {
      keyboard.text("📜 Ver Guión Detallado", `mkt_scr_${draft.id}`);
    }
    if (draft.format === "youtube_long") {
      keyboard.row().text("📱 Convertir Motion a 9:16 (WhatsApp)", `mkt_wa916_${draft.id}`);
    }

    const techFooter = `\n\n⚙️ _Stack: LLM: ${draft.llmModel || "gemini"} | Voz: ${draft.voiceProvider || "edge-free"} | Img: ${draft.imageProvider || "flux-free"}_`;

    let summaryText = "";

    if (draft.format === "social_post" && draft.socialContent) {
      const platformTag = draft.targetPlatform && draft.targetPlatform !== "generic"
        ? ` (${draft.targetPlatform.toUpperCase()})`
        : "";
      summaryText =
        `🎯 *PROPUESTA DE CONTENIDO${platformTag} (Human-in-the-Loop)*\n\n` +
        `📌 *Tema:* ${draft.topic}\n` +
        `📝 *Título:* ${draft.socialContent.title}\n\n` +
        `💬 *Texto:* \n${draft.socialContent.copy}\n\n` +
        `🏷️ *Tags:* ${draft.socialContent.hashtags.join(" ")}` +
        techFooter;
    } else if (draft.videoScript) {
      const formatLabel = draft.format === "youtube_long"
        ? "YouTube Largo (16:9)"
        : draft.format === "tiktok"
          ? "TikTok (9:16)"
          : draft.format === "whatsapp_video"
            ? "WhatsApp 30s (9:16)"
            : "YouTube Short";
      const scenesInScript = draft.videoScript.scenes.length;
      const imgBreakdown = formatImageBreakdown(draft);
      const realDurStr = draft.realDurationSeconds
        ? `${Math.floor(draft.realDurationSeconds / 60)}:${Math.round(draft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(draft.realDurationSeconds % 60)}`
        : null;
      const durLabel = realDurStr ? `${realDurStr} (audio real)` : `~${Math.round((draft.videoScript.totalEstimatedDurationSeconds || 60) / 60)} min (guion)`;

      const videoStatus = draft.videoPath
        ? `\n🎥 *Vídeo MP4:* ✅ MP4 ${realDurStr || ""} (audio real) · ${scenesInScript} escenas (${imgBreakdown})`
        : draft.videoError
        ? `\n⚠️ *Vídeo MP4:* ${draft.videoError}`
        : "";
      const musicLine = draft.selectedMusicTitle
        ? `\n🎵 *Música:* ${draft.selectedMusicTitle}`
        : "";
      const effectsLine = draft.visualEffectsSummary
        ? `\n✨ *Efectos:* ${draft.visualEffectsSummary}`
        : "";
      const brandDriveLine = draft.brandDriveSummary
        ? `\n📁 *Marca Drive:* ${draft.brandDriveSummary}`
        : "";
      const whatsappCopyBlock = draft.format === "whatsapp_video" && draft.videoScript.description
        ? `\n\n💬 *Texto persuasivo listo para WhatsApp:*\n${draft.videoScript.description}`
        : "";
      const cleanHook = String(draft.videoScript.hook || "").trim();
      const cleanCopy = String(draft.socialContent?.copy || "").trim();
      const isDuplicateCopy = cleanHook.length > 0 && cleanCopy.length > 0 && (cleanHook === cleanCopy || cleanCopy.startsWith(cleanHook));
      const socialCopyPreview = draft.format !== "whatsapp_video" && cleanCopy && !isDuplicateCopy
        ? `\n\n📝 *Copy propuesto para redes:*\n${cleanCopy.slice(0, 320)}${cleanCopy.length > 320 ? "..." : ""}`
        : "";
      summaryText =
        `🎬 *GUION DE VIDEO (${formatLabel})*\n\n` +
        `📌 *Título:* ${draft.videoScript.title}\n` +
        `⏱️ *Duración:* ${durLabel}\n` +
        `🎞️ *Escenas:* ${scenesInScript} escenas (${imgBreakdown})` +
        videoStatus +
        musicLine +
        effectsLine +
        brandDriveLine +
        `\n\n` +
        `🎣 *Hook:* "${draft.videoScript.hook}"` +
        socialCopyPreview +
        whatsappCopyBlock +
        techFooter;
    } else {
      summaryText = `📢 *Borrador:* ${draft.topic}` + techFooter;
    }

    const hasImage = Boolean(draft.imageUrls && draft.imageUrls.length > 0 && fs.existsSync(draft.imageUrls[0]));

    // Si la imagen falló pero se intentó, avisar explícitamente en la tarjeta sin fingir que hay creativo
    if (!hasImage && draft.imageError) {
      summaryText = `⚠️ *Imagen no generada:* ${draft.imageError}\n\n` + summaryText;
    }

    // Telegram rechaza sendMessage > 4096 caracteres
    if (summaryText.length > 3850) {
      summaryText = summaryText.slice(0, 3840) + "\n...";
    }

    // 1. Enviar imagen si existe
    if (hasImage) {
      if (summaryText.length <= 950) {
        const htmlCaption = convertMarkdownToTelegramHtml(summaryText);
        if (htmlCaption.length <= 1020) {
          try {
            await bot.api.sendPhoto(draft.userId, new InputFile(draft.imageUrls[0]), {
              caption: htmlCaption,
              parse_mode: "HTML",
              reply_markup: keyboard,
            });
          } catch {
            try {
              await bot.api.sendPhoto(draft.userId, new InputFile(draft.imageUrls[0]), {
                caption: stripTelegramMarkdownSafely(summaryText).slice(0, 1000),
                reply_markup: keyboard,
              });
            } catch {
              await bot.api.sendPhoto(draft.userId, new InputFile(draft.imageUrls[0]));
              await sendTelegramMarkdownSafe(bot.api, draft.userId, summaryText, { reply_markup: keyboard });
            }
          }
        } else {
          await bot.api.sendPhoto(draft.userId, new InputFile(draft.imageUrls[0]));
          await sendTelegramMarkdownSafe(bot.api, draft.userId, summaryText, { reply_markup: keyboard });
        }
      } else {
        // Si el texto supera los 1000 caracteres, Telegram rechaza caption > 1024.
        // Enviamos la imagen primero y el texto completo con los botones interactivos después.
        await bot.api.sendPhoto(draft.userId, new InputFile(draft.imageUrls[0]));
        await sendTelegramMarkdownSafe(bot.api, draft.userId, summaryText, { reply_markup: keyboard });
      }
    } else {
      await sendTelegramMarkdownSafe(bot.api, draft.userId, summaryText, { reply_markup: keyboard });
    }

    // 2. Enviar audio si existe
    const hasAudio = draft.audioUrls && draft.audioUrls.length > 0 && fs.existsSync(draft.audioUrls[0]);
    if (hasAudio) {
      try {
        const audioTitle = draft.videoScript?.title || draft.socialContent?.title || draft.topic;
        await bot.api.sendVoice(draft.userId, new InputFile(draft.audioUrls[0]), {
          caption: `🎙️ Locución Completa (${draft.voiceProvider || "Edge-TTS Neural"}): "${audioTitle}"`,
        });
      } catch (err: any) {
        console.warn("⚠️ Falló envío de audio voice:", err.message);
      }
    }

    // 3. Si es un guión de vídeo, adjuntar el guión completo particionado para que no se corte en Telegram
    if (draft.videoScript && draft.videoScript.scenes && draft.videoScript.scenes.length > 0) {
      try {
        let scriptMsg = `📜 *GUIÓN COMPLETO: ${draft.videoScript.title}*\n🎣 *Hook:* "${draft.videoScript.hook}"\n\n`;
        for (const scene of draft.videoScript.scenes) {
          const sceneBlock = `🎬 *Escena ${scene.sceneNumber} (${scene.timestamp})*\n🗣️ _"${scene.narration}"_\n🖼️ Visual: \`${scene.visualPrompt}\`${scene.onScreenText ? `\n🔤 En pantalla: _${scene.onScreenText}_` : ""}\n\n`;
          if ((scriptMsg + sceneBlock).length > 3800) {
            try {
              await bot.api.sendMessage(draft.userId, scriptMsg, { parse_mode: "Markdown" });
            } catch {
              await bot.api.sendMessage(draft.userId, scriptMsg.replace(/[*_`]/g, ""));
            }
            scriptMsg = sceneBlock;
          } else {
            scriptMsg += sceneBlock;
          }
        }
        if (scriptMsg.trim().length > 0) {
          try {
            await bot.api.sendMessage(draft.userId, scriptMsg, { parse_mode: "Markdown" });
          } catch {
            await bot.api.sendMessage(draft.userId, scriptMsg.replace(/[*_`]/g, ""));
          }
        }
      } catch (scriptErr: any) {
        console.warn("⚠️ Falló envío de guión completo en Telegram:", scriptErr.message);
      }
    }

    // 4. Enviar vídeo MP4 generado al administrador para revisión HITL
    let videoDeliveryNote = "";
    if (draft.videoPath && fs.existsSync(draft.videoPath)) {
      try {
        const stats = fs.statSync(draft.videoPath);
        const maxTgBytes = 49 * 1024 * 1024; // 49 MB límite seguro Telegram Bot API
        const sizeMb = (stats.size / (1024 * 1024)).toFixed(1);
        const realDurStr = draft.realDurationSeconds
          ? `${Math.floor(draft.realDurationSeconds / 60)}:${Math.round(draft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(draft.realDurationSeconds % 60)}`
          : `${Math.round(draft.videoScript?.totalEstimatedDurationSeconds || 60)}s`;
        const scenesInScript = draft.videoScript?.scenes.length || draft.sceneImageCount || 1;
        const imgBreakdown = formatImageBreakdown(draft);
        const videoCaption = `🎬 *MP4 ${realDurStr} (audio real) · ${scenesInScript} escenas (${imgBreakdown})*\n📌 "${draft.videoScript?.title || draft.topic}"\n\n⚙️ _Revisa el vídeo arriba. Para publicarlo en el canal oficial pulsa "Aprobar y Publicar"._`;

        if (stats.size <= maxTgBytes) {
          console.log(`🎬 [telegramReview] Enviando MP4 (${(stats.size / (1024 * 1024)).toFixed(2)} MB) al admin ${draft.userId}...`);
          try {
            await bot.api.sendVideo(draft.userId, new InputFile(draft.videoPath), {
              caption: videoCaption,
              parse_mode: "Markdown",
              supports_streaming: true,
            });
          } catch (sendErr: any) {
            // Fallback sin Markdown si Telegram rechaza caracteres
            await bot.api.sendVideo(draft.userId, new InputFile(draft.videoPath), {
              caption: videoCaption.replace(/[*_`]/g, ""),
              supports_streaming: true,
            });
          }
          videoDeliveryNote = `Vídeo MP4 (${sizeMb} MB) enviado directamente en Telegram. Aún pendiente de aprobar/publicar en redes y YouTube.`;
        } else {
          // Si supera 50MB, subir a Google Drive (funciona tanto para prod como beta vía driveMemoryService)
          let uploaded = false;
          try {
            const { driveMemoryService } = await import("../services/driveMemory.js");
            const folderId = await driveMemoryService.getOrCreateFolderPath(["silvania", "marketing", "videos"], draft.userId);
            const fileName = path.basename(draft.videoPath);
            const fileId = await driveMemoryService.uploadOrReplace(draft.userId, draft.videoPath, fileName, folderId);
            if (fileId) {
              const driveLink = `https://drive.google.com/file/d/${fileId}/view`;
              draft.videoUrl = driveLink;
              marketingDb.saveDraft(draft);
              await bot.api.sendMessage(
                draft.userId,
                `🎬 *Vídeo MP4 generado (${sizeMb} MB)*\nSupera el límite de Telegram (50MB).\n\n📂 **Guardado en tu Google Drive:** [Abrir Vídeo](${driveLink})\n📁 Carpeta: \`silvania/marketing/videos\``,
                { parse_mode: "Markdown" }
              );
              uploaded = true;
              videoDeliveryNote = `Vídeo MP4 (${sizeMb} MB) superó 50MB de Telegram y fue subido a Google Drive: ${driveLink} (pendiente de aprobar/publicar en YouTube/redes).`;
            }
          } catch (driveErr: any) {
            console.warn("⚠️ Falló subida de vídeo pesado a Google Drive:", driveErr.message);
          }
          if (!uploaded) {
            await bot.api.sendMessage(
              draft.userId,
              `🎬 *Vídeo MP4 generado (${sizeMb} MB)*\nSupera los 50MB de Telegram. Archivo local guardado en servidor:\n\`${draft.videoPath}\``,
              { parse_mode: "Markdown" }
            );
            videoDeliveryNote = `Vídeo MP4 (${sizeMb} MB) NO se pudo mostrar en Telegram (supera 50MB) ni subir a Drive; está guardado solo localmente en ${draft.videoPath} y aún NO se ha publicado en YouTube.`;
          }
        }
      } catch (videoSendErr: any) {
        console.warn("⚠️ Falló envío de vídeo MP4 en Telegram:", videoSendErr.message);
        videoDeliveryNote = `Error enviando vídeo MP4 a Telegram: ${videoSendErr.message}`;
      }
    } else if (draft.videoError) {
      videoDeliveryNote = `No se generó MP4 (${draft.videoError}).`;
      try {
        await bot.api.sendMessage(
          draft.userId,
          `⚠️ *Aviso VideoAssembler:* No se pudo ensamblar el archivo MP4:\n_${draft.videoError}_\n\n(El guión y audio están disponibles arriba).`,
          { parse_mode: "Markdown" }
        );
      } catch (err: any) {
        console.warn("⚠️ Falló envío de aviso videoError:", err.message);
      }
    }

    // Registrar en el historial conversacional del usuario para que CoreAgent recuerde el borrador generado
    try {
      const contentTitle = draft.socialContent?.title || draft.videoScript?.title || draft.topic;
      const bodyPreview = draft.socialContent
        ? draft.socialContent.copy.slice(0, 700)
        : [draft.videoScript?.hook, ...(draft.videoScript?.scenes || []).map((s) => `Escena ${s.sceneNumber}: ${s.narration}`)].filter(Boolean).join("\n").slice(0, 1200);
      await dbService.addMessage(
        draft.userId,
        "assistant",
        `[MARKETING BORRADOR GENERADO #${draft.id.slice(0, 8)} | Formato: ${draft.format} | Título: ${contentTitle}]\n${videoDeliveryNote ? `Estado entrega vídeo: ${videoDeliveryNote}\n` : ""}${bodyPreview}`
      );
    } catch {}
  },

  /**
   * Maneja el callback de los botones interactivos pulsados en Telegram.
   */
  async handleCallback(bot: Bot, ctx: any): Promise<boolean> {
    const data: string = ctx.callbackQuery?.data || "";
    if (!data.startsWith("mkt_")) return false;

    // 1. Responder de inmediato al callback query para evitar timeout en Telegram (400: query is too old)
    await ctx.answerCallbackQuery().catch(() => {});

    // Solo administradores autorizados pueden interactuar con marketing
    const userId = ctx.from?.id;
    const adminIds = config.marketing?.adminIds || [1572946817];
    if (!userId || !adminIds.includes(userId)) {
      await ctx.answerCallbackQuery({ text: "⛔ No tienes permisos para gestionar marketing." }).catch(() => {});
      return true;
    }

    if (data === "mkt_ytauth") {
      const { sendYouTubeOAuthPrompt } = await import("../services/youtubeAuthPrompt.js");
      await sendYouTubeOAuthPrompt(bot, userId);
      return true;
    }

    const parts = data.split("_");
    const action = parts[1]; // pub, reg, rej, scr, pack
    const draftId = parts.slice(2).join("_");

    const draft = marketingDb.getDraft(draftId);
    if (!draft) {
      await ctx.answerCallbackQuery({ text: "⚠️ Borrador no encontrado o expirado." }).catch(() => {});
      return true;
    }

    // Acción: Generar y mostrar el pack adaptado a cada red social
    if (action === "pack") {
      await ctx.answerCallbackQuery({ text: "📦 Generando Pack Multirredes..." }).catch(() => {});
      const pack = socialPublisher.generateSocialPack(draft);

      const msgPart1 = 
        `📦 *PACK MULTIRREDES (Parte 1/2)*\n\n` +
        `𝕏 *X / Twitter (Optimizado < 280 caracteres):*\n` +
        `\`\`\`text\n${pack.twitter}\n\`\`\`\n\n` +
        `💼 *LinkedIn (Profesional B2B):*\n` +
        `\`\`\`text\n${pack.linkedin}\n\`\`\`\n\n` +
        `📘 *Facebook:*\n` +
        `\`\`\`text\n${pack.facebook}\n\`\`\``;

      const msgPart2 = 
        `📦 *PACK MULTIRREDES (Parte 2/2)*\n\n` +
        `💚 *WhatsApp (Texto persuasivo + enlaces):*\n` +
        `\`\`\`text\n${pack.whatsapp}\n\`\`\`\n\n` +
        `📸 *Instagram (@silvania.ai):*\n` +
        `\`\`\`text\n${pack.instagram}\n\`\`\`\n\n` +
        `🎵 *TikTok:*\n` +
        `\`\`\`text\n${pack.tiktok}\n\`\`\`\n\n` +
        `🎬 *YouTube (Título & Descripción):*\n` +
        `*Título:* \`${pack.youtube.title}\`\n\n` +
        `*Descripción:*\n\`\`\`text\n${pack.youtube.description.slice(0, 900)}\n\`\`\``;

      try {
        await ctx.reply(msgPart1, { parse_mode: "Markdown" });
      } catch {
        await ctx.reply(msgPart1.replace(/[*`]/g, ""));
      }

      try {
        await ctx.reply(msgPart2, { parse_mode: "Markdown" });
      } catch {
        await ctx.reply(msgPart2.replace(/[*`]/g, ""));
      }
      return true;
    }

    if (action === "pub") {
      const channelId = config.marketing?.telegramChannelId;
      const socialPack = socialPublisher.generateSocialPack(draft);
      const publishReport: string[] = [];

      // 1. Enviar a Webhook Multirredes (Make / n8n / Zapier) si está activo
      if (config.marketing?.webhookUrl) {
        const webhookRes = await socialPublisher.dispatchToWebhook(draft, socialPack);
        if (webhookRes.success) {
          publishReport.push(`🌐 *Webhook Multicanal (Make/n8n):* Disparado con éxito`);
        } else {
          publishReport.push(`⚠️ *Webhook Multicanal:* ${webhookRes.error}`);
        }
      }

      // 2. Publicar en YouTube de forma nativa si hay vídeo MP4 y credenciales
      let publishedYoutubeUrl: string | undefined;
      let youtubeNeedsReconnect = false;
      const publishedUrls: NonNullable<MarketingDraft["publishedUrls"]> = { ...(draft.publishedUrls || {}) };
      const isVideoFormat = draft.format === "youtube_long" || draft.format === "youtube_short" || draft.format === "tiktok" || draft.format === "whatsapp_video";
      if (draft.videoPath || isVideoFormat) {
        if (draft.videoPath && fs.existsSync(draft.videoPath)) {
          const { youtubePublisher } = await import("./services/youtubePublisher.js");
          if (await youtubePublisher.hasCredentials()) {
            try {
              console.log(`🎬 [Marketing] Publicando vídeo en YouTube para borrador #${draftId}...`);
              const ytRes = await youtubePublisher.publishVideo(draft);
              if (ytRes.success) {
                publishedYoutubeUrl = ytRes.url;
                if (ytRes.url) publishedUrls.youtube = ytRes.url;
                publishReport.push(`🎬 *YouTube:* Publicado en @silvania\\_ai\n🔗 [Ver en YouTube](${ytRes.url})`);
              } else {
                if (ytRes.needsReconnect) youtubeNeedsReconnect = true;
                publishReport.push(`⚠️ *YouTube:* ${ytRes.error}`);
              }
            } catch (ytErr: any) {
              console.warn("⚠️ Error invocando youtubePublisher:", ytErr.message);
              publishReport.push(`⚠️ *YouTube:* ${ytErr.message}`);
            }
          } else {
            youtubeNeedsReconnect = true;
            console.warn("⚠️ [Marketing] YOUTUBE_REFRESH_TOKEN no configurado.");
            publishReport.push(`⚠️ *YouTube:* No configurado (usa \`/marketing youtube\` para vincular el canal)`);
          }
        } else {
          console.warn(`⚠️ [Marketing] El borrador #${draftId} no tiene archivo de vídeo disponible.`);
          publishReport.push(`⚠️ *YouTube:* Archivo de vídeo no disponible para subir`);
        }
      }

      // 3. Publicar en X (Twitter) de forma nativa si las claves están configuradas
      if (config.marketing?.twitterApiKey && config.marketing?.twitterAccessToken) {
        const imagePath = draft.imageUrls && draft.imageUrls.length > 0 ? draft.imageUrls[0] : undefined;
        let twitterText = socialPack.twitter;
        if (publishedYoutubeUrl) {
          twitterText = `${draft.videoScript?.title || draft.topic}\n\n🎬 ${publishedYoutubeUrl}\n👉 t.me/silvania_ai #SilvaniaAI #IA`;
        }
        const twitterRes = await socialPublisher.publishToTwitter(twitterText, imagePath);
        if (twitterRes.success) {
          if (twitterRes.url) publishedUrls.x = twitterRes.url;
          const tweetLink = twitterRes.url ? `\n🔗 [Ver Tweet en X](${twitterRes.url})` : "";
          publishReport.push(`𝕏 *X (Twitter):* Publicado en @Silvania\\_AI${tweetLink}`);
        } else {
          publishReport.push(`⚠️ *X (Twitter):* ${twitterRes.error}`);
        }
      }

      // 4. Enviar a Facebook Page si está configurado
      if (config.marketing?.facebookPageAccessToken) {
        const imagePath = draft.imageUrls && draft.imageUrls.length > 0 ? draft.imageUrls[0] : undefined;
        let fbText = socialPack.facebook;
        if (publishedYoutubeUrl) {
          fbText = `${draft.videoScript?.title || draft.topic}\n\n🎬 Míralo en YouTube: ${publishedYoutubeUrl}\n\n${socialPack.facebook}`;
        }
        const fbRes = await socialPublisher.publishToFacebook(fbText, imagePath);
        if (fbRes.success) {
          if (fbRes.url) publishedUrls.facebook = fbRes.url;
          const fbLink = fbRes.url ? `\n🔗 [Ver en Facebook](${fbRes.url})` : "";
          publishReport.push(`📘 *Facebook Page:* Publicado en Silvania.ai${fbLink}`);
        } else {
          publishReport.push(`⚠️ *Facebook:* ${fbRes.error}`);
        }
      }

      // 5. Enviar a Instagram si está configurado
      if (config.marketing?.instagramAccountId && config.marketing?.facebookPageAccessToken) {
        const imagePath = draft.imageUrls && draft.imageUrls.length > 0 ? draft.imageUrls[0] : undefined;
        const videoPath = draft.videoPath && fs.existsSync(draft.videoPath) ? draft.videoPath : undefined;
        let igCaption = socialPack.instagram || socialPack.facebook;
        if (publishedYoutubeUrl) {
          igCaption = `${draft.videoScript?.title || draft.topic}\n\n🎬 Míralo también en YouTube: ${publishedYoutubeUrl}\n\n${igCaption}`;
        }
        const igRes = await socialPublisher.publishToInstagram(igCaption, imagePath, videoPath);
        if (igRes.success) {
          if (igRes.url) publishedUrls.instagram = igRes.url;
          const igLink = igRes.url ? `\n🔗 [Ver en Instagram](${igRes.url})` : "";
          publishReport.push(`📸 *Instagram:* Publicado en @silvania.ai${igLink}`);
        } else {
          publishReport.push(`⚠️ *Instagram:* ${igRes.error}`);
        }
      }

      // 6. Enviar a LinkedIn si está configurado
      if (config.marketing?.linkedinAccessToken) {
        let liText = socialPack.linkedin;
        if (publishedYoutubeUrl) {
          liText = `${draft.videoScript?.title || draft.topic}\n\n🎬 Míralo también en YouTube: ${publishedYoutubeUrl}\n\n${socialPack.linkedin}`;
        }
        const imagePath = draft.imageUrls && draft.imageUrls.length > 0 ? draft.imageUrls[0] : undefined;
        const liRes = await socialPublisher.publishToLinkedIn(liText, publishedYoutubeUrl, imagePath);
        if (liRes.success) {
          if (liRes.url) publishedUrls.linkedin = liRes.url;
          const liLink = liRes.url ? `\n🔗 [Ver en LinkedIn](${liRes.url})` : "";
          publishReport.push(`💼 *LinkedIn:* Publicado en Eduardo Quintero (Silvania AI)${liLink}`);
        } else {
          publishReport.push(`⚠️ *LinkedIn:* ${liRes.error}`);
        }
      }

      // 7. Publicación en Canal Oficial de Telegram
      if (channelId && channelId.trim().length > 0) {
        try {
          console.log(`📢 [Marketing] Publicando borrador #${draftId} en canal ${channelId}...`);
          const hasVideo = Boolean(draft.videoPath && fs.existsSync(draft.videoPath));
          const hasImage = draft.imageUrls && draft.imageUrls.length > 0 && fs.existsSync(draft.imageUrls[0]);
          let channelMsg: any = null;

          const rawCaption = draft.socialContent
            ? `${draft.socialContent.title}\n\n${draft.socialContent.copy}\n\n${draft.socialContent.hashtags.join(" ")}`
            : `${draft.videoScript?.title || draft.topic}`;
          const publishCaption = rawCaption.replace(/\*\*/g, "");

          if (hasVideo && fs.statSync(draft.videoPath!).size <= 49 * 1024 * 1024) {
            try {
              channelMsg = await bot.api.sendVideo(channelId, new InputFile(draft.videoPath!), {
                caption: publishCaption.slice(0, 1000),
                supports_streaming: true,
              });
            } catch {
              channelMsg = await bot.api.sendVideo(channelId, new InputFile(draft.videoPath!));
              await bot.api.sendMessage(channelId, publishCaption);
            }
          } else if (hasImage) {
            if (publishCaption.length <= 1000) {
              try {
                channelMsg = await bot.api.sendPhoto(channelId, new InputFile(draft.imageUrls[0]), {
                  caption: publishCaption,
                });
              } catch {
                await bot.api.sendPhoto(channelId, new InputFile(draft.imageUrls[0]));
                channelMsg = await bot.api.sendMessage(channelId, publishCaption);
              }
            } else {
              // Si el copy es largo, foto primero y post completo después
              await bot.api.sendPhoto(channelId, new InputFile(draft.imageUrls[0]));
              channelMsg = await bot.api.sendMessage(channelId, publishCaption);
            }
          } else {
            channelMsg = await bot.api.sendMessage(channelId, publishCaption);
          }

          let postLinkNote = "";
          const channelUrl = config.marketing?.telegramChannelUrl;
          if (channelUrl) {
            const cleanUrl = channelUrl.endsWith("/") ? channelUrl.slice(0, -1) : channelUrl;
            const tgPostUrl = `${cleanUrl}/${channelMsg.message_id}`;
            publishedUrls.telegram = tgPostUrl;
            postLinkNote = `\n🔗 [Ver en el canal](${tgPostUrl})`;
          }

          draft.status = "published";
          draft.channelPublished = true;
          draft.channelMessageId = channelMsg.message_id;
          draft.publishedUrls = publishedUrls;
          draft.publishedAt = new Date().toISOString();
          draft.updatedAt = new Date().toISOString();
          marketingDb.saveDraft(draft);

          // Guardar subtítulos (.srt) y transcripción (.txt) en Google Drive (silvania/marketing/videos) si está disponible
          if ((draft.srtPath && fs.existsSync(draft.srtPath)) || draft.transcriptText) {
            try {
              const { driveMemoryService } = await import("../services/driveMemory.js");
              const folderId = await driveMemoryService.getOrCreateFolderPath(["silvania", "marketing", "videos"], draft.userId);
              const shortId = draftId.slice(0, 8);
              let srtLink = "";
              if (draft.srtPath && fs.existsSync(draft.srtPath)) {
                const srtFileId = await driveMemoryService.uploadOrReplace(draft.userId, draft.srtPath, `${shortId}_subtitles.srt`, folderId);
                if (srtFileId) srtLink = `https://drive.google.com/file/d/${srtFileId}/view`;
              }
              let txtLink = "";
              if (draft.transcriptText) {
                const tmpTxtPath = path.resolve(process.cwd(), "temp", `mkt_txt_${shortId}_${Date.now()}.txt`);
                try {
                  fs.mkdirSync(path.dirname(tmpTxtPath), { recursive: true });
                  fs.writeFileSync(tmpTxtPath, draft.transcriptText, "utf-8");
                  const txtFileId = await driveMemoryService.uploadOrReplace(draft.userId, tmpTxtPath, `${shortId}_transcript.txt`, folderId);
                  if (txtFileId) txtLink = `https://drive.google.com/file/d/${txtFileId}/view`;
                } finally {
                  if (fs.existsSync(tmpTxtPath)) fs.unlinkSync(tmpTxtPath);
                }
              }
              if (srtLink || txtLink) {
                const links = [
                  srtLink ? `[SRT](${srtLink})` : "",
                  txtLink ? `[TXT](${txtLink})` : "",
                ].filter(Boolean).join(" · ");
                publishReport.push(`📄 *Drive (Subtítulos/Transcripción):* ${links}`);
              }
            } catch (driveErr: any) {
              console.warn("⚠️ Falló subida de subtítulos/transcripción a Drive:", driveErr?.message || driveErr);
            }
          }

          publishReport.unshift(`📢 *Canal Telegram:* Publicado con éxito${postLinkNote}`);

          // Guardar publicación en historial conversacional de CoreAgent para mantener coherencia en siguientes mensajes
          try {
            const pubTitle = draft.socialContent?.title || draft.videoScript?.title || draft.topic;
            const urlList = Object.entries(publishedUrls).map(([k, v]) => `${k}: ${v}`).join(" | ");
            await dbService.addMessage(
              draft.userId,
              "assistant",
              `✅ [PUBLICACIÓN COMPLETADA #${draftId.slice(0, 8)} | ${draft.format}] "${pubTitle}"\nEnlaces publicados: ${urlList}`
            );
          } catch {}

          await ctx.answerCallbackQuery({ text: "🚀 ¡Aprobado y publicado!" }).catch(() => {});
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

          const reportText = 
            `✅ *¡Borrador #${draftId.slice(0, 8)} APROBADO!*\n\n` +
            publishReport.join("\n") + "\n\n" +
            `💡 _Toca el botón abajo para obtener los textos listos para pegar en X, LinkedIn, TikTok y YouTube:_`;

          const followUpKeyboard = new InlineKeyboard()
            .text("📦 Ver Pack Multirredes (1-Click)", `mkt_pack_${draftId}`)
            .row()
            .text("💚 Generar Vídeo WhatsApp 30s + Copy", `mkt_wa_${draftId}`);
          if (draft.format === "youtube_long") {
            followUpKeyboard.row().text("📱 Convertir a Motion 9:16 (WhatsApp)", `mkt_wa916_${draftId}`);
          }
          if (youtubeNeedsReconnect) {
            followUpKeyboard.row().text("🔗 Reconectar YouTube (@silvania_ai)", "mkt_ytauth");
          }
          try {
            await ctx.reply(reportText, { parse_mode: "Markdown", reply_markup: followUpKeyboard });
          } catch {
            await ctx.reply(reportText.replace(/[*_`\\]/g, ""), { reply_markup: followUpKeyboard });
          }
          cleanupDraftTempMedia(draft);
          return true;
        } catch (publishErr: any) {
          console.error("❌ Error publicando en canal de Telegram:", publishErr.message);
          draft.status = "approved_saved";
          draft.updatedAt = new Date().toISOString();
          marketingDb.saveDraft(draft);
          await ctx.answerCallbackQuery({ text: "⚠️ Error al enviar al canal. Guardado en SQLite." }).catch(() => {});
          await ctx.reply(`⚠️ Aprobado y guardado en SQLite, pero falló el envío al canal (${publishErr.message}).`);
          return true;
        }
      } else {
        // Si NO hay canal Telegram configurado: marcar "published" si salió en alguna red externa (YouTube/X/FB/IG/LinkedIn/Webhook)
        const anyExternalPublished = Object.keys(publishedUrls).length > 0 || publishReport.some((line) => line.includes("Publicado con éxito") || line.includes("Disparado con éxito"));
        console.log(`ℹ️ [Marketing] Skip canal Telegram: MARKETING_TELEGRAM_CHANNEL_ID vacío. Guardando borrador #${draftId} (externalPublished=${anyExternalPublished})...`);
        draft.status = anyExternalPublished ? "published" : "approved_saved";
        if (anyExternalPublished) {
          draft.publishedUrls = publishedUrls;
        }
        draft.updatedAt = new Date().toISOString();
        marketingDb.saveDraft(draft);
        await ctx.answerCallbackQuery({ text: anyExternalPublished ? "✅ Publicado en redes." : "✅ Aprobado y guardado." }).catch(() => {});
        await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});

        publishReport.push(`💾 *SQLite Local:* Guardado (${draft.status})`);

        const reportText = 
          `${anyExternalPublished ? "🚀 *¡Borrador #" + draftId.slice(0, 8) + " PUBLICADO!*" : "✅ *Borrador #" + draftId.slice(0, 8) + " APROBADO Y GUARDADO*"}\n\n` +
          publishReport.join("\n") + "\n\n" +
          `💡 *Para enviarlo también al canal de Telegram:*\n` +
          `Configura la variable \`MARKETING_TELEGRAM_CHANNEL_ID\` en Railway.\n\n` +
          `_Toca abajo para copiar los textos formateados para tus otras redes:_`;

        const followUpKeyboard = new InlineKeyboard()
          .text("📦 Ver Pack Multirredes (1-Click)", `mkt_pack_${draftId}`)
          .row()
          .text("💚 Generar Vídeo WhatsApp 30s + Copy", `mkt_wa_${draftId}`);
        if (draft.format === "youtube_long") {
          followUpKeyboard.row().text("📱 Convertir a Motion 9:16 (WhatsApp)", `mkt_wa916_${draftId}`);
        }
        await ctx.reply(reportText, { parse_mode: "Markdown", reply_markup: followUpKeyboard });
        cleanupDraftTempMedia(draft);
        return true;
      }
    }

    if (action === "wa916") {
      await ctx.answerCallbackQuery({ text: "📱 Convirtiendo Motion a 9:16..." }).catch(() => {});
      await ctx.reply(
        `📱 *Convirtiendo a Motion 2D vertical (9:16) para WhatsApp / Shorts...*\n📌 _${draft.videoScript?.title || draft.topic}_`,
        { parse_mode: "Markdown" }
      );
      try {
        const convRes = await convertMotionDraftToVertical916({ userId: draft.userId, bot, draft });
        if (!convRes.ok) {
          await ctx.reply(`❌ No se pudo convertir el Motion a 9:16: ${convRes.error || "error desconocido"}`);
        }
      } catch (convErr: any) {
        await ctx.reply(`❌ Error convirtiendo Motion a 9:16: ${convErr?.message || convErr}`);
      }
      return true;
    }

    if (action === "wa") {
      await ctx.answerCallbackQuery({ text: "💚 Generando vídeo WhatsApp 30s..." }).catch(() => {});
      await ctx.reply(`💚 *Generando vídeo vertical de 30s y texto persuasivo para WhatsApp...*\n📌 _${draft.topic}_`, { parse_mode: "Markdown" });
      try {
        const { marketingManager } = await import("./manager.js");
        await marketingManager.createAndReviewDraft(draft.topic, "whatsapp_video", draft.userId, bot);
      } catch (waErr: any) {
        await ctx.reply(`❌ Error generando vídeo WhatsApp 30s: ${waErr.message}`);
      }
      return true;
    }

    if (action === "reg") {
      marketingDb.updateStatus(draftId, "regenerating");
      await ctx.answerCallbackQuery({ text: "🔄 Regenerando borrador con nuevo ángulo..." }).catch(() => {});
      await ctx.reply(`🔄 *Regenerando nueva propuesta para:* "${draft.topic}"...`, { parse_mode: "Markdown" });
      try {
        const { marketingManager } = await import("./manager.js");
        await marketingManager.createAndReviewDraft(draft.topic, draft.format, draft.userId, bot);
      } catch (regErr: any) {
        await ctx.reply(`❌ Error al regenerar: ${regErr.message}`);
      }
      return true;
    }

    if (action === "rej") {
      marketingDb.updateStatus(draftId, "rejected");
      cleanupDraftTempMedia(draft);
      await ctx.answerCallbackQuery({ text: "❌ Descartado." }).catch(() => {});
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      await ctx.reply(`❌ Borrador #${draftId.slice(0, 8)} descartado.`);
      return true;
    }

    if (action === "scr") {
      if (draft.videoScript) {
        let scriptMsg = `📜 *GUIÓN COMPLETO: ${draft.videoScript.title}*\n\n`;
        for (const scene of draft.videoScript.scenes) {
          scriptMsg += `🎬 *Escena ${scene.sceneNumber} (${scene.timestamp})*\n`;
          scriptMsg += `🗣️ _"${scene.narration}"_\n`;
          scriptMsg += `🖼️ Visual: \`${scene.visualPrompt}\`\n\n`;
        }
        await ctx.reply(scriptMsg.slice(0, 4000), { parse_mode: "Markdown" });
        await ctx.answerCallbackQuery().catch(() => {});
      }
      return true;
    }

    return false;
  },

  /**
   * Envía el resumen consolidado de una campaña multicanal completa (Human-in-the-Loop)
   */
  async sendCampaignPackCard(bot: Bot, pack: CampaignPackDraft): Promise<void> {
    const ytScenes = pack.youtubeLongDraft?.videoScript?.scenes.length || 0;
    const ytDur = pack.youtubeLongDraft?.realDurationSeconds
      ? `${Math.floor(pack.youtubeLongDraft.realDurationSeconds / 60)}:${Math.round(pack.youtubeLongDraft.realDurationSeconds % 60) < 10 ? "0" : ""}${Math.round(pack.youtubeLongDraft.realDurationSeconds % 60)} min`
      : "~2-3 min";

    const ttScenes = pack.tiktokShortDraft?.videoScript?.scenes.length || 0;
    const ttDur = pack.tiktokShortDraft?.realDurationSeconds
      ? `${Math.round(pack.tiktokShortDraft.realDurationSeconds)}s`
      : "~40s";
    const waDur = pack.whatsappVideoDraft?.realDurationSeconds
      ? `${Math.round(pack.whatsappVideoDraft.realDurationSeconds)}s`
      : "~30s";

    const msg =
      `📦 *CAMPAÑA OMNICANAL GENERADA CON ÉXITO*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📌 *Tema Central:* "${pack.topic}"\n\n` +
      `🎬 *YouTube Largo (16:9):*\n` +
      `  • Estado: ${pack.youtubeLongDraft?.videoPath ? "✅ Vídeo MP4 listo" : "Borrador generado"}\n` +
      `  • Capacidad: ${ytScenes} escenas · ${ytDur} (audio real)\n` +
      `  • Formato: Admite hasta 30 escenas extendidas sin cortes.\n\n` +
      `📱 *TikTok / Shorts (9:16):*\n` +
      `  • Estado: ${pack.tiktokShortDraft?.videoPath ? "✅ Vídeo MP4 listo" : "Borrador generado"}\n` +
      `  • Formato: ${ttScenes} escenas condensadas · ${ttDur} de alto impacto viral\n\n` +
      `💚 *WhatsApp 30s (9:16):*\n` +
      `  • Estado: ${pack.whatsappVideoDraft?.videoPath ? "✅ Vídeo MP4 + texto persuasivo listos" : "Borrador generado"}\n` +
      `  • Duración: ${waDur} con CTA final y enlaces oficiales\n\n` +
      `💼 *LinkedIn Post:*\n` +
      `  • Estado: ✅ Redactado (storytelling B2B + aprendizajes profesionales)\n\n` +
      `𝕏 *X / Twitter:*\n` +
      `  • Estado: ✅ Gancho viral optimizado (< 280 caracteres)\n\n` +
      `✈️ *Telegram Digest:*\n` +
      `  • Estado: ✅ Resumen visual con viñetas para el canal\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💡 _Revisa cada pieza arriba de forma individual. Cada una cuenta con sus controles HITL interactivos de aprobación o regeneración._`;

    await sendTelegramMarkdownSafe(bot.api, pack.userId, msg);
  },
};

function cleanupDraftTempMedia(draft: MarketingDraft): void {
  const tempRoot = path.resolve(process.cwd(), "temp") + path.sep;
  const tempMediaRoot = path.resolve(process.cwd(), "temp_media") + path.sep;
  const candidates: string[] = [
    ...(draft.imageUrls || []),
    ...(draft.audioUrls || []),
    ...(draft.videoPath ? [draft.videoPath] : []),
    ...(draft.srtPath ? [draft.srtPath] : []),
  ];
  for (const filePath of candidates) {
    try {
      if (!filePath) continue;
      const absPath = path.resolve(filePath);
      const isTemp = absPath.startsWith(tempRoot) || absPath.startsWith(tempMediaRoot) || filePath === draft.srtPath;
      if (isTemp && fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
      }
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export async function convertMotionDraftToVertical916(opts: {
  userId: number;
  bot: Bot;
  draft?: MarketingDraft | null;
  fallbackTitle?: string;
}): Promise<{ ok: boolean; draftId?: string; error?: string }> {
  const { userId, bot, draft } = opts;
  const { createMotionSummaryVideoTool, getLastMotionVideoForUser } = await import("../tools/motionVideo.js");
  const { clearPendingTelegramVideos } = await import("../tools/documents.js");
  const { marketingManager } = await import("./manager.js");

  const lastMotion = getLastMotionVideoForUser(userId);
  const rawTitle =
    draft?.videoScript?.title ||
    lastMotion?.title ||
    opts.fallbackTitle ||
    draft?.topic ||
    "";

  const cleanTitle = rawTitle.replace(/\s*\(9:16\)\s*$/i, "").trim();
  if (!cleanTitle && !lastMotion) {
    return {
      ok: false,
      error: "No encontré ningún vídeo Motion reciente para convertir. Genera primero uno o pídemelo directamente.",
    };
  }

  const draftScenes = (draft?.videoScript?.scenes || []).filter(
    (s) => s && !/Vídeo MP4 externo/i.test(String(s.visualPrompt || ""))
  );
  const useLastScenes =
    Boolean(lastMotion?.scenes?.length) &&
    (!draftScenes.length || (lastMotion!.scenes.length >= draftScenes.length));

  const scenes = useLastScenes
    ? lastMotion!.scenes.map((s) => ({
        title: s.title,
        subtitle: s.subtitle,
        narration: s.narration,
      }))
    : draftScenes.length > 0
      ? draftScenes.map((s) => ({
          title: s.onScreenText || `Escena ${s.sceneNumber}`,
          subtitle: s.timestamp,
          narration: s.narration,
        }))
      : [
          {
            title: cleanTitle || "Silvania AI",
            subtitle: "Automatización Ejecutiva 24/7",
            narration: draft?.videoScript?.hook || draft?.socialContent?.copy || cleanTitle,
          },
          {
            title: "Pruébalo en silvania.ai",
            bullets: ["Telegram + WhatsApp + Web 24/7", "Control total de precios y CRM"],
            narration: draft?.socialContent?.callToAction || "Descubre cómo automatizar tu negocio en silvania.ai.",
          },
        ];

  const narrationScript =
    (useLastScenes ? lastMotion?.narrationScript : undefined) ||
    scenes.map((s) => s.narration).filter(Boolean).join(" ") ||
    draft?.socialContent?.copy ||
    cleanTitle;

  const sourceDuration = Math.max(
    20,
    Math.round(
      draft?.realDurationSeconds ||
        lastMotion?.durationSeconds ||
        draft?.videoScript?.totalEstimatedDurationSeconds ||
        45
    )
  );

  const renderRes = await createMotionSummaryVideoTool({
    userId,
    title: cleanTitle || "Silvania Motion Vertical",
    subtitle: "Formato Vertical WhatsApp / Shorts (9:16)",
    aspect_ratio: "9:16",
    theme: "dark_executive",
    scenes,
    narration_script: narrationScript,
    include_voiceover: true,
    include_music: true,
    target_duration_seconds: sourceDuration,
    send_telegram: false,
  });

  if (/^⏳|^❌/.test(renderRes.trim())) {
    return { ok: false, error: renderRes };
  }

  const verticalMotion = getLastMotionVideoForUser(userId);
  if (!verticalMotion?.filePath || !fs.existsSync(verticalMotion.filePath)) {
    return { ok: false, error: "No se pudo localizar el MP4 vertical recién generado." };
  }

  clearPendingTelegramVideos(userId);
  const waCopy =
    draft?.socialContent?.copy ||
    `${cleanTitle}\n\n${narrationScript.slice(0, 320)}\n\n👉 Descúbrelo en https://silvania.ai`;

  const bridgeRes = await marketingManager.createDraftFromExternalVideo({
    userId,
    bot,
    videoPath: verticalMotion.filePath,
    filename: verticalMotion.filename,
    title: `${cleanTitle} (9:16)`.slice(0, 90),
    topic: draft?.topic || cleanTitle,
    customCopy: waCopy,
    aspectRatio: "9:16",
    durationSeconds: verticalMotion.durationSeconds,
    driveLink: verticalMotion.driveLink,
    narrationScript: verticalMotion.narrationScript,
    scenes: verticalMotion.scenes,
  });

  if (!bridgeRes.ok || !bridgeRes.draft) {
    return { ok: false, error: bridgeRes.error || "Error enviando versión 9:16 a HITL" };
  }

  return { ok: true, draftId: bridgeRes.draft.id };
}
