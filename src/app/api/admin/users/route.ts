import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth/admin-session";
import {
  GenyUser,
  MembershipStatus,
  PlanTier,
  getGenySettings,
  getSupabaseAdmin,
} from "@/lib/supabase/admin";
import {
  generateUniqueActivationCode,
  normalizePhoneE164,
} from "@/lib/auth/device-gate";
import { sendMemberWelcomeEmail } from "@/lib/auth/email-otp";
import {
  appendGhlContactNote,
  buildGhlManualCodeNote,
  buildGhlWelcomeNote,
} from "@/lib/channels/ghl";

function getOneMonthFromNowIso(): string {
  const d = new Date();
  d.setMonth(d.getMonth() + 1);
  return d.toISOString();
}

function getOneYearFromNowIso(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString();
}

function parseFlexibleDateIso(raw?: string | null): {
  valid: boolean;
  iso: string | null;
} {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { valid: true, iso: null };

  // Formato YYYY-MM-DD o YYYY/MM/DD
  const isoMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
    if (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    ) {
      return { valid: true, iso: dt.toISOString() };
    }
    return { valid: false, iso: null };
  }

  // Formato latinoamericano común en Excel: DD/MM/YYYY o DD-MM-YYYY
  const latamMatch = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (latamMatch) {
    const d = Number(latamMatch[1]);
    const m = Number(latamMatch[2]);
    const y = Number(latamMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
    if (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    ) {
      return { valid: true, iso: dt.toISOString() };
    }
    return { valid: false, iso: null };
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return { valid: true, iso: new Date(parsedMs).toISOString() };
  }

  return { valid: false, iso: null };
}

function splitCsvCells(line: string): string[] {
  if (line.includes("\t")) {
    return line.split("\t").map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim());
  }

  let commas = 0;
  let semicolons = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") commas++;
      else if (ch === ";") semicolons++;
    }
  }

  const delimiter = semicolons > commas ? ";" : ",";
  const cells: string[] = [];
  let current = "";
  inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function resolvePlanExpiration(
  plan: PlanTier,
  rawExpiresAt?: string | null,
  requireAdminDate = true
): { ok: true; expiresAtIso: string | null } | { ok: false; error: string } {
  if (plan === "equipo") {
    // Equipo INGRESARIOS: siempre permanente
    return { ok: true, expiresAtIso: null };
  }

  if (plan === "mensual") {
    // Mensual: 1 mes después de la fecha actual
    return { ok: true, expiresAtIso: getOneMonthFromNowIso() };
  }

  const parsedDate = parseFlexibleDateIso(rawExpiresAt);
  if (!parsedDate.valid) {
    return {
      ok: false,
      error:
        "Formato de fecha inválido. Usa AAAA-MM-DD (ej. 2027-01-31) o DD/MM/AAAA.",
    };
  }

  if (plan === "anual" || plan === "capitan") {
    return {
      ok: true,
      expiresAtIso: parsedDate.iso ?? getOneYearFromNowIso(),
    };
  }

  // Reto y VIP / Becado: Fecha de vencimiento seteada por el admin
  if (!parsedDate.iso) {
    if (requireAdminDate) {
      return {
        ok: false,
        error:
          plan === "reto"
            ? "En el plan Reto debes seleccionar la fecha de vencimiento."
            : "En el plan VIP / Becado debes seleccionar la fecha de vencimiento.",
      };
    }
    return { ok: true, expiresAtIso: null };
  }

  return { ok: true, expiresAtIso: parsedDate.iso };
}

export async function POST(req: NextRequest) {
  if (!(await isAdminAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  await getGenySettings();
  const supabase = getSupabaseAdmin();
  const body = (await req.json()) as {
    mode?: "single" | "csv";
    email?: string;
    full_name?: string;
    whatsapp_phone?: string;
    plan_tier?: PlanTier;
    membership_status?: MembershipStatus;
    expires_at?: string | null;
    admin_notes?: string;
    csvText?: string;
    sendWelcomeEmails?: boolean;
  };

  if (body.mode === "csv" && body.csvText) {
    // Columnas soportadas (separadas por coma, punto y coma de Excel ES, o tabulación):
    // email, nombre_opcional, telefono_opcional, plan_opcional, vencimiento_opcional, notas_opcional
    const rawLines = body.csvText
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    interface ParsedCsvMember {
      email: string;
      fullName: string | null;
      phone: string | null;
      plan: PlanTier;
      hasExplicitDate: boolean;
      expiresAtIso: string | null;
      notes: string | null;
    }

    const dedupedByEmail = new Map<string, ParsedCsvMember>();
    let skippedInvalid = 0;
    let duplicatesMerged = 0;

    for (let idx = 0; idx < rawLines.length; idx++) {
      const cells = splitCsvCells(rawLines[idx]);
      const rawEmail = (cells[0] || "").trim().toLowerCase();
      const rawName = (cells[1] || "").trim();
      const rawPhone = (cells[2] || "").trim();
      const rawPlan = (cells[3] || "").trim();
      const rawExp = (cells[4] || "").trim();
      const rawNotes = (cells[5] || "").trim();

      // Omitir encabezado si la primera fila es "email", "correo", etc.
      if (
        idx === 0 &&
        !rawEmail.includes("@") &&
        /^(email|e-mail|correo|mail|usuario|alumno)/i.test(rawEmail)
      ) {
        continue;
      }

      if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        skippedInvalid++;
        continue;
      }

      const phone = rawPhone ? normalizePhoneE164(rawPhone) : null;
      const normRawPlan = rawPlan
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      const plan: PlanTier = [
        "reto",
        "mensual",
        "anual",
        "capitan",
        "vip",
        "equipo",
      ].includes(normRawPlan)
        ? (normRawPlan as PlanTier)
        : "reto";

      const parsedCsvDate = parseFlexibleDateIso(rawExp || null);
      let expiresAtIso: string | null = null;
      if (plan === "equipo") {
        expiresAtIso = null;
      } else if (parsedCsvDate.valid && parsedCsvDate.iso) {
        expiresAtIso = parsedCsvDate.iso;
      } else if (plan === "anual" || plan === "capitan" || plan === "vip") {
        expiresAtIso = getOneYearFromNowIso();
      } else {
        // reto y mensual sin fecha explícita en el CSV -> +1 mes por seguridad (evita cuentas Reto permanentes por omisión)
        expiresAtIso = getOneMonthFromNowIso();
      }

      if (dedupedByEmail.has(rawEmail)) {
        duplicatesMerged++;
      }

      dedupedByEmail.set(rawEmail, {
        email: rawEmail,
        fullName: rawName || null,
        phone,
        plan,
        hasExplicitDate: Boolean(rawExp && parsedCsvDate.valid && parsedCsvDate.iso),
        expiresAtIso,
        notes: rawNotes || null,
      });
    }

    const parsedMembers = Array.from(dedupedByEmail.values());
    if (parsedMembers.length === 0) {
      return NextResponse.json(
        {
          error:
            "No se detectó ninguna fila con un correo electrónico válido en la primera columna.",
        },
        { status: 400 }
      );
    }

    // Precargar usuarios existentes y códigos activos en memoria para importación rápida en lotes
    const existingByEmail = new Map<
      string,
      {
        id: string;
        full_name: string | null;
        expires_at: string | null;
        membership_status: MembershipStatus;
        activation_code: string | null;
        whatsapp_phone: string | null;
        whatsapp_bound_at: string | null;
        admin_notes: string | null;
        ghl_contact_id: string | null;
      }
    >();

    const allEmails = parsedMembers.map((m) => m.email);
    for (let i = 0; i < allEmails.length; i += 200) {
      const emailChunk = allEmails.slice(i, i + 200);
      const { data: existingRows } = await supabase
        .from("geny_users")
        .select(
          "id, email, full_name, expires_at, membership_status, activation_code, whatsapp_phone, whatsapp_bound_at, admin_notes, ghl_contact_id"
        )
        .in("email", emailChunk);

      for (const row of existingRows || []) {
        existingByEmail.set(String(row.email).toLowerCase(), {
          id: row.id as string,
          full_name: (row.full_name as string | null) ?? null,
          expires_at: (row.expires_at as string | null) ?? null,
          membership_status: row.membership_status as MembershipStatus,
          activation_code: (row.activation_code as string | null) ?? null,
          whatsapp_phone: (row.whatsapp_phone as string | null) ?? null,
          whatsapp_bound_at: (row.whatsapp_bound_at as string | null) ?? null,
          admin_notes: (row.admin_notes as string | null) ?? null,
          ghl_contact_id: (row.ghl_contact_id as string | null) ?? null,
        });
      }
    }

    const usedCodes = new Set<string>();
    const { data: codeRows } = await supabase
      .from("geny_users")
      .select("activation_code")
      .not("activation_code", "is", null);
    for (const r of codeRows || []) {
      if (r.activation_code) usedCodes.add(String(r.activation_code));
    }

    const pickUniqueMemoryCode = (): string => {
      for (let attempt = 0; attempt < 25; attempt++) {
        const candidate = String(crypto.randomInt(100000, 999999));
        if (!usedCodes.has(candidate)) {
          usedCodes.add(candidate);
          return candidate;
        }
      }
      return String(crypto.randomInt(100000, 999999));
    };

    const nowIso = new Date().toISOString();
    const upsertRows = parsedMembers.map((m) => {
      const existing = existingByEmail.get(m.email);
      const activationCode =
        existing?.activation_code || pickUniqueMemoryCode();
      const nextPhone = m.phone || existing?.whatsapp_phone || null;
      const nextPhoneBoundAt = m.phone
        ? nowIso
        : existing?.whatsapp_bound_at || null;
      const nextExpiresAt =
        m.plan === "equipo"
          ? null
          : m.hasExplicitDate
            ? m.expiresAtIso
            : existing?.expires_at || m.expiresAtIso;

      return {
        email: m.email,
        full_name: m.fullName || existing?.full_name || null,
        whatsapp_phone: nextPhone,
        whatsapp_bound_at: nextPhoneBoundAt,
        plan_tier: m.plan,
        membership_status: "active" as MembershipStatus,
        billing_source: "csv",
        activation_code: activationCode,
        expires_at: nextExpiresAt,
        admin_notes: m.notes || existing?.admin_notes || null,
        updated_at: nowIso,
      };
    });

    let imported = 0;
    for (let i = 0; i < upsertRows.length; i += 100) {
      const batch = upsertRows.slice(i, i + 100);
      const { data: upsertedBatch, error } = await supabase
        .from("geny_users")
        .upsert(batch, { onConflict: "email" })
        .select("id, email, full_name, activation_code, ghl_contact_id");

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      imported += (upsertedBatch || []).length;

      if (body.sendWelcomeEmails && upsertedBatch) {
        for (const saved of upsertedBatch) {
          const prev = existingByEmail.get(String(saved.email).toLowerCase());
          if (!prev || prev.membership_status !== "active") {
            const emailRes = await sendMemberWelcomeEmail({
              to: saved.email as string,
              fullName: (saved.full_name as string | null) ?? null,
            });
            await appendGhlContactNote({
              ghlContactId: (saved.ghl_contact_id as string | null) ?? null,
              email: saved.email as string,
              userId: saved.id as string,
              noteBody: buildGhlWelcomeNote({
                email: saved.email as string,
                delivered: emailRes.delivered,
                activationCode: (saved.activation_code as string | null) ?? null,
                resendId: emailRes.resendId,
              }),
            });
          }
        }
      }
    }

    return NextResponse.json({
      ok: true,
      imported,
      skippedInvalid,
      duplicatesMerged,
    });
  }

  if (!body.email || !body.email.includes("@")) {
    return NextResponse.json(
      { error: "Ingresa un correo electrónico válido." },
      { status: 400 }
    );
  }

  const selectedPlan: PlanTier = body.plan_tier || "reto";
  const expResolution = resolvePlanExpiration(
    selectedPlan,
    body.expires_at,
    true
  );

  if (!expResolution.ok) {
    return NextResponse.json({ error: expResolution.error }, { status: 400 });
  }

  const cleanPhone = body.whatsapp_phone?.trim()
    ? normalizePhoneE164(body.whatsapp_phone)
    : null;

  const cleanEmail = body.email.trim().toLowerCase();
  const { data: existingBefore } = await supabase
    .from("geny_users")
    .select("id, membership_status, activation_code")
    .eq("email", cleanEmail)
    .maybeSingle<{
      id: string;
      membership_status: MembershipStatus;
      activation_code: string | null;
    }>();

  const nextStatus: MembershipStatus = body.membership_status || "active";
  const activationCode =
    existingBefore?.activation_code ||
    (await generateUniqueActivationCode(supabase));

  const { data, error } = await supabase
    .from("geny_users")
    .upsert(
      {
        email: cleanEmail,
        full_name: body.full_name?.trim() || null,
        plan_tier: selectedPlan,
        membership_status: nextStatus,
        billing_source: "manual",
        activation_code: activationCode,
        expires_at: expResolution.expiresAtIso,
        admin_notes: body.admin_notes?.trim() || null,
        ...(cleanPhone
          ? {
              whatsapp_phone: cleanPhone,
              whatsapp_bound_at: new Date().toISOString(),
            }
          : {}),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "email" }
    )
    .select("*")
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  if (
    nextStatus === "active" &&
    (!existingBefore || existingBefore.membership_status !== "active")
  ) {
    const emailRes = await sendMemberWelcomeEmail({
      to: cleanEmail,
      fullName: body.full_name?.trim() || null,
    });
    await appendGhlContactNote({
      ghlContactId: (data as GenyUser).ghl_contact_id,
      email: cleanEmail,
      userId: (data as GenyUser).id,
      noteBody: buildGhlWelcomeNote({
        email: cleanEmail,
        delivered: emailRes.delivered,
        activationCode,
        resendId: emailRes.resendId,
      }),
    });
  }

  return NextResponse.json({ ok: true, user: data });
}

export async function PATCH(req: NextRequest) {
  if (!(await isAdminAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  await getGenySettings();
  const supabase = getSupabaseAdmin();
  const body = (await req.json()) as {
    userId: string;
    action?:
      | "update_fields"
      | "unlink_whatsapp"
      | "unlink_telegram"
      | "reset_swap_cooldown"
      | "regenerate_activation_code";
    email?: string;
    full_name?: string | null;
    whatsapp_phone?: string | null;
    telegram_id?: string | null;
    telegram_username?: string | null;
    membership_status?: MembershipStatus;
    suspended_reason?: string | null;
    plan_tier?: PlanTier;
    expires_at?: string | null;
    daily_message_override?: number | null;
    admin_notes?: string | null;
  };

  if (!body.userId) {
    return NextResponse.json({ error: "Falta userId" }, { status: 400 });
  }

  const { data: currentUser } = await supabase
    .from("geny_users")
    .select("*")
    .eq("id", body.userId)
    .single<GenyUser>();

  if (!currentUser) {
    return NextResponse.json(
      { error: "Usuario no encontrado" },
      { status: 404 }
    );
  }

  const nowIso = new Date().toISOString();

  if (body.action === "unlink_whatsapp") {
    const previousPhone = currentUser.whatsapp_phone;
    if (previousPhone) {
      await supabase.from("geny_device_history").insert({
        user_id: currentUser.id,
        channel: "whatsapp",
        previous_identifier: previousPhone,
        new_identifier: null,
        action_type: "admin_reset",
        previous_status: "revoked",
        reason: "Desvinculación manual desde Panel Admin",
      });
      await supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("channel", "whatsapp")
        .eq("sender_identifier", previousPhone);
    }
    await Promise.all([
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("target_user_id", currentUser.id),
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("candidate_email", currentUser.email),
    ]);

    const freshCode = await generateUniqueActivationCode(supabase);
    const { data: updatedUser, error: updateErr } = await supabase
      .from("geny_users")
      .update({
        whatsapp_phone: null,
        whatsapp_bound_at: null,
        whatsapp_last_swap_at: null,
        activation_code: freshCode,
        updated_at: nowIso,
      })
      .eq("id", currentUser.id)
      .select("*")
      .single<GenyUser>();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 400 });
    }

    await appendGhlContactNote({
      ghlContactId: currentUser.ghl_contact_id,
      email: currentUser.email,
      userId: currentUser.id,
      noteBody: buildGhlManualCodeNote({
        email: currentUser.email,
        activationCode: freshCode,
        reason: "unlinked_whatsapp",
        previousIdentifier: previousPhone,
      }),
    });

    return NextResponse.json({
      ok: true,
      user: updatedUser,
      activation_code: freshCode,
      had_device: Boolean(previousPhone),
      previous_identifier: previousPhone,
    });
  }

  if (body.action === "unlink_telegram") {
    const previousTelegramId = currentUser.telegram_id;
    const previousTelegramLabel = previousTelegramId
      ? currentUser.telegram_username
        ? `@${currentUser.telegram_username} (ID ${previousTelegramId})`
        : previousTelegramId
      : null;

    if (previousTelegramId) {
      await supabase.from("geny_device_history").insert({
        user_id: currentUser.id,
        channel: "telegram",
        previous_identifier: previousTelegramId,
        new_identifier: null,
        action_type: "admin_reset",
        previous_status: "revoked",
        reason: currentUser.telegram_username
          ? `Desvinculación manual desde Panel Admin (@${currentUser.telegram_username})`
          : "Desvinculación manual desde Panel Admin",
        metadata: {
          telegram_username: currentUser.telegram_username ?? null,
        },
      });
      await supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("channel", "telegram")
        .eq("sender_identifier", previousTelegramId);
    }
    await Promise.all([
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("target_user_id", currentUser.id),
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("candidate_email", currentUser.email),
    ]);

    const freshCode = await generateUniqueActivationCode(supabase);
    const { data: updatedUser, error: updateErr } = await supabase
      .from("geny_users")
      .update({
        telegram_id: null,
        telegram_username: null,
        telegram_bound_at: null,
        telegram_last_swap_at: null,
        activation_code: freshCode,
        updated_at: nowIso,
      })
      .eq("id", currentUser.id)
      .select("*")
      .single<GenyUser>();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 400 });
    }

    await appendGhlContactNote({
      ghlContactId: currentUser.ghl_contact_id,
      email: currentUser.email,
      userId: currentUser.id,
      noteBody: buildGhlManualCodeNote({
        email: currentUser.email,
        activationCode: freshCode,
        reason: "unlinked_telegram",
        previousIdentifier: previousTelegramLabel,
      }),
    });

    return NextResponse.json({
      ok: true,
      user: updatedUser,
      activation_code: freshCode,
      had_device: Boolean(previousTelegramId),
      previous_identifier: previousTelegramLabel,
    });
  }

  if (body.action === "reset_swap_cooldown") {
    const { data: updatedUser, error: updateErr } = await supabase
      .from("geny_users")
      .update({
        whatsapp_last_swap_at: null,
        telegram_last_swap_at: null,
        updated_at: nowIso,
      })
      .eq("id", currentUser.id)
      .select("*")
      .single<GenyUser>();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 400 });
    }

    return NextResponse.json({ ok: true, user: updatedUser });
  }

  if (body.action === "regenerate_activation_code") {
    const freshCode = await generateUniqueActivationCode(supabase);
    await Promise.all([
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("target_user_id", currentUser.id),
      supabase
        .from("geny_auth_sessions")
        .delete()
        .eq("candidate_email", currentUser.email),
    ]);

    const { data: updatedUser, error: updateErr } = await supabase
      .from("geny_users")
      .update({
        activation_code: freshCode,
        updated_at: nowIso,
      })
      .eq("id", currentUser.id)
      .select("*")
      .single<GenyUser>();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 400 });
    }

    await appendGhlContactNote({
      ghlContactId: currentUser.ghl_contact_id,
      email: currentUser.email,
      userId: currentUser.id,
      noteBody: buildGhlManualCodeNote({
        email: currentUser.email,
        activationCode: freshCode,
        reason: "regenerated",
      }),
    });

    return NextResponse.json({
      ok: true,
      user: updatedUser,
      activation_code: freshCode,
    });
  }

  const updates: Record<string, unknown> = { updated_at: nowIso };

  if (body.email !== undefined) {
    const cleanEmail = body.email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      return NextResponse.json(
        { error: "Ingresa un correo electrónico válido." },
        { status: 400 }
      );
    }
    updates.email = cleanEmail;
  }

  if (body.full_name !== undefined) {
    updates.full_name = body.full_name?.trim() || null;
  }

  if (body.whatsapp_phone !== undefined) {
    const cleanPhone = body.whatsapp_phone?.trim()
      ? normalizePhoneE164(body.whatsapp_phone)
      : null;
    if (cleanPhone !== currentUser.whatsapp_phone) {
      if (currentUser.whatsapp_phone) {
        await supabase.from("geny_device_history").insert({
          user_id: currentUser.id,
          channel: "whatsapp",
          previous_identifier: currentUser.whatsapp_phone,
          new_identifier: cleanPhone,
          action_type: "admin_reset",
          previous_status: "revoked",
          reason: "Edición manual de teléfono desde Panel Admin",
        });
      }
      updates.whatsapp_phone = cleanPhone;
      updates.whatsapp_bound_at = cleanPhone ? nowIso : null;
    }
  }

  if (body.telegram_id !== undefined) {
    const cleanTgId = body.telegram_id?.trim() || null;
    if (cleanTgId !== currentUser.telegram_id) {
      if (currentUser.telegram_id) {
        await supabase.from("geny_device_history").insert({
          user_id: currentUser.id,
          channel: "telegram",
          previous_identifier: currentUser.telegram_id,
          new_identifier: cleanTgId,
          action_type: "admin_reset",
          previous_status: "revoked",
          reason: "Edición manual de Telegram ID desde Panel Admin",
          metadata: {
            telegram_username: currentUser.telegram_username ?? null,
          },
        });
      }
      updates.telegram_id = cleanTgId;
      updates.telegram_bound_at = cleanTgId ? nowIso : null;
      if (!cleanTgId) {
        updates.telegram_username = null;
        updates.telegram_last_swap_at = null;
      }
    }
  }

  if (
    body.telegram_username !== undefined &&
    updates.telegram_id !== null
  ) {
    updates.telegram_username =
      body.telegram_username?.trim().replace(/^@/, "") || null;
  }

  if (body.membership_status) {
    updates.membership_status = body.membership_status;
    updates.suspended_at =
      body.membership_status === "suspended" ? nowIso : null;
    if (body.suspended_reason !== undefined) {
      updates.suspended_reason = body.suspended_reason;
    }
  }

  if (body.plan_tier) {
    updates.plan_tier = body.plan_tier;
    const expResolution = resolvePlanExpiration(
      body.plan_tier,
      body.expires_at,
      true
    );
    if (!expResolution.ok) {
      return NextResponse.json({ error: expResolution.error }, { status: 400 });
    }
    updates.expires_at = expResolution.expiresAtIso;
  } else if (body.expires_at !== undefined) {
    updates.expires_at = body.expires_at
      ? new Date(body.expires_at).toISOString()
      : null;
  }

  if (body.daily_message_override !== undefined) {
    updates.daily_message_override = body.daily_message_override;
  }
  if (body.admin_notes !== undefined) {
    updates.admin_notes = body.admin_notes;
  }

  const { error } = await supabase
    .from("geny_users")
    .update(updates)
    .eq("id", currentUser.id);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest) {
  if (!(await isAdminAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Falta id" }, { status: 400 });
  }
  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from("geny_users").delete().eq("id", id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}
