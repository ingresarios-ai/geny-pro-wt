import { generateText, CoreMessage, UserContent } from "ai";
import { google } from "@ai-sdk/google";
import { anthropic } from "@ai-sdk/anthropic";
import {
  ChannelType,
  GenySettings,
  GenyUser,
  getSupabaseAdmin,
} from "@/lib/supabase/admin";
import { evaluateGuardrails } from "@/lib/geny/guardrails";
import {
  extractReferenceUrls,
  searchKnowledgeContext,
  stripNonReplayUrls,
} from "@/lib/geny/rag";
import { calculateMessageCostUsd } from "@/lib/geny/pricing";

export interface BrainInput {
  user: GenyUser;
  settings: GenySettings;
  channel: ChannelType;
  inputType: "text" | "audio" | "image" | "document";
  text?: string;
  mediaBuffer?: Buffer;
  mediaMimeType?: string;
  attachmentName?: string;
}

export interface BrainOutput {
  replyText: string;
  providerUsed: string;
  modelUsed: string;
  needsHumanReview: boolean;
}

async function transcribeAudioWithWhisper(
  audioBuffer: Buffer,
  mimeType: string,
  preferredProvider: "openai" | "groq"
): Promise<string> {
  const useGroq =
    preferredProvider === "groq" && Boolean(process.env.GROQ_API_KEY);
  const apiKey = useGroq
    ? process.env.GROQ_API_KEY
    : process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY;

  if (!apiKey) {
    throw new Error(
      "Para transcribir notas de voz con Claude necesitas configurar GROQ_API_KEY u OPENAI_API_KEY."
    );
  }

  const endpoint =
    useGroq || (!process.env.OPENAI_API_KEY && Boolean(process.env.GROQ_API_KEY))
      ? "https://api.groq.com/openai/v1/audio/transcriptions"
      : "https://api.openai.com/v1/audio/transcriptions";

  const modelName = endpoint.includes("groq.com")
    ? "whisper-large-v3-turbo"
    : "whisper-1";

  const ext = mimeType.includes("ogg")
    ? "ogg"
    : mimeType.includes("mp4") || mimeType.includes("m4a")
      ? "m4a"
      : "mp3";

  const form = new FormData();
  const blob = new Blob([new Uint8Array(audioBuffer)], { type: mimeType });
  form.append("file", blob, `nota-voz.${ext}`);
  form.append("model", modelName);
  form.append("language", "es");

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Error en transcripción Whisper: ${errText}`);
  }

  const data = (await res.json()) as { text?: string };
  return (data.text || "").trim();
}

export async function runGenyBrain(input: BrainInput): Promise<BrainOutput> {
  const startedAt = Date.now();
  const supabase = getSupabaseAdmin();
  const { user, settings, channel, inputType } = input;

  let effectiveUserText = (input.text || "").trim();

  // 1. Si llega audio y el motor activo es Claude (o si queremos texto limpio para auditoría cuando hay Whisper disponible)
  const provider = settings.active_provider;
  if (inputType === "audio" && input.mediaBuffer && input.mediaMimeType) {
    if (
      provider === "claude" ||
      Boolean(process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY)
    ) {
      effectiveUserText = await transcribeAudioWithWhisper(
        input.mediaBuffer,
        input.mediaMimeType,
        settings.whisper_provider
      );
    } else if (!effectiveUserText) {
      effectiveUserText = "[Nota de voz del alumno]";
    }
  }

  if (inputType === "image" && !effectiveUserText) {
    effectiveUserText =
      "Analiza de forma educativa este gráfico según la metodología de INGRESARIOS (sin dar señales de entrada/salida, ayúdame a observar estructura, contexto y mi plan).";
  }

  if (inputType === "document" && !effectiveUserText) {
    effectiveUserText = `Analiza el documento/bitácora adjunto (${input.attachmentName || "archivo"}) según la metodología de INGRESARIOS (PEDEM, La Rueda, gestión de riesgo y consistencia operativa).`;
  }

  if (!effectiveUserText) {
    effectiveUserText =
      "Hola GENY PRO, ayúdame a revisar mi proceso de estudio en INGRESARIOS.";
  }

  // 2. Evaluar Guardrails sobre la intención directa del alumno (no sobre los miles de caracteres internos de una hoja Excel adjunta)
  const guardrailSample =
    inputType === "document"
      ? effectiveUserText.split("--- CONTENIDO DEL ARCHIVO:")[0].trim() ||
        effectiveUserText.slice(0, 350)
      : effectiveUserText;
  const guardrail = evaluateGuardrails(guardrailSample);
  if (guardrail.isHumanHandoffRequest) {
    const handoffReply =
      `Con gusto te conecto con el equipo humano de **INGRESARIOS** 💜.\n\n` +
      `Escríbenos directamente aquí para atenderte de forma personalizada:\n${settings.human_support_url}`;

    await supabase.from("geny_messages").insert({
      user_id: user.id,
      channel,
      input_type: inputType,
      user_message: effectiveUserText,
      assistant_response: handoffReply,
      provider_used: "system-handoff",
      model_used: "guardrail",
      needs_human_review: true,
      review_reason: guardrail.reviewReason,
      latency_ms: Date.now() - startedAt,
    });

    return {
      replyText: handoffReply,
      providerUsed: "system-handoff",
      modelUsed: "guardrail",
      needsHumanReview: true,
    };
  }

  // 3. Cargar memoria reciente (últimos 10 turnos) y contexto RAG según nivel de acceso del alumno
  // Solo los perfiles 'capitan' y 'equipo' tienen acceso a las sesiones/documentos exclusivos de Capitanes
  const canAccessCapitanes =
    user.plan_tier === "capitan" || user.plan_tier === "equipo";

  const [historyRes, ragChunks] = await Promise.all([
    supabase
      .from("geny_messages")
      .select("user_message, assistant_response")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(10),
    searchKnowledgeContext(effectiveUserText.slice(0, 1200), 5, {
      includeCapitanes: canAccessCapitanes,
    }),
  ]);

  const recentTurns = (historyRes.data || []).reverse();
  const sanitizedRagChunks = ragChunks.map((c) => ({
    ...c,
    content: stripNonReplayUrls(c.content),
  }));

  const hasReferenceLinks = sanitizedRagChunks.some(
    (c) => extractReferenceUrls(c.content).length > 0
  );

  const referenceLinksDirective = hasReferenceLinks
    ? `\n\n--- INSTRUCCIÓN DE REPETICIÓN DE SESIÓN (SOLO GRABACIONES DE CLASE) ---\n` +
      `1. ÚNICAMENTE cuando el alumno pregunte por un tema técnico, estrategia, activo o clase específica y uno de los fragmentos anteriores incluya el enlace de grabación/repetición de esa sesión (ej. https://tinyurl.com/Pre..., https://tinyurl.com/Ent..., https://tinyurl.com/Pos..., Zoom, YouTube o Vimeo), invítalo al final a ver la repetición mencionando la sesión y su fecha en texto plano limpio (sin comillas invertidas \` \` ni corchetes).\n` +
      `2. PROHIBIDO compartir enlaces de TradingView (tradingview.com), páginas comerciales o landings de herramientas (como tools.ingresarios.net o ingresarios.com): quienes te escriben ya son alumnos activos y no deben ser enviados a landings externas.\n` +
      `3. Si el alumno solo saluda o pide un resumen general de tus funciones, NO incluyas ningún enlace. JAMÁS inventes ni modifiques una URL.`
    : `\n\n--- REGLA DE ENLACES EXTERNOS ---\n` +
      `PROHIBIDO compartir enlaces de TradingView (tradingview.com), landings de herramientas (tools.ingresarios.net) o páginas promocionales (ingresarios.com), ya que el usuario ya es alumno activo.`;

  const knowledgeBlock =
    sanitizedRagChunks.length > 0
      ? `\n\n--- BASE DE CONOCIMIENTO OFICIAL INGRESARIOS (Usa esto con prioridad) ---\n` +
        sanitizedRagChunks
          .map(
            (c, idx) =>
              `[Fuente ${idx + 1}: ${c.document_title} (${c.category})]\n${c.content}`
          )
          .join("\n\n") +
        referenceLinksDirective
      : referenceLinksDirective;

  const wantsDeepDetail =
    inputType === "document" ||
    /\b(detallad[oa]|a detalle|paso a paso|completo|completa|checklist|desglosa|profundiza)\b/i.test(
      guardrailSample
    );

  const brevityDirective = wantsDeepDetail
    ? `\n\n--- REGLA ESTRICTA DE EXTENSIÓN (1 SOLO MENSAJE) ---\n` +
      `El alumno pidió detalle o envió un archivo: sé concreto, directo y estructurado en viñetas accionables (máximo 320-420 palabras / menos de 3,000 caracteres para que quepa SIEMPRE en 1 solo mensaje de chat). Cero introducciones largas de halagos, cero relleno y cero diagramas ASCII.`
    : `\n\n--- REGLA ESTRICTA DE BREVEDAD EN CHAT MÓVIL (OBLIGATORIA) ---\n` +
      `1. CERO PAJA E INTRODUCCIONES LARGAS: No empieces con párrafos de elogios ("¡Qué excelente pregunta..."). Ve directo a responder lo que preguntó desde la primera oración.\n` +
      `2. 1 SOLO MENSAJE CORTO Y CONCRETO: Extensión objetivo de **110 a 200 palabras** (máximo absoluto 1,500 caracteres). Usa 2-3 líneas de respuesta directa + 3 a 5 viñetas puntuales. Prohibido dibujar cajas ASCII o llenar de separadores "---".\n` +
      `3. PROFUNDIDAD POR CAPAS: Si hay muchas opciones o estrategias posibles, resume las 2-3 más relevantes en 1 línea cada una y cierra en 1 línea preguntando cuál quiere desglosar.\n` +
      `4. NO uses sintaxis LaTeX ($$ o \\text{}). No repitas "¡Yo honro tu proceso! 💜" en cada turno técnico seguido.`;

  const studentContextBlock =
    `\n\n--- CONTEXTO DEL ALUMNO ---\n` +
    `Nombre: ${user.full_name || "Trader en formación"}\n` +
    `Plan: ${user.plan_tier}\n` +
    `Canal actual: ${channel === "web" ? "GENY PRO Web" : channel}\n` +
    (user.trader_profile_summary
      ? `Resumen evolutivo del alumno: ${user.trader_profile_summary}\n`
      : "");

  const fullSystemPrompt =
    settings.system_prompt_compliant +
    studentContextBlock +
    knowledgeBlock +
    brevityDirective;

  const messages: CoreMessage[] = [];
  for (const turn of recentTurns) {
    messages.push({ role: "user", content: turn.user_message });
    messages.push({
      role: "assistant",
      content: stripNonReplayUrls(turn.assistant_response),
    });
  }

  // Construir contenido multimodal del turno actual
  const userParts: UserContent = [];
  if (effectiveUserText) {
    userParts.push({ type: "text", text: effectiveUserText });
  }

  if (inputType === "image" && input.mediaBuffer && input.mediaMimeType) {
    userParts.push({
      type: "image",
      image: input.mediaBuffer,
      mimeType: input.mediaMimeType,
    });
  } else if (
    inputType === "document" &&
    input.mediaBuffer &&
    input.mediaMimeType === "application/pdf"
  ) {
    userParts.push({
      type: "file",
      data: input.mediaBuffer,
      mimeType: "application/pdf",
    });
  } else if (
    inputType === "audio" &&
    provider === "gemini" &&
    input.mediaBuffer &&
    input.mediaMimeType &&
    effectiveUserText === "[Nota de voz del alumno]"
  ) {
    // Gemini 3.8 Flash soporta audio nativo directo sin pasar por Whisper
    userParts.push({
      type: "file",
      data: input.mediaBuffer,
      mimeType: input.mediaMimeType,
    });
    userParts.push({
      type: "text",
      text: "Escucha esta nota de voz del alumno y respóndele como su mentora GENY PRO siguiendo estrictamente el protocolo GENY COMPLIANT.",
    });
  }

  messages.push({
    role: "user",
    content: userParts.length > 0 ? userParts : effectiveUserText,
  });

  // 4. Invocar el motor seleccionado (Gemini con cascada automática + respaldo cruzado a Claude si hay llave configurada)
  let effectiveProvider: "gemini" | "claude" = provider;
  let modelId =
    provider === "claude" ? settings.claude_model : settings.gemini_model;

  const geminiMaxTokens = wantsDeepDetail ? 1950 : 1250;
  const claudeMaxTokens = wantsDeepDetail ? 1200 : 750;

  let aiResult;
  if (provider === "claude") {
    aiResult = await generateText({
      model: anthropic(modelId),
      messages: [
        {
          role: "system",
          content: fullSystemPrompt,
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral" } },
          },
        },
        ...messages,
      ],
      maxTokens: claudeMaxTokens,
      temperature: 0.4,
    });
  } else {
    const candidateModels = Array.from(
      new Set([
        settings.gemini_model,
        "gemini-3.8-flash",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
      ])
    );

    let lastErr: unknown = null;
    for (const candidate of candidateModels) {
      try {
        modelId = candidate;
        aiResult = await generateText({
          model: google(candidate),
          system: fullSystemPrompt,
          messages,
          maxTokens: geminiMaxTokens,
          temperature: 0.4,
          maxRetries: 0,
          ...(candidate !== "gemini-3.5-flash-lite"
            ? {
                providerOptions: {
                  google: {
                    thinkingConfig: { thinkingBudget: 256 },
                  },
                },
              }
            : {}),
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(
          `[GENY BRAIN FAILOVER] ${candidate} falló, probando siguiente modelo...`
        );
      }
    }

    // Respaldo automático a Anthropic Claude si Google Gemini falla (ej. saldo agotado 402) y ANTHROPIC_API_KEY está configurada
    if (
      !aiResult &&
      Boolean(process.env.ANTHROPIC_API_KEY) &&
      !(inputType === "audio" && effectiveUserText === "[Nota de voz del alumno]")
    ) {
      try {
        effectiveProvider = "claude";
        modelId = settings.claude_model || "claude-sonnet-4-5";
        aiResult = await generateText({
          model: anthropic(modelId),
          messages: [
            {
              role: "system",
              content: fullSystemPrompt,
              providerOptions: {
                anthropic: { cacheControl: { type: "ephemeral" } },
              },
            },
            ...messages,
          ],
          maxTokens: 1200,
          temperature: 0.45,
        });
        lastErr = null;
      } catch (claudeErr) {
        console.error("[GENY CLAUDE CROSS-FAILOVER ERROR]", claudeErr);
      }
    }

    if (!aiResult && lastErr) {
      throw lastErr;
    }
  }

  if (!aiResult) {
    throw new Error("No se obtuvo respuesta del modelo de IA.");
  }

  const replyText = stripNonReplayUrls(
    aiResult.text.trim().replace(/`(https?:\/\/[^\s`]+)`/gi, "$1"),
    { allowSupportLinks: true }
  ).trim();
  const latencyMs = Date.now() - startedAt;

  const tokensIn = aiResult.usage?.promptTokens ?? 0;
  const tokensOut = aiResult.usage?.completionTokens ?? 0;

  const googleUsage = (
    aiResult.providerMetadata?.google as
      | { usageMetadata?: { thoughtsTokenCount?: number } }
      | undefined
  )?.usageMetadata;
  const anthropicMeta = aiResult.providerMetadata?.anthropic as
    | {
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
      }
    | undefined;

  const thoughtsTokens =
    effectiveProvider === "gemini"
      ? (googleUsage?.thoughtsTokenCount ??
        (modelId.includes("lite") ? 0 : 256))
      : 0;
  const cachedInputTokens = anthropicMeta?.cacheReadInputTokens ?? 0;
  const cacheWriteTokens = anthropicMeta?.cacheCreationInputTokens ?? 0;

  const estimatedCostUsd = calculateMessageCostUsd({
    provider: effectiveProvider,
    modelId,
    inputType,
    tokensIn,
    tokensOut,
    thoughtsTokens,
    cachedInputTokens,
    cacheWriteTokens,
    pricingOverrides: settings.pricing_overrides,
  });

  const storedUserMessage =
    effectiveUserText.length > 14_000
      ? `${effectiveUserText.slice(0, 14_000)}\n...[Contenido truncado en historial]...`
      : effectiveUserText;

  // 5. Guardar mensaje + métricas + costo estimado USD + banderas de auditoría semanal + actualizar last_seen_at
  await Promise.all([
    supabase.from("geny_messages").insert({
      user_id: user.id,
      channel,
      input_type: inputType,
      user_message: storedUserMessage,
      assistant_response: replyText,
      provider_used: effectiveProvider,
      model_used: modelId,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      thoughts_tokens: thoughtsTokens,
      cached_tokens: cachedInputTokens,
      estimated_cost_usd: estimatedCostUsd,
      latency_ms: latencyMs,
      needs_human_review: guardrail.needsHumanReview,
      review_reason: guardrail.reviewReason,
    }),
    supabase
      .from("geny_users")
      .update({ last_seen_at: new Date().toISOString() })
      .eq("id", user.id),
  ]);

  return {
    replyText,
    providerUsed: effectiveProvider,
    modelUsed: modelId,
    needsHumanReview: guardrail.needsHumanReview,
  };
}

