import crypto from "crypto";
import { NextRequest, NextResponse, after } from "next/server";
import { generateText } from "ai";
import { google } from "@ai-sdk/google";
import {
  getGenySettings,
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase/admin";
import {
  indexKnowledgeDocument,
  logRagUsageEvent,
  stripNonReplayUrls,
} from "@/lib/geny/rag";

export const maxDuration = 300;

const MONTHS_ES = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

function safeCompareSecret(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected.trim());
  const b = Buffer.from(candidate.trim());
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function asCleanString(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return "";
}

function slugifyKey(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
}

function parseFlexibleSessionDate(rawDate: string): {
  ok: true;
  yyyyMmDd: string;
  ddMmYyyy: string;
  yearMonth: string;
  year: string;
  monthNameEs: string;
} | { ok: false; error: string } {
  const clean = rawDate.trim();
  let yearNum = 0;
  let monthNum = 0;
  let dayNum = 0;

  const isoMatch = clean.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  const latamMatch = clean.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);

  if (isoMatch) {
    yearNum = Number(isoMatch[1]);
    monthNum = Number(isoMatch[2]);
    dayNum = Number(isoMatch[3]);
  } else if (latamMatch) {
    dayNum = Number(latamMatch[1]);
    monthNum = Number(latamMatch[2]);
    yearNum = Number(latamMatch[3]);
  } else {
    const parsed = new Date(clean);
    if (!Number.isNaN(parsed.getTime())) {
      yearNum = parsed.getUTCFullYear();
      monthNum = parsed.getUTCMonth() + 1;
      dayNum = parsed.getUTCDate();
    }
  }

  if (
    yearNum < 2020 ||
    yearNum > 2100 ||
    monthNum < 1 ||
    monthNum > 12 ||
    dayNum < 1 ||
    dayNum > 31
  ) {
    return {
      ok: false,
      error:
        "Formato de 'date' inválido. Envía YYYY-MM-DD (ej. '2026-12-02') o DD/MM/YYYY.",
    };
  }

  const yyyy = String(yearNum);
  const mm = String(monthNum).padStart(2, "0");
  const dd = String(dayNum).padStart(2, "0");

  return {
    ok: true,
    yyyyMmDd: `${yyyy}-${mm}-${dd}`,
    ddMmYyyy: `${dd}/${mm}/${yyyy}`,
    yearMonth: `${yyyy}-${mm}`,
    year: yyyy,
    monthNameEs: MONTHS_ES[monthNum - 1],
  };
}

function inferSessionType(params: {
  explicitType: string;
  title: string;
  replayUrl: string;
}): string {
  if (params.explicitType) {
    return params.explicitType.trim();
  }
  const combined = `${params.title} ${params.replayUrl}`.toLowerCase();
  if (combined.includes("tinyurl.com/pre") || combined.includes("premercado") || combined.includes("pre-mercado")) {
    return "Premercado";
  }
  if (combined.includes("tinyurl.com/pos") || combined.includes("posmercado") || combined.includes("postmercado")) {
    return "Posmercado";
  }
  if (combined.includes("tinyurl.com/ent") || combined.includes("entrenamiento")) {
    return "Entrenamiento";
  }
  return "Entrenamiento";
}

function sanitizeReplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/^`+|`+$/g, "");
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) return "";
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("tradingview.com") ||
    lower.includes("tools.ingresarios.net") ||
    lower.includes("ingresarios.com")
  ) {
    return "";
  }
  return trimmed;
}

async function distillTranscriptToStructuredMarkdown(params: {
  rawTranscript: string;
  sessionType: string;
  ddMmYyyy: string;
  programLabel: string;
  title?: string;
  mentor?: string;
}): Promise<string> {
  const cleanedInput = stripNonReplayUrls(params.rawTranscript).trim();
  if (cleanedInput.length < 1200) {
    return cleanedInput;
  }

  // Recorte seguro hasta ~240,000 caracteres (~60k tokens, cubre holgadamente sesiones de 2+ horas)
  const boundedTranscript = cleanedInput.slice(0, 240_000);

  const systemInstruction =
    `Eres el redactor técnico senior de la Base de Conocimiento Oficial de GENY PRO (academia de trading e inversión INGRESARIOS).\n` +
    `Tu tarea es convertir la transcripción hablada en bruto de una sesión en vivo en una MINUTA TÉCNICA ESTRUCTURADA, exhaustiva, fiel y libre de relleno conversacional.\n\n` +
    `REGLAS ESTRICTAS DE FORMATO Y CONTENIDO:\n` +
    `1. NO escribas encabezados de nivel 1 (#) ni de nivel 2 (##). Usa ÚNICAMENTE subencabezados de nivel 3 (###) y viñetas para organizar las secciones internas.\n` +
    `2. Elimina saludos largos, pruebas de micrófono ("¿me escuchan?"), muletillas y charla irrelevante, PERO conserva el 100% del valor técnico y pedagógico:\n` +
    `   - Activos / tickers analizados (ej. SPY, QQQ, NVDA, TSLA, futuros, opciones, etc.) y el contexto estructural observado.\n` +
    `   - Conceptos y reglas aplicadas del ecosistema INGRESARIOS: Método PEDEM, La Rueda (Cash-Secured Puts, Covered Calls, strikes, deltas, primas, rolls/ajustes), Reditum Sniper / Sniper Ultra (POCs, clústeres), GenyTrend, gestión de riesgo y psicotrading.\n` +
    `   - Dudas relevantes de los alumnos y las respuestas/criterios dados por el mentor.\n` +
    `   - Tareas, advertencias operativas o acuerdos para próximas sesiones.\n` +
    `3. PROTOCOLO GENY COMPLIANT: Redacta todo en tono educativo y de estudio de criterios (nunca como recomendación financiera ni promesa de ganancias). No incluyas enlaces a TradingView ni landings comerciales.\n` +
    `4. Corrige errores fonéticos típicos del transcriptor automático (ej. si el audio transcribió mal "PEDEM", "Reditum Sniper", "GenyTrend", "POC", "Covered Call", "Put", "Strike", "Roll", escríbelos con su término técnico correcto).`;

  const userPrompt =
    `Convierte la siguiente transcripción de sesión en una minuta técnica detallada en Markdown (usando solo subencabezados ###):\n` +
    `- Programa: ${params.programLabel}\n` +
    `- Tipo de sesión: ${params.sessionType}\n` +
    `- Fecha: ${params.ddMmYyyy}\n` +
    (params.title ? `- Tema / Título: ${params.title}\n` : "") +
    (params.mentor ? `- Mentor: ${params.mentor}\n` : "") +
    `\n--- TRANSCRIPCIÓN DE LA SESIÓN ---\n${boundedTranscript}`;

  const candidateModels = [
    "gemini-3.8-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
  ];

  for (const modelId of candidateModels) {
    try {
      const res = await generateText({
        model: google(modelId),
        system: systemInstruction,
        prompt: userPrompt,
        maxTokens: 6000,
        temperature: 0.2,
      });

      const distilled = stripNonReplayUrls(res.text || "")
        .replace(/(^|\n)##\s+/g, "$1### ")
        .replace(/(^|\n)#\s+/g, "$1### ")
        .trim();

      if (distilled.length >= 200) {
        await logRagUsageEvent({
          operationType: "session_webhook_distill",
          modelUsed: modelId,
          label: `${params.programLabel} · ${params.sessionType} ${params.ddMmYyyy}`,
          llmTokensIn: res.usage?.promptTokens ?? 0,
          llmTokensOut: res.usage?.completionTokens ?? 0,
        });
        return distilled;
      }
    } catch (err) {
      console.warn(`[SESSION WEBHOOK DISTILL FAILOVER] ${modelId}:`, err);
    }
  }

  // Fallback seguro si todos los modelos fallan temporalmente: guardar transcripción limpia sin perder datos
  return boundedTranscript
    .replace(/(^|\n)##\s+/g, "$1### ")
    .replace(/(^|\n)#\s+/g, "$1### ")
    .trim();
}

function upsertSessionSectionInMonthlyDoc(params: {
  existingRawContent: string | null;
  monthlyHeaderTitle: string;
  yearMonth: string;
  sessionKey: string;
  sessionHeadingLine: string;
  sessionBlock: string;
}): string {
  const {
    existingRawContent,
    monthlyHeaderTitle,
    yearMonth,
    sessionKey,
    sessionHeadingLine,
    sessionBlock,
  } = params;

  if (!existingRawContent || !existingRawContent.trim()) {
    return (
      `# ${monthlyHeaderTitle}\n` +
      `**Período:** ${yearMonth}\n\n` +
      `---\n\n` +
      sessionBlock
    );
  }

  const normalized = existingRawContent.replace(/\r\n/g, "\n").trim();
  const parts = normalized
    .split(/(?:\n+---\s*)?\n+(?=##\s+)/)
    .map((p) => p.trim())
    .filter(Boolean);

  let docPreamble = "";
  const sections: string[] = [];

  for (const part of parts) {
    if (!part.startsWith("## ") && sections.length === 0 && docPreamble === "") {
      docPreamble = part;
    } else {
      sections.push(part);
    }
  }

  if (!docPreamble) {
    docPreamble = `# ${monthlyHeaderTitle}\n**Período:** ${yearMonth}`;
  }

  const keyMarker = `<!-- session_key:${sessionKey} -->`;
  const headingPrefix = sessionHeadingLine.split("—")[0].trim().toLowerCase();

  let replaced = false;
  const updatedSections = sections.map((sec) => {
    const firstLine = (sec.split("\n")[0] || "").trim().toLowerCase();
    if (sec.includes(keyMarker) || firstLine === headingPrefix) {
      replaced = true;
      return sessionBlock;
    }
    return sec;
  });

  if (!replaced) {
    updatedSections.push(sessionBlock);
  }

  return `${docPreamble}\n\n---\n\n${updatedSections.join("\n\n---\n\n")}`;
}

async function parseIncomingBody(
  req: NextRequest
): Promise<Record<string, unknown>> {
  const contentType = (req.headers.get("content-type") || "").toLowerCase();
  const rawText = await req.text();
  if (!rawText.trim()) return {};

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawText);
    const obj: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) obj[k] = v;
    return obj;
  }

  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "GENY PRO - Daily Session Transcript Ingestion Webhook",
    method: "POST",
    endpoint: "/api/webhooks/sessions",
  });
}

export async function POST(req: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase no configurado" },
      { status: 500 }
    );
  }

  await getGenySettings();
  const payload = await parseIncomingBody(req);

  const expectedSecret = process.env.KNOWLEDGE_WEBHOOK_SECRET?.trim();
  if (expectedSecret) {
    const headerSecret =
      req.headers.get("x-geny-secret") ||
      req.headers.get("x-knowledge-secret") ||
      "";
    const bearerSecret = (req.headers.get("authorization") || "").replace(
      /^Bearer\s+/i,
      ""
    );
    const querySecret = req.nextUrl.searchParams.get("secret") || "";
    const bodySecret =
      asCleanString(payload.secret) || asCleanString(payload.webhook_secret);

    const candidates = [
      headerSecret,
      bearerSecret,
      querySecret,
      bodySecret,
    ].filter(Boolean);

    const authorized = candidates.some((c) =>
      safeCompareSecret(expectedSecret, c)
    );
    if (!authorized) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "No autorizado: envía KNOWLEDGE_WEBHOOK_SECRET en el header x-geny-secret (o Authorization: Bearer <TOKEN>).",
        },
        { status: 401 }
      );
    }
  }

  const rawDate =
    asCleanString(payload.date) ||
    asCleanString(payload.session_date) ||
    asCleanString(payload.fecha);

  if (!rawDate) {
    return NextResponse.json(
      {
        ok: false,
        error: "El campo 'date' es obligatorio (ejemplo: '2026-12-02').",
      },
      { status: 400 }
    );
  }

  const parsedDate = parseFlexibleSessionDate(rawDate);
  if (!parsedDate.ok) {
    return NextResponse.json(
      { ok: false, error: parsedDate.error },
      { status: 400 }
    );
  }

  const rawTranscript =
    asCleanString(payload.transcript) ||
    asCleanString(payload.content) ||
    asCleanString(payload.text) ||
    asCleanString(payload.transcripcion) ||
    asCleanString(payload.raw_transcript);

  if (!rawTranscript || rawTranscript.length < 40) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "El campo 'transcript' es obligatorio y debe contener al menos 40 caracteres.",
      },
      { status: 400 }
    );
  }

  const rawProgram =
    asCleanString(payload.program) ||
    asCleanString(payload.group) ||
    asCleanString(payload.programa) ||
    asCleanString(payload.comunidad) ||
    "Tribu";
  const cleanProgram =
    rawProgram.replace(/^la\s+/i, "").trim() || "Tribu";

  const customTitle =
    asCleanString(payload.title) ||
    asCleanString(payload.session_title) ||
    asCleanString(payload.titulo);

  const replayUrl = sanitizeReplayUrl(
    asCleanString(payload.replay_url) ||
      asCleanString(payload.recording_url) ||
      asCleanString(payload.video_url) ||
      asCleanString(payload.url) ||
      asCleanString(payload.enlace)
  );

  const sessionType = inferSessionType({
    explicitType:
      asCleanString(payload.session_type) ||
      asCleanString(payload.type) ||
      asCleanString(payload.tipo) ||
      asCleanString(payload.tipo_sesion),
    title: customTitle,
    replayUrl,
  });

  const mentor =
    asCleanString(payload.mentor) ||
    asCleanString(payload.speaker) ||
    asCleanString(payload.instructor);

  const explicitSessionId =
    asCleanString(payload.session_id) ||
    asCleanString(payload.event_id) ||
    asCleanString(payload.external_id);

  const sessionKey = explicitSessionId
    ? slugifyKey(explicitSessionId)
    : `${parsedDate.yyyyMmDd}:${slugifyKey(sessionType)}`;

  const distill =
    payload.distill === false ||
    asCleanString(payload.distill).toLowerCase() === "false"
      ? false
      : true;

  const runSync =
    payload.sync === true ||
    asCleanString(payload.sync).toLowerCase() === "true";

  const isCapitanesProgram = cleanProgram
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .includes("capitan");
  const requestedCategory = isCapitanesProgram
    ? "capitanes"
    : asCleanString(payload.category) || "general";
  const documentTitle = `${parsedDate.yearMonth} - ${cleanProgram} - ${parsedDate.monthNameEs} de ${parsedDate.year}`;
  const monthlyHeaderTitle = `INGRESARIOS · ${cleanProgram.toUpperCase()} (${parsedDate.monthNameEs.toUpperCase()} ${parsedDate.year})`;
  const sessionHeadingLine =
    `## ${sessionType.toUpperCase()} · ${parsedDate.ddMmYyyy}` +
    (customTitle ? ` — ${customTitle}` : "");

  const supabaseInit = getSupabaseAdmin();
  const { data: createdLog } = await supabaseInit
    .from("geny_session_webhook_logs")
    .insert({
      session_key: sessionKey,
      session_date: parsedDate.ddMmYyyy,
      program: cleanProgram,
      session_type: sessionType,
      title: customTitle || null,
      mentor: mentor || null,
      replay_url: replayUrl || null,
      document_title: documentTitle,
      status: "processing",
      raw_chars: rawTranscript.length,
    })
    .select("id")
    .maybeSingle<{ id: string }>();

  const logId = createdLog?.id ?? null;

  const processIngestion = async () => {
    await getGenySettings();
    const supabase = getSupabaseAdmin();

    try {
      const bodyMarkdown = distill
        ? await distillTranscriptToStructuredMarkdown({
            rawTranscript,
            sessionType,
            ddMmYyyy: parsedDate.ddMmYyyy,
            programLabel: cleanProgram,
            title: customTitle || undefined,
            mentor: mentor || undefined,
          })
        : stripNonReplayUrls(rawTranscript)
            .replace(/(^|\n)##\s+/g, "$1### ")
            .replace(/(^|\n)#\s+/g, "$1### ")
            .trim();

      const metaLines: string[] = [
        sessionHeadingLine,
        `<!-- session_key:${sessionKey} -->`,
        `**Fecha:** ${parsedDate.ddMmYyyy} (${parsedDate.yyyyMmDd}) · **Programa:** ${cleanProgram}` +
          (mentor ? ` · **Mentor:** ${mentor}` : ""),
      ];
      if (replayUrl) {
        metaLines.push(`**Enlace de la sesión:** ${replayUrl}`);
      }

      const sessionBlock = `${metaLines.join("\n")}\n\n${bodyMarkdown}`;
      const safeCategory = slugifyKey(requestedCategory) || "general";

      const { data: rpcRows, error: rpcErr } = await supabase.rpc(
        "upsert_monthly_session_doc",
        {
          p_doc_title: documentTitle,
          p_category: safeCategory,
          p_monthly_header: monthlyHeaderTitle,
          p_year_month: parsedDate.yearMonth,
          p_session_key: sessionKey,
          p_session_block: sessionBlock,
        }
      );

      let docId = "";
      let finalCategory = safeCategory;
      let updatedRawContent = "";

      if (!rpcErr && Array.isArray(rpcRows) && rpcRows.length > 0) {
        docId = rpcRows[0].doc_id;
        finalCategory = rpcRows[0].final_category || safeCategory;
        updatedRawContent = rpcRows[0].updated_content;
      } else {
        // Fallback por si el RPC aún no existiera en algún entorno local
        const { data: existingDoc } = await supabase
          .from("geny_knowledge_documents")
          .select("id, title, category, raw_content")
          .eq("title", documentTitle)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle<{
            id: string;
            title: string;
            category: string;
            raw_content: string;
          }>();

        updatedRawContent = upsertSessionSectionInMonthlyDoc({
          existingRawContent: existingDoc?.raw_content ?? null,
          monthlyHeaderTitle,
          yearMonth: parsedDate.yearMonth,
          sessionKey,
          sessionHeadingLine,
          sessionBlock,
        });

        docId = existingDoc?.id ?? "";
        finalCategory = existingDoc?.category || safeCategory;

        if (existingDoc) {
          const { error: updErr } = await supabase
            .from("geny_knowledge_documents")
            .update({
              raw_content: updatedRawContent,
              is_active: true,
              updated_at: new Date().toISOString(),
            })
            .eq("id", existingDoc.id);
          if (updErr) {
            throw new Error(`Error actualizando documento mensual: ${updErr.message}`);
          }
        } else {
          const { data: inserted, error: insErr } = await supabase
            .from("geny_knowledge_documents")
            .insert({
              title: documentTitle,
              category: finalCategory,
              raw_content: updatedRawContent,
              is_active: true,
            })
            .select("id")
            .single<{ id: string }>();
          if (insErr || !inserted) {
            throw new Error(
              `Error creando documento mensual: ${insErr?.message || "desconocido"}`
            );
          }
          docId = inserted.id;
        }
      }

      // Re-leer la versión más reciente del documento mensual antes de vectorizar (por si otra sesión paralela se anexó milisegundos después)
      const { data: latestDocSnapshot } = await supabase
        .from("geny_knowledge_documents")
        .select("raw_content, category")
        .eq("id", docId)
        .maybeSingle<{ raw_content: string; category: string }>();

      const contentToIndex = latestDocSnapshot?.raw_content || updatedRawContent;
      const categoryToIndex = latestDocSnapshot?.category || finalCategory;

      const { chunksIndexed } = await indexKnowledgeDocument({
        documentId: docId,
        title: documentTitle,
        category: categoryToIndex,
        rawContent: contentToIndex,
      });

      if (logId) {
        await supabase
          .from("geny_session_webhook_logs")
          .update({
            status: "indexed",
            document_id: docId,
            distilled_chars: bodyMarkdown.length,
            chunks_indexed: chunksIndexed,
            completed_at: new Date().toISOString(),
          })
          .eq("id", logId);
      }

      return { documentId: docId, chunksIndexed };
    } catch (err) {
      if (logId) {
        await supabase
          .from("geny_session_webhook_logs")
          .update({
            status: "error",
            error_message:
              err instanceof Error ? err.message : "Error desconocido",
            completed_at: new Date().toISOString(),
          })
          .eq("id", logId);
      }
      throw err;
    }
  };

  if (runSync) {
    try {
      const res = await processIngestion();
      return NextResponse.json({
        ok: true,
        status: "indexed",
        document_id: res.documentId,
        document_title: documentTitle,
        session_key: sessionKey,
        session_heading: sessionHeadingLine,
        chunks_indexed: res.chunksIndexed,
      });
    } catch (err) {
      console.error("[SESSIONS WEBHOOK SYNC ERROR]", err);
      return NextResponse.json(
        {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Error procesando la transcripción.",
        },
        { status: 500 }
      );
    }
  }

  after(async () => {
    try {
      await processIngestion();
    } catch (err) {
      console.error("[SESSIONS WEBHOOK ASYNC ERROR]", err);
    }
  });

  return NextResponse.json({
    ok: true,
    status: "accepted_processing_in_background",
    document_title: documentTitle,
    session_key: sessionKey,
    session_heading: sessionHeadingLine,
    distill_enabled: distill,
  });
}
