const TG_API_BASE = "https://api.telegram.org";

function getBotToken(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("TELEGRAM_BOT_TOKEN no está configurado.");
  }
  return token;
}

async function fetchTelegramWithRetry(
  url: string,
  init?: RequestInit,
  maxAttempts = 3
): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, init);
      if (
        (res.status === 429 || res.status >= 500) &&
        attempt < maxAttempts
      ) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
        continue;
      }
      return res;
    } catch (err) {
      // Reintenta automáticamente si Undici reutilizó un socket keep-alive cerrado tras >10s de análisis IA
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Error de red comunicándose con Telegram API.");
}

function splitTelegramChunksSmart(text: string, maxLen = 3500): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf("\n", maxLen);
    }
    if (splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf(" ", maxLen);
    }
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }

    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export async function sendTelegramTyping(chatId: string | number): Promise<void> {
  try {
    const token = getBotToken();
    await fetch(`${TG_API_BASE}/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    });
  } catch {
    // Non-critical visual indicator
  }
}

function formatTelegramHtml(rawText: string): string {
  // 1. Quitar backticks alrededor de URLs para que Telegram las vuelva enlaces clicables en 1 toque
  const unwrappedUrls = rawText.replace(/`(https?:\/\/[^\s`]+)`/gi, "$1");

  // 2. Escapar caracteres especiales HTML
  let html = unwrappedUrls
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // 3. Bloques de código triple ```...``` y código inline `...` (sin atrapar URLs)
  html = html.replace(/```([\s\S]*?)```/g, "<pre>$1</pre>");
  html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");

  // 4. Enlaces Markdown [texto](https://...) -> <a href="...">texto</a>
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2">$1</a>'
  );

  // 5. Negritas **texto** -> <b>texto</b>
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");

  return html;
}

export async function sendTelegramMessage(
  chatId: string | number,
  text: string
): Promise<void> {
  const token = getBotToken();
  // Quitar backticks envolviendo URLs también para el fallback de texto plano
  const cleanText = text.replace(/`(https?:\/\/[^\s`]+)`/gi, "$1");

  // Partir solo si supera 3,950 caracteres (límite Telegram: 4,096) para que casi siempre llegue en 1 solo mensaje
  const chunks = splitTelegramChunksSmart(cleanText, 3950);

  for (const part of chunks) {
    const res = await fetchTelegramWithRetry(
      `${TG_API_BASE}/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: formatTelegramHtml(part),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      }
    );

    if (!res.ok) {
      // Fallback sin parse_mode por si algún formato rompe el parser HTML de Telegram
      await fetchTelegramWithRetry(`${TG_API_BASE}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: part.replace(/\*\*/g, ""),
          disable_web_page_preview: true,
        }),
      });
    }
  }
}

export async function downloadTelegramFile(
  fileId: string
): Promise<{ buffer: Buffer; filePath: string }> {
  const token = getBotToken();
  const metaRes = await fetchTelegramWithRetry(
    `${TG_API_BASE}/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  if (!metaRes.ok) {
    throw new Error("No se pudo consultar getFile en Telegram.");
  }
  const metaJson = (await metaRes.json()) as {
    ok: boolean;
    result?: { file_path?: string };
  };
  const filePath = metaJson.result?.file_path;
  if (!filePath) {
    throw new Error("Telegram no devolvió file_path.");
  }

  const binRes = await fetchTelegramWithRetry(
    `${TG_API_BASE}/file/bot${token}/${filePath}`
  );
  if (!binRes.ok) {
    throw new Error("Error descargando archivo binario de Telegram.");
  }
  const arr = await binRes.arrayBuffer();
  return { buffer: Buffer.from(arr), filePath };
}

export async function isTelegramUserInWhopGroup(
  groupChatId: string,
  telegramUserId: string | number
): Promise<boolean> {
  try {
    const token = getBotToken();
    const res = await fetch(`${TG_API_BASE}/bot${token}/getChatMember`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: groupChatId,
        user_id: Number(telegramUserId),
      }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as {
      ok: boolean;
      result?: { status?: string };
    };
    const status = data.result?.status;
    return (
      status === "member" ||
      status === "administrator" ||
      status === "creator"
    );
  } catch {
    return false;
  }
}

