import crypto from 'node:crypto';
import { getDb, type DbClient, type DbExecutor } from '@/lib/db';
import type {
  AssistantBookingDraft,
  AssistantSessionCollectedEntities,
  AssistantSessionLogEntry,
  AssistantSessionRecord,
  ClinicalUrgencyLevel,
  ConversationStage,
  PettaActionType,
  PreventiveHealthStatus,
  TriggeredRuleTrace,
  User,
} from '@/types';

export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 60 minutes

export class SessionConflictError extends Error {
  status: number;
  code: 'STALE_SESSION_STATE' | 'SESSION_EXPIRED' | 'INVALID_SESSION_TRANSITION';
  expectedVersion?: number;
  actualVersion?: number;

  constructor(
    message: string,
    code: 'STALE_SESSION_STATE' | 'SESSION_EXPIRED' | 'INVALID_SESSION_TRANSITION',
    expectedVersion?: number,
    actualVersion?: number
  ) {
    super(message);
    this.name = 'SessionConflictError';
    this.status = 409;
    this.code = code;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class SessionAuthError extends Error {
  status: number;
  code: 'FORBIDDEN_SESSION_ACCESS' | 'FORBIDDEN_PET_ACCESS' | 'FORBIDDEN_ACTION';

  constructor(
    message: string,
    code: 'FORBIDDEN_SESSION_ACCESS' | 'FORBIDDEN_PET_ACCESS' | 'FORBIDDEN_ACTION'
  ) {
    super(message);
    this.name = 'SessionAuthError';
    this.status = 403;
    this.code = code;
  }
}

export class SessionNotFoundError extends Error {
  status: number;
  code: 'SESSION_NOT_FOUND';

  constructor(message = 'Assistant session not found') {
    super(message);
    this.name = 'SessionNotFoundError';
    this.status = 404;
    this.code = 'SESSION_NOT_FOUND';
  }
}

interface RawSessionRow {
  session_id: string;
  user_id: number | string;
  pet_id: number | string | null;
  stage: ConversationStage;
  state_version: number | string;
  collected_entities_json: string;
  suspended_draft_json: string | null;
  expires_at: string | Date;
  created_at: string | Date;
  updated_at: string | Date;
}

interface RawChatLogRow {
  log_id: number | string;
  session_id: string | null;
  pet_id: number | string | null;
  user_prompt: string | null;
  ai_response: string | null;
  redacted_at: string | Date | null;
  triggered_rules_json: string;
  ruleset_version: string;
  clinical_urgency: ClinicalUrgencyLevel;
  preventive_status: PreventiveHealthStatus;
  flagged_urgent: number | string;
  llm_available: number | string;
  created_at: string | Date;
}

function toIsoStringSafe(value: string | Date | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (value === null || value === undefined) return '';
  return String(value);
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapSessionRow(row: RawSessionRow): AssistantSessionRecord {
  return {
    sessionId: row.session_id,
    userId: Number(row.user_id),
    petId: row.pet_id === null || row.pet_id === undefined ? null : Number(row.pet_id),
    stage: row.stage,
    stateVersion: Number(row.state_version),
    collectedEntities: safeParseJson<AssistantSessionCollectedEntities>(
      row.collected_entities_json,
      {}
    ),
    suspendedDraft: safeParseJson<AssistantBookingDraft | null>(
      row.suspended_draft_json,
      null
    ),
    createdAt: toIsoStringSafe(row.created_at),
    updatedAt: toIsoStringSafe(row.updated_at),
    expiresAt: toIsoStringSafe(row.expires_at),
  };
}

/**
 * Capability-gated action authorizer for Petta workflow actions (`HS-27` & privacy isolation).
 */
export async function authorizePettaAction(
  params: {
    action: PettaActionType;
    actor: User;
    sessionOwnerUserId?: number;
    targetPetId?: number | null;
  },
  executorOverride?: DbExecutor
): Promise<void> {
  const { action, actor, sessionOwnerUserId, targetPetId } = params;

  if (
    action === 'READ_SESSION_LOGS' ||
    action === 'REDACT_SESSION' ||
    action === 'CANCEL_SESSION' ||
    action === 'RESUME_SUSPENDED_DRAFT'
  ) {
    if (sessionOwnerUserId === undefined || sessionOwnerUserId !== actor.user_id) {
      throw new SessionAuthError(
        'Access to assistant session transcripts and controls is restricted strictly to the session owner.',
        'FORBIDDEN_SESSION_ACCESS'
      );
    }
    return;
  }

  if (action === 'CREATE_BOOKING_DRAFT' || action === 'CONFIRM_BOOKING') {
    if (sessionOwnerUserId !== undefined && sessionOwnerUserId !== actor.user_id) {
      throw new SessionAuthError(
        'Cannot modify another user assistant session.',
        'FORBIDDEN_SESSION_ACCESS'
      );
    }

    if (targetPetId !== undefined && targetPetId !== null && actor.role === 'owner') {
      const db = executorOverride ?? (await getDb());
      const petRow = await db.get<{ owner_id: number | string }>(
        'SELECT owner_id FROM pets WHERE pet_id = ?',
        [targetPetId]
      );
      if (!petRow || Number(petRow.owner_id) !== actor.user_id) {
        throw new SessionAuthError(
          'You do not have permission to book or access the specified pet.',
          'FORBIDDEN_PET_ACCESS'
        );
      }
    }
    return;
  }

  throw new SessionAuthError('Action is not permitted for the current role.', 'FORBIDDEN_ACTION');
}

export async function getAssistantSession(
  sessionId: string,
  actor: User,
  options?: { now?: Date },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const now = options?.now ?? new Date();

  const row = await db.get<RawSessionRow>(
    `SELECT session_id, user_id, pet_id, stage, state_version,
            collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
     FROM assistant_sessions
     WHERE session_id = ?`,
    [sessionId]
  );

  if (!row) {
    throw new SessionNotFoundError();
  }

  await authorizePettaAction(
    {
      action: 'READ_SESSION_LOGS',
      actor,
      sessionOwnerUserId: Number(row.user_id),
    },
    db
  );

  const terminalStages: ConversationStage[] = ['COMPLETED', 'CANCELLED', 'EXPIRED'];
  const expiresMs = new Date(toIsoStringSafe(row.expires_at)).getTime();

  if (
    Number.isFinite(expiresMs) &&
    expiresMs <= now.getTime() &&
    !terminalStages.includes(row.stage)
  ) {
    const nowIso = now.toISOString();
    const nextVersion = Number(row.state_version) + 1;
    await db.run(
      `UPDATE assistant_sessions
       SET stage = 'EXPIRED',
           collected_entities_json = '{}',
           suspended_draft_json = NULL,
           state_version = ?,
           updated_at = ?
       WHERE session_id = ? AND user_id = ?`,
      [nextVersion, nowIso, sessionId, actor.user_id]
    );

    const refreshed = await db.get<RawSessionRow>(
      `SELECT session_id, user_id, pet_id, stage, state_version,
              collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
       FROM assistant_sessions
       WHERE session_id = ?`,
      [sessionId]
    );
    if (!refreshed) throw new SessionNotFoundError();
    return mapSessionRow(refreshed);
  }

  return mapSessionRow(row);
}

export async function listUserAssistantSessions(
  actor: User,
  dbOverride?: DbClient
): Promise<AssistantSessionRecord[]> {
  const db = dbOverride ?? (await getDb());
  const rows = await db.all<RawSessionRow>(
    `SELECT session_id, user_id, pet_id, stage, state_version,
            collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
     FROM assistant_sessions
     WHERE user_id = ?
     ORDER BY updated_at DESC
     LIMIT 20`,
    [actor.user_id]
  );
  return rows.map(mapSessionRow);
}

export async function getAssistantSessionLogs(
  sessionId: string,
  actor: User,
  options?: { now?: Date },
  dbOverride?: DbClient
): Promise<AssistantSessionLogEntry[]> {
  const db = dbOverride ?? (await getDb());
  // Enforces ownership (403 for non-owner) and expiry check first
  await getAssistantSession(sessionId, actor, options, db);

  const rows = await db.all<RawChatLogRow>(
    `SELECT log_id, session_id, pet_id, user_prompt, ai_response, redacted_at,
            triggered_rules_json, ruleset_version, clinical_urgency, preventive_status,
            flagged_urgent, llm_available, created_at
     FROM ai_chat_logs
     WHERE session_id = ? AND user_id = ?
     ORDER BY log_id ASC`,
    [sessionId, actor.user_id]
  );

  return rows.map((r) => ({
    logId: Number(r.log_id),
    sessionId: r.session_id,
    petId: r.pet_id === null || r.pet_id === undefined ? null : Number(r.pet_id),
    userPrompt: r.user_prompt,
    aiResponse: r.ai_response,
    redactedAt: r.redacted_at ? toIsoStringSafe(r.redacted_at) : null,
    clinicalUrgency: r.clinical_urgency,
    preventiveStatus: r.preventive_status,
    rulesetVersion: r.ruleset_version,
    triggeredRules: safeParseJson<TriggeredRuleTrace[]>(r.triggered_rules_json, []),
    flaggedUrgent: Number(r.flagged_urgent) === 1,
    llmAvailable: Number(r.llm_available) === 1,
    createdAt: toIsoStringSafe(r.created_at),
  }));
}

export async function createOrLoadAssistantSession(
  params: {
    sessionId?: string | null;
    expectedStateVersion?: number | null;
    actor: User;
    petId?: number | null;
    now?: Date;
    sessionTtlMs?: number;
  },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const now = params.now ?? new Date();
  const ttlMs = params.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  if (!params.sessionId) {
    const newId = crypto.randomUUID();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
    const initialPetId =
      params.petId && Number.isInteger(params.petId) && params.petId > 0
        ? params.petId
        : null;

    await db.run(
      `INSERT INTO assistant_sessions (
        session_id, user_id, pet_id, stage, state_version,
        collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'INTAKE', 1, '{}', NULL, ?, ?, ?)`,
      [newId, params.actor.user_id, initialPetId, expiresIso, nowIso, nowIso]
    );

    const created = await db.get<RawSessionRow>(
      `SELECT session_id, user_id, pet_id, stage, state_version,
              collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
       FROM assistant_sessions
       WHERE session_id = ?`,
      [newId]
    );
    if (!created) throw new SessionNotFoundError();
    return mapSessionRow(created);
  }

  const existing = await getAssistantSession(
    params.sessionId,
    params.actor,
    { now },
    db
  );

  if (existing.stage === 'EXPIRED') {
    throw new SessionConflictError(
      'Assistant session has expired; please start a new session.',
      'SESSION_EXPIRED',
      params.expectedStateVersion ?? undefined,
      existing.stateVersion
    );
  }

  if (existing.stage === 'CANCELLED') {
    throw new SessionConflictError(
      'Assistant session was cancelled or redacted; please start a new session.',
      'INVALID_SESSION_TRANSITION',
      params.expectedStateVersion ?? undefined,
      existing.stateVersion
    );
  }

  if (
    params.expectedStateVersion !== undefined &&
    params.expectedStateVersion !== null &&
    existing.stateVersion !== params.expectedStateVersion
  ) {
    throw new SessionConflictError(
      'Session state version is stale; refresh session before continuing.',
      'STALE_SESSION_STATE',
      params.expectedStateVersion,
      existing.stateVersion
    );
  }

  return existing;
}

export async function transitionAssistantSession(
  params: {
    sessionId: string;
    expectedStateVersion: number;
    nextStage: ConversationStage;
    petId: number | null;
    collectedEntities: AssistantSessionCollectedEntities;
    suspendedDraft: AssistantBookingDraft | null;
    now?: Date;
    sessionTtlMs?: number;
  },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const now = params.now ?? new Date();
  const ttlMs = params.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();

  const res = await db.run(
    `UPDATE assistant_sessions
     SET stage = ?,
         pet_id = ?,
         state_version = state_version + 1,
         collected_entities_json = ?,
         suspended_draft_json = ?,
         expires_at = ?,
         updated_at = ?
     WHERE session_id = ? AND state_version = ?`,
    [
      params.nextStage,
      params.petId,
      JSON.stringify(params.collectedEntities),
      params.suspendedDraft ? JSON.stringify(params.suspendedDraft) : null,
      expiresIso,
      nowIso,
      params.sessionId,
      params.expectedStateVersion,
    ]
  );

  if (res.changes !== 1) {
    const current = await db.get<{ state_version: number | string }>(
      'SELECT state_version FROM assistant_sessions WHERE session_id = ?',
      [params.sessionId]
    );
    if (!current) {
      throw new SessionNotFoundError();
    }
    throw new SessionConflictError(
      'Session state version conflict during transition; refresh and retry.',
      'STALE_SESSION_STATE',
      params.expectedStateVersion,
      Number(current.state_version)
    );
  }

  const updated = await db.get<RawSessionRow>(
    `SELECT session_id, user_id, pet_id, stage, state_version,
            collected_entities_json, suspended_draft_json, expires_at, created_at, updated_at
     FROM assistant_sessions
     WHERE session_id = ?`,
    [params.sessionId]
  );
  if (!updated) throw new SessionNotFoundError();
  return mapSessionRow(updated);
}

export async function resumeSuspendedDraft(
  params: {
    sessionId: string;
    expectedStateVersion: number;
    actor: User;
    now?: Date;
  },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const session = await getAssistantSession(
    params.sessionId,
    params.actor,
    { now: params.now },
    db
  );

  if (session.stage === 'EXPIRED') {
    throw new SessionConflictError(
      'Assistant session has expired; cannot resume draft.',
      'SESSION_EXPIRED',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  if (session.stateVersion !== params.expectedStateVersion) {
    throw new SessionConflictError(
      'Session state version is stale; cannot resume suspended draft.',
      'STALE_SESSION_STATE',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  if (!session.suspendedDraft) {
    throw new SessionConflictError(
      'No suspended routine booking draft is available to resume.',
      'INVALID_SESSION_TRANSITION',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  const nextEntities: AssistantSessionCollectedEntities = {
    ...session.collectedEntities,
    lastBookingDraft: session.suspendedDraft,
    clinicId: session.suspendedDraft.clinic_id,
    serviceType: session.suspendedDraft.service_type,
    preferredDate: session.suspendedDraft.schedule_date,
    preferredTime: session.suspendedDraft.time_slot,
  };

  return transitionAssistantSession(
    {
      sessionId: session.sessionId,
      expectedStateVersion: session.stateVersion,
      nextStage: 'OWNER_REVIEW',
      petId: session.suspendedDraft.pet_id ?? session.petId,
      collectedEntities: nextEntities,
      suspendedDraft: null,
      now: params.now,
    },
    db
  );
}

export async function markAssistantSessionCompleted(
  params: {
    sessionId: string;
    expectedStateVersion: number;
    apptId?: number | null;
    actor: User;
    now?: Date;
  },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const session = await getAssistantSession(
    params.sessionId,
    params.actor,
    { now: params.now },
    db
  );

  if (session.stage === 'EXPIRED' || session.stage === 'CANCELLED') {
    throw new SessionConflictError(
      `Cannot complete session in ${session.stage} stage.`,
      session.stage === 'EXPIRED' ? 'SESSION_EXPIRED' : 'INVALID_SESSION_TRANSITION',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  if (session.stateVersion !== params.expectedStateVersion) {
    throw new SessionConflictError(
      'Session state version is stale; cannot mark completed.',
      'STALE_SESSION_STATE',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  const nextEntities: AssistantSessionCollectedEntities = {
    ...session.collectedEntities,
    lastConfirmedApptId: params.apptId ?? null,
  };

  return transitionAssistantSession(
    {
      sessionId: session.sessionId,
      expectedStateVersion: session.stateVersion,
      nextStage: 'COMPLETED',
      petId: session.petId,
      collectedEntities: nextEntities,
      suspendedDraft: null,
      now: params.now,
    },
    db
  );
}

export async function cancelAssistantSession(
  params: {
    sessionId: string;
    expectedStateVersion: number;
    actor: User;
    now?: Date;
  },
  dbOverride?: DbClient
): Promise<AssistantSessionRecord> {
  const db = dbOverride ?? (await getDb());
  const session = await getAssistantSession(
    params.sessionId,
    params.actor,
    { now: params.now },
    db
  );

  if (session.stateVersion !== params.expectedStateVersion) {
    throw new SessionConflictError(
      'Session state version is stale; cannot cancel session.',
      'STALE_SESSION_STATE',
      params.expectedStateVersion,
      session.stateVersion
    );
  }

  return transitionAssistantSession(
    {
      sessionId: session.sessionId,
      expectedStateVersion: session.stateVersion,
      nextStage: 'CANCELLED',
      petId: session.petId,
      collectedEntities: session.collectedEntities,
      suspendedDraft: null,
      now: params.now,
    },
    db
  );
}

/**
 * Enforced owner erasure / privacy redaction (`DELETE /api/assistant/sessions/[id]`):
 * - Vet/staff/other-owner tokens receive 403 Forbidden.
 * - Nullifies owner-erasable `user_prompt` & `ai_response` and sets `redacted_at`.
 * - Retains non-PII rule audit metadata (`ruleset_version`, `clinical_urgency`,
 *   `triggered_rules_json`, `snapshot_refs_json`, `extracted_json`).
 */
export async function redactAndDeleteAssistantSession(
  params: {
    sessionId: string;
    actor: User;
    now?: Date;
  },
  dbOverride?: DbClient
): Promise<{
  redacted: true;
  sessionId: string;
  redactedLogCount: number;
  redactedAt: string;
}> {
  const db = dbOverride ?? (await getDb());
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();

  // Verifies existence (404) & strict owner-only access (403 for vet/staff/other-owner)
  await getAssistantSession(params.sessionId, params.actor, { now }, db);

  const redactedLogCount = await db.transaction(async (tx) => {
    const logRes = await tx.run(
      `UPDATE ai_chat_logs
       SET user_prompt = NULL,
           ai_response = NULL,
           redacted_at = ?
       WHERE session_id = ? AND user_id = ?`,
      [nowIso, params.sessionId, params.actor.user_id]
    );

    await tx.run(
      `UPDATE assistant_sessions
       SET stage = 'CANCELLED',
           collected_entities_json = '{}',
           suspended_draft_json = NULL,
           state_version = state_version + 1,
           updated_at = ?
       WHERE session_id = ? AND user_id = ?`,
      [nowIso, params.sessionId, params.actor.user_id]
    );

    return logRes.changes;
  });

  return {
    redacted: true,
    sessionId: params.sessionId,
    redactedLogCount,
    redactedAt: nowIso,
  };
}
