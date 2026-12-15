/**
 * Helper unificado para el formateo de enlaces premium.
 * Asegura consistencia visual en todas las herramientas del agente (Drive, Gmail, YouTube, etc.).
 *
 * Formato obligatorio:
 * 📁 nombre_carpeta · 🔗 Abrir (url)
 * 📄 nombre_archivo · 🔗 Abrir (url)
 * 📧 asunto_del_correo · 🔗 Abrir (url)
 * 🎥 título_del_video · 🔗 Ver (url)
 * 📅 nombre_evento · 🔗 Abrir (url)
 */

export function formatFolderLink(name: string, url: string): string {
  const cleanName = String(name || "Carpeta sin nombre").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `📁 [${cleanName}](${cleanUrl})` : `📁 **${cleanName}**`;
}

export function formatFileLink(name: string, url: string): string {
  const cleanName = String(name || "Archivo sin nombre").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `📄 [${cleanName}](${cleanUrl})` : `📄 **${cleanName}**`;
}

export function formatEmailLink(subject: string, url: string): string {
  const cleanSubject = String(subject || "(Sin asunto)").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `📧 [${cleanSubject}](${cleanUrl})` : `📧 **${cleanSubject}**`;
}

export function formatVideoLink(title: string, url: string): string {
  const cleanTitle = String(title || "Video sin título").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `🎥 [${cleanTitle}](${cleanUrl})` : `🎥 **${cleanTitle}**`;
}

export function formatEventLink(name: string, url: string): string {
  const cleanName = String(name || "Evento sin título").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `📅 [${cleanName}](${cleanUrl})` : `📅 **${cleanName}**`;
}

export function formatNewsLink(title: string, url: string): string {
  const cleanTitle = String(title || "Noticia sin título").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `📰 [${cleanTitle}](${cleanUrl})` : "";
}

export function formatWebLink(title: string, url: string): string {
  const cleanTitle = String(title || "Enlace Web").trim();
  const cleanUrl = String(url || "").trim();
  return cleanUrl ? `🔗 [${cleanTitle}](${cleanUrl})` : `🔗 **${cleanTitle}**`;
}

/**
 * Elimina únicamente marcadores de formato Markdown sin destruir guiones bajos (_)
 * dentro de URLs (p. ej. t.me/Silvania_Core_Agent_Bot), parámetros (?plan=pro_setter)
 * ni identificadores snake_case (`en_conversacion`, `demo_agendada`).
 */
export function stripTelegramMarkdownSafely(text: string): string {
  if (!text) return "";
  return String(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|[\s\n(])\*([^\s*][^*\n]*[^\s*]|\S)\*(?=[\s\n.,;:!?)]|$)/g, "$1$2")
    .replace(/(^|[\s\n(])_([^\s_][^_\n]*[^\s_]|\S)_(?=[\s\n.,;:!?)]|$)/g, "$1$2");
}

/**
 * Convierte Markdown de estilo Telegram/LLM (**bold**, *bold*, _italic_, `code`, [texto](url))
 * a HTML seguro para Telegram, preservando intactos los guiones bajos (_) en URLs e IDs.
 */
export function convertMarkdownToTelegramHtml(text: string): string {
  if (!text) return "";
  let processed = String(text);

  // Proteger enlaces Markdown primero con centinelas sin '_' ni '*' para no colisionar con énfasis
  const linkPlaceholders: string[] = [];
  processed = processed.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, linkText, url) => {
    const safeUrl = url.replace(/"/g, "%22").replace(/&amp;/g, "&").replace(/&/g, "&amp;");
    const safeLabel = linkText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    linkPlaceholders.push(`<a href="${safeUrl}">${safeLabel}</a>`);
    return `\uE000MDLINK${linkPlaceholders.length - 1}\uE001`;
  });

  // Proteger código en línea antes de procesar énfasis
  const codePlaceholders: string[] = [];
  processed = processed.replace(/`([^`]+)`/g, (_, codeBody) => {
    const safeCode = codeBody.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    codePlaceholders.push(`<code>${safeCode}</code>`);
    return `\uE000MDCODE${codePlaceholders.length - 1}\uE001`;
  });

  // Negritas y cursivas delimitadas por límites reales (no dentro de URLs ni snake_case)
  processed = processed.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  processed = processed.replace(/__([^_]+)__/g, "<b>$1</b>");
  processed = processed.replace(/(^|[\s\n(])\*([^\s*][^*\n]*?[^\s*]|\S)\*(?=[\s\n.,;:!?)]|$)/g, "$1<b>$2</b>");
  processed = processed.replace(/(^|[\s\n(])_([^\s_][^_\n]*?[^\s_]|\S)_(?=[\s\n.,;:!?)]|$)/g, "$1<i>$2</i>");

  // Restaurar enlaces y código en línea como etiquetas HTML protegidas
  processed = processed
    .replace(/\uE000MDLINK(\d+)\uE001/g, (_, idx) => linkPlaceholders[parseInt(idx, 10)] || "")
    .replace(/\uE000MDCODE(\d+)\uE001/g, (_, idx) => codePlaceholders[parseInt(idx, 10)] || "");

  // Proteger etiquetas HTML legítimas y escapar el resto
  const htmlTokens: string[] = [];
  processed = processed.replace(/<(\/?(?:b|i|code|pre|u|s|strike|del|span|a(?:\s+href="[^"]*")?))>/gi, (match) => {
    htmlTokens.push(match);
    return `\uE000HTMLTOK${htmlTokens.length - 1}\uE001`;
  });

  processed = processed
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  processed = processed.replace(/\uE000HTMLTOK(\d+)\uE001/g, (_, idx) => htmlTokens[parseInt(idx, 10)] || "");
  return processed;
}

export async function sendTelegramMarkdownSafe(
  api: any,
  chatId: number | string,
  markdownText: string,
  extraOptions: Record<string, any> = {}
): Promise<void> {
  if (!api?.sendMessage) return;
  const html = convertMarkdownToTelegramHtml(markdownText);
  try {
    await api.sendMessage(chatId, html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...extraOptions,
    });
  } catch {
    await api.sendMessage(chatId, stripTelegramMarkdownSafely(markdownText), {
      link_preview_options: { is_disabled: true },
      ...extraOptions,
    }).catch(() => {});
  }
}

