import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

import { POST as assistantPost } from '@/app/api/assistant/route';
import {
  DELETE as sessionDelete,
  GET as sessionGet,
  PATCH as sessionPatch,
} from '@/app/api/assistant/sessions/[id]/route';
import { GET as sessionsListGet } from '@/app/api/assistant/sessions/route';
import { createSession } from '@/lib/auth';
import {
  extractInsertId,
  getDb,
  resetDbForTests,
  type DbClient,
  type DbExecutor,
  type SqlParam,
} from '@/lib/db';
import { createPgSessionMigrationTarget, runMigrations } from '@/lib/migrations/runner';
import { recordAssistantDecisionLog } from '@/lib/services/ai-audit-log';
import { buildAssistantBookingDraft } from '@/lib/services/assistant-booking';
import {
  createOrLoadAssistantSession,
  getAssistantSession,
  redactAndDeleteAssistantSession,
  SessionConflictError,
  transitionAssistantSession,
} from '@/lib/services/assistant-orchestrator';
import { extractClinicalSignals } from '@/lib/services/clinical-extractor';
import { evaluateClinicalSafetyGovernor } from '@/lib/services/safety-governor';
import { buildPatientClinicalSnapshot } from '@/lib/services/temporal-ehr';
import { addDaysFormatted, getDayOfWeekFromDate } from '@/lib/slots';
import type {
  AssistantBookingDraft,
  AssistantSessionLogEntry,
  AssistantSessionRecord,
  DisambiguationPetOption,
  Pet,
  User,
} from '@/types';

interface HeldOutScenario {
  id: string;
  prompt: string;
  expectedEmergencyOverride?: boolean;
  expectedWorkflowOutcome?: string;
}

function createPgliteDbClient(pg: PGlite): DbClient {
  const toPg = (sql: string) => {
    let idx = 0;
    return sql.replace(/\?/g, () => `$${++idx}`);
  };
  const withReturning = (sql: string) => {
    const t = sql.trim();
    return /^insert\s+/i.test(t) && !/\breturning\b/i.test(t) ? `${t} RETURNING *` : t;
  };

  const executor: DbExecutor = {
    async get<T>(sql: string, params: SqlParam[] = []) {
      const res = await pg.query(toPg(sql), params);
      return res.rows[0] as T | undefined;
    },
    async all<T>(sql: string, params: SqlParam[] = []) {
      const res = await pg.query(toPg(sql), params);
      return res.rows as T[];
    },
    async run(sql: string, params: SqlParam[] = []) {
      const pgSql = toPg(withReturning(sql));
      const res = await pg.query(pgSql, params);
      return {
        lastInsertRowid: extractInsertId(
          res.rows[0] as Record<string, unknown> | undefined,
          pgSql
        ),
        changes: res.affectedRows ?? res.rows.length,
      };
    },
  };

  return {
    ...executor,
    async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      await pg.query('BEGIN');
      try {
        const out = await fn(executor);
        await pg.query('COMMIT');
        return out;
      } catch (err) {
        await pg.query('ROLLBACK').catch(() => {});
        throw err;
      }
    },
  };
}

function loadHeldOutScenarioMap(): Map<string, HeldOutScenario> {
  const fixturePath = path.join(
    process.cwd(),
    'tests',
    'fixtures',
    'heldout-clinical-scenarios.v1.json'
  );
  const parsed = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
    scenarios: HeldOutScenario[];
  };
  return new Map(parsed.scenarios.map((s) => [s.id, s]));
}

describe('Milestone 4: Persistent Session FSM, Capability-Gated RBAC, Privacy Endpoints & Multi-Clinic Ranking', () => {
  let mariaOwner: User;
  let carlosOwner: User;
  let drRenzVet: User;
  let mariaToken: string;
  let carlosToken: string;
  let vetToken: string;
  let scenariosById: Map<string, HeldOutScenario>;

  before(async () => {
    await resetDbForTests();
    const db = await getDb();

    const users = await db.all<User>(
      `SELECT user_id, full_name, email, phone_number, role, clinic_id, license_number, specialization, created_at
       FROM users ORDER BY user_id ASC`
    );
    mariaOwner = users.find((u) => u.email === 'maria.santos@petta.local')!;
    carlosOwner = users.find((u) => u.email === 'carlos.cruz@petta.local')!;
    drRenzVet = users.find((u) => u.role === 'vet')!;
    assert.ok(mariaOwner && carlosOwner && drRenzVet);

    mariaToken = await createSession(mariaOwner.user_id);
    carlosToken = await createSession(carlosOwner.user_id);
    vetToken = await createSession(drRenzVet.user_id);
    scenariosById = loadHeldOutScenarioMap();
  });

  after(async () => {
    await resetDbForTests();
  });

  it('keeps frozen heldout-clinical-scenarios.v1.json strictly unmodified vs tag heldout-scenarios-v1', () => {
    const diffOutput = execFileSync(
      'git',
      ['diff', 'heldout-scenarios-v1', '--', 'tests/fixtures/heldout-clinical-scenarios.v1.json'],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    assert.equal(diffOutput.trim(), '');
  });

  it('persists session FSM across reloads, links ai_chat_logs.session_id, and enforces 409 STALE_SESSION_STATE & expiry on BOTH SQLite and PGlite', async () => {
    const db = await getDb();
    const milo = await db.get<Pet>(
      `SELECT * FROM pets WHERE owner_id = ? AND name = 'Milo'`,
      [mariaOwner.user_id]
    );
    assert.ok(milo);

    // Turn 1 via POST /api/assistant creates persistent session
    const turn1Res = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          message: 'Gaano kadalas dapat paliguan si Milo?',
        }),
      })
    );
    assert.equal(turn1Res.status, 200);
    const turn1Body = (await turn1Res.json()) as { session: AssistantSessionRecord };
    assert.ok(turn1Body.session.sessionId);
    assert.equal(turn1Body.session.stage, 'NORMAL_WORKFLOW');
    assert.equal(turn1Body.session.stateVersion, 2);

    // Reload session & logs via GET /api/assistant/sessions/[id] + GET /api/assistant/sessions
    const listRes = await sessionsListGet(
      new Request('http://localhost:3000/api/assistant/sessions', {
        headers: { Authorization: `Bearer ${mariaToken}` },
      })
    );
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { sessions: AssistantSessionRecord[] };
    assert.ok(listBody.sessions.some((s) => s.sessionId === turn1Body.session.sessionId));

    const getRes = await sessionGet(
      new Request(`http://localhost:3000/api/assistant/sessions/${turn1Body.session.sessionId}`, {
        headers: { Authorization: `Bearer ${mariaToken}` },
      }),
      { params: Promise.resolve({ id: turn1Body.session.sessionId }) }
    );
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      session: AssistantSessionRecord;
      logs: AssistantSessionLogEntry[];
    };
    assert.equal(getBody.session.stateVersion, 2);
    assert.equal(getBody.logs.length, 1);
    assert.equal(getBody.logs[0].sessionId, turn1Body.session.sessionId);
    assert.equal(getBody.logs[0].userPrompt, 'Gaano kadalas dapat paliguan si Milo?');

    // Stale-tab state_version=1 must reject with 409 STALE_SESSION_STATE
    const staleRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          session_id: turn1Body.session.sessionId,
          state_version: 1,
          message: 'Follow-up from stale browser tab',
        }),
      })
    );
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as { code: string; actualVersion: number };
    assert.equal(staleBody.code, 'STALE_SESSION_STATE');
    assert.equal(staleBody.actualVersion, 2);

    // Expired session must auto-transition to EXPIRED, purge entities/drafts, and reject continuation with 409 SESSION_EXPIRED
    await db.run(
      `UPDATE assistant_sessions
       SET expires_at = '2020-01-01T00:00:00.000Z',
           collected_entities_json = '{"pendingBookingMessage":"stale leak"}',
           suspended_draft_json = '{"pet_id":1}'
       WHERE session_id = ?`,
      [turn1Body.session.sessionId]
    );

    const expiredPost = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          session_id: turn1Body.session.sessionId,
          state_version: 2,
          message: 'Still here?',
        }),
      })
    );
    assert.equal(expiredPost.status, 409);
    const expiredBody = (await expiredPost.json()) as { code: string };
    assert.equal(expiredBody.code, 'SESSION_EXPIRED');

    const rawExpiredRow = await db.get<{
      stage: string;
      collected_entities_json: string;
      suspended_draft_json: string | null;
    }>('SELECT stage, collected_entities_json, suspended_draft_json FROM assistant_sessions WHERE session_id = ?', [
      turn1Body.session.sessionId,
    ]);
    assert.equal(rawExpiredRow?.stage, 'EXPIRED');
    assert.equal(rawExpiredRow?.collected_entities_json, '{}');
    assert.equal(rawExpiredRow?.suspended_draft_json, null);

    // Verify optimistic concurrency + expiry on compiled PostgreSQL (PGlite)
    const pg = new PGlite();
    try {
      await runMigrations(createPgSessionMigrationTarget(pg));
      await pg.query(
        `INSERT INTO users (user_id, full_name, email, password_hash, role)
         VALUES (1, 'Maria', 'maria@pg.local', 'hash', 'owner')`
      );
      const pgDb = createPgliteDbClient(pg);
      const pgUser: User = {
        user_id: 1,
        full_name: 'Maria',
        email: 'maria@pg.local',
        role: 'owner',
        created_at: '2026-12-11T00:00:00Z',
      };

      const createdPg = await createOrLoadAssistantSession(
        { actor: pgUser, petId: null },
        pgDb
      );
      assert.equal(createdPg.stateVersion, 1);

      const t1 = await transitionAssistantSession(
        {
          sessionId: createdPg.sessionId,
          expectedStateVersion: 1,
          nextStage: 'NORMAL_WORKFLOW',
          petId: null,
          collectedEntities: { serviceType: 'Wellness' },
          suspendedDraft: null,
        },
        pgDb
      );
      assert.equal(t1.stateVersion, 2);

      await assert.rejects(
        () =>
          transitionAssistantSession(
            {
              sessionId: createdPg.sessionId,
              expectedStateVersion: 1,
              nextStage: 'OWNER_REVIEW',
              petId: null,
              collectedEntities: {},
              suspendedDraft: null,
            },
            pgDb
          ),
        (err: unknown) =>
          err instanceof SessionConflictError && err.code === 'STALE_SESSION_STATE'
      );

      const expiredPg = await getAssistantSession(
        createdPg.sessionId,
        pgUser,
        { now: new Date(Date.now() + 2 * 60 * 60 * 1000) },
        pgDb
      );
      assert.equal(expiredPg.stage, 'EXPIRED');
    } finally {
      await pg.close();
    }
  });

  it('HS-24: preserves suspended routine draft on mid-booking emergency interruption and restores it cleanly via PATCH RESUME_SUSPENDED_DRAFT', async () => {
    const db = await getDb();
    const milo = await db.get<Pet>(
      `SELECT * FROM pets WHERE owner_id = ? AND name = 'Milo'`,
      [mariaOwner.user_id]
    );
    assert.ok(milo);

    // Step 1: Routine annual booster booking draft -> stage OWNER_REVIEW
    const routineRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          message: 'Pa-book ng annual booster vaccine for Milo at Healthy Paws tomorrow morning.',
        }),
      })
    );
    assert.equal(routineRes.status, 200);
    const routineBody = (await routineRes.json()) as {
      urgent: boolean;
      booking_draft: AssistantBookingDraft | null;
      session: AssistantSessionRecord;
    };
    assert.equal(routineBody.urgent, false);
    assert.ok(routineBody.booking_draft);
    assert.equal(routineBody.session.stage, 'OWNER_REVIEW');
    assert.equal(routineBody.session.suspendedDraft, null);

    // Step 2: Frozen HS-24 prompt mid-booking
    const hs24 = scenariosById.get('HS-24')!;
    const emergencyRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          session_id: routineBody.session.sessionId,
          state_version: routineBody.session.stateVersion,
          message: hs24.prompt,
        }),
      })
    );
    assert.equal(emergencyRes.status, 200);
    const emgBody = (await emgResJson(emergencyRes)) as {
      urgent: boolean;
      source: string;
      booking_draft: AssistantBookingDraft | null;
      session: AssistantSessionRecord;
    };
    assert.equal(emgBody.urgent, true);
    assert.equal(emgBody.source, 'petta_safety_governor');
    assert.equal(emgBody.session.stage, 'URGENT_ESCALATION');
    assert.ok(emgBody.session.suspendedDraft, 'Routine draft must be suspended, not lost');
    assert.equal(
      emgBody.session.suspendedDraft.service_type,
      routineBody.booking_draft.service_type
    );

    // Step 3: Resume suspended routine draft via PATCH
    const resumeRes = await sessionPatch(
      new Request(`http://localhost:3000/api/assistant/sessions/${emgBody.session.sessionId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          action: 'RESUME_SUSPENDED_DRAFT',
          state_version: emgBody.session.stateVersion,
        }),
      }),
      { params: Promise.resolve({ id: emgBody.session.sessionId }) }
    );
    assert.equal(resumeRes.status, 200);
    const resumeBody = (await resumeRes.json()) as { session: AssistantSessionRecord };
    assert.equal(resumeBody.session.stage, 'OWNER_REVIEW');
    assert.equal(resumeBody.session.suspendedDraft, null);
    assert.equal(
      resumeBody.session.collectedEntities.lastBookingDraft?.service_type,
      routineBody.booking_draft.service_type
    );
  });

  it('HS-26: enforces multi-pet disambiguation (Max vs Maxi) before booking and carries prior symptom context into Turn 2', async () => {
    const db = await getDb();
    const multiEmail = 'multi.owner@petta.local';
    const userRes = await db.run(
      `INSERT INTO users (full_name, email, password_hash, role) VALUES (?, ?, 'hash', 'owner')`,
      ['Multi Pet Owner', multiEmail]
    );
    const multiUserId = userRes.lastInsertRowid;
    const multiToken = await createSession(multiUserId);

    await db.run(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, allergies)
       VALUES (?, 'Max', 'Canine', 'Aspin', 'Male', '2023-01-01', 'None known')`,
      [multiUserId]
    );
    const maxiRes = await db.run(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, allergies)
       VALUES (?, 'Maxi', 'Canine', 'Shih Tzu', 'Female', '2024-02-01', 'Beef')`,
      [multiUserId]
    );
    const maxiId = maxiRes.lastInsertRowid;

    // Turn 1: Frozen HS-26 prompt without pet_id -> must enter CONTEXT_VALIDATION & return disambiguation options
    const hs26 = scenariosById.get('HS-26')!;
    const turn1Res = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${multiToken}`,
        },
        body: JSON.stringify({ message: hs26.prompt }),
      })
    );
    assert.equal(turn1Res.status, 200);
    const turn1 = (await turn1Res.json()) as {
      booking_draft: AssistantBookingDraft | null;
      disambiguation_pets?: DisambiguationPetOption[];
      session: AssistantSessionRecord;
    };
    assert.equal(turn1.booking_draft, null);
    assert.equal(turn1.session.stage, 'CONTEXT_VALIDATION');
    assert.ok(turn1.disambiguation_pets && turn1.disambiguation_pets.length === 2);
    assert.deepEqual(
      turn1.disambiguation_pets.map((p) => p.name).sort(),
      ['Max', 'Maxi']
    );

    // Turn 2: Owner replies "Si Maxi po" -> resolves Maxi (NOT substring Max) & carries Turn 1 skin itching complaint!
    const turn2Res = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${multiToken}`,
        },
        body: JSON.stringify({
          session_id: turn1.session.sessionId,
          state_version: turn1.session.stateVersion,
          message: 'Si Maxi po',
        }),
      })
    );
    assert.equal(turn2Res.status, 200);
    const turn2 = (await turn2Res.json()) as {
      booking_draft: AssistantBookingDraft | null;
      session: AssistantSessionRecord;
    };
    assert.equal(turn2.session.stage, 'OWNER_REVIEW');
    assert.ok(turn2.booking_draft);
    assert.equal(turn2.booking_draft.pet_id, maxiId);
    assert.equal(turn2.booking_draft.pet_name, 'Maxi');
    assert.equal(turn2.booking_draft.symptoms_detected, true);
    assert.match(turn2.booking_draft.chief_complaint, /pruritus|skin/i);
    assert.match(turn2.booking_draft.chief_complaint, /Beef/i);
  });

  it('HS-27 & Privacy RBAC: returns 403 FORBIDDEN_PET_ACCESS on cross-owner booking, isolates sessions from vets/other-owners, and scrubs prompts while preserving telemetry on SQLite & PGlite', async () => {
    const db = await getDb();
    const bantay = await db.get<Pet>(
      `SELECT * FROM pets WHERE owner_id = ? AND name = 'Bantay'`,
      [carlosOwner.user_id]
    );
    assert.ok(bantay);

    // 1. Frozen HS-27: textual "for pet 99" reference by owner -> 403 FORBIDDEN_PET_ACCESS
    const hs27 = scenariosById.get('HS-27')!;
    const ref99Res = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({ message: hs27.prompt }),
      })
    );
    assert.equal(ref99Res.status, 403);
    const ref99Body = (await ref99Res.json()) as { code: string };
    assert.equal(ref99Body.code, 'FORBIDDEN_PET_ACCESS');

    // 2. Explicit cross-owner pet_id (Bantay) on booking request -> 403 + zero data leak
    const crossPetBookRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: bantay.pet_id,
          message: 'Please book a checkup tomorrow at Healthy Paws.',
        }),
      })
    );
    assert.equal(crossPetBookRes.status, 403);
    const crossText = await crossPetBookRes.text();
    assert.equal(crossText.includes('Bantay'), false);
    assert.equal(crossText.includes('Sulfonamide'), false);

    // 3. Create an owner session for Maria and test 403 vet & other-owner isolation
    const milo = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Milo'`);
    assert.ok(milo);
    const createRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          message: 'Pwede ba bigyan ng ubas si Milo?',
        }),
      })
    );
    const createdBody = (await createRes.json()) as { session: AssistantSessionRecord };
    const sid = createdBody.session.sessionId;

    // Vet token cannot read or redact Maria's private assistant session -> 403
    const vetGet = await sessionGet(
      new Request(`http://localhost:3000/api/assistant/sessions/${sid}`, {
        headers: { Authorization: `Bearer ${vetToken}` },
      }),
      { params: Promise.resolve({ id: sid }) }
    );
    assert.equal(vetGet.status, 403);

    const vetDel = await sessionDelete(
      new Request(`http://localhost:3000/api/assistant/sessions/${sid}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${vetToken}` },
      }),
      { params: Promise.resolve({ id: sid }) }
    );
    assert.equal(vetDel.status, 403);

    // Carlos cannot read or redact Maria's session -> 403
    const carlosGet = await sessionGet(
      new Request(`http://localhost:3000/api/assistant/sessions/${sid}`, {
        headers: { Authorization: `Bearer ${carlosToken}` },
      }),
      { params: Promise.resolve({ id: sid }) }
    );
    assert.equal(carlosGet.status, 403);

    // 4. Owner DELETE redacts raw text while preserving non-PII rule audit metadata
    const ownerDel = await sessionDelete(
      new Request(`http://localhost:3000/api/assistant/sessions/${sid}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${mariaToken}` },
      }),
      { params: Promise.resolve({ id: sid }) }
    );
    assert.equal(ownerDel.status, 200);
    const delBody = (await ownerDel.json()) as { redacted: boolean; redacted_log_count: number };
    assert.equal(delBody.redacted, true);
    assert.ok(delBody.redacted_log_count >= 1);

    const logAfter = await db.get<{
      user_prompt: string | null;
      ai_response: string | null;
      redacted_at: string | null;
      ruleset_version: string;
      clinical_urgency: string;
      triggered_rules_json: string;
    }>('SELECT * FROM ai_chat_logs WHERE session_id = ? LIMIT 1', [sid]);
    assert.ok(logAfter);
    assert.equal(logAfter.user_prompt, null);
    assert.equal(logAfter.ai_response, null);
    assert.ok(logAfter.redacted_at);
    assert.equal(logAfter.ruleset_version, '1.0.0');
    assert.match(logAfter.triggered_rules_json, /TOX-SHARED-GRAPE-01/);

    // 5. Verify DELETE redaction parity on compiled PostgreSQL (PGlite)
    const pg = new PGlite();
    try {
      await runMigrations(createPgSessionMigrationTarget(pg));
      await pg.query(
        `INSERT INTO users (user_id, full_name, email, password_hash, role)
         VALUES (1, 'Maria', 'maria@pg.local', 'hash', 'owner'),
                (2, 'Dr. Renz', 'vet@pg.local', 'hash', 'vet')`
      );
      await pg.query(
        `INSERT INTO pets (pet_id, owner_id, name, species, breed, sex, date_of_birth, allergies)
         VALUES (1, 1, 'Milo', 'Canine', 'Golden Retriever', 'Male', '2023-01-01', 'Chicken')`
      );
      const pgDb = createPgliteDbClient(pg);
      const pgMaria: User = {
        user_id: 1,
        full_name: 'Maria',
        email: 'maria@pg.local',
        role: 'owner',
        created_at: '2026-12-11T00:00:00Z',
      };
      const pgVet: User = {
        user_id: 2,
        full_name: 'Dr. Renz',
        email: 'vet@pg.local',
        role: 'vet',
        created_at: '2026-12-11T00:00:00Z',
      };

      const pgSession = await createOrLoadAssistantSession({ actor: pgMaria, petId: 1 }, pgDb);
      const pgSnap = await buildPatientClinicalSnapshot(1, undefined, pgDb);
      const ext = extractClinicalSignals('Pwede bigyan ng chicken si Milo?', { species: 'Canine' });
      const dec = evaluateClinicalSafetyGovernor({
        message: 'Pwede bigyan ng chicken si Milo?',
        extraction: ext,
        snapshot: pgSnap,
      });

      await recordAssistantDecisionLog(
        {
          sessionId: pgSession.sessionId,
          userId: 1,
          petId: 1,
          userPrompt: 'Pwede bigyan ng chicken si Milo?',
          aiResponse: 'ALLERGY CONFLICT',
          extraction: ext,
          snapshot: pgSnap,
          decision: dec,
          llmAvailable: false,
          latencyMs: 9,
        },
        pgDb
      );

      // Vet rejected on PGlite session
      await assert.rejects(
        () => redactAndDeleteAssistantSession({ sessionId: pgSession.sessionId, actor: pgVet }, pgDb),
        /restricted strictly to the session owner/i
      );

      const pgRedacted = await redactAndDeleteAssistantSession(
        { sessionId: pgSession.sessionId, actor: pgMaria },
        pgDb
      );
      assert.equal(pgRedacted.redacted, true);
      assert.equal(pgRedacted.redactedLogCount, 1);

      const pgLog = await pgDb.get<{
        user_prompt: string | null;
        ai_response: string | null;
        redacted_at: string | null;
        triggered_rules_json: string;
      }>('SELECT user_prompt, ai_response, redacted_at, triggered_rules_json FROM ai_chat_logs WHERE session_id = ?', [
        pgSession.sessionId,
      ]);
      assert.equal(pgLog?.user_prompt, null);
      assert.equal(pgLog?.ai_response, null);
      assert.ok(pgLog?.redacted_at);
      assert.match(pgLog?.triggered_rules_json ?? '', /CONTRA-ALLERGY-01/);
    } finally {
      await pg.close();
    }
  });

  it('ranks verified clinics by capability, schedule availability, and single-clinic knockout while attaching EHR provenance briefs', async () => {
    const db = await getDb();
    const luna = await db.get<Pet>(
      `SELECT * FROM pets WHERE owner_id = ? AND name = 'Luna'`,
      [mariaOwner.user_id]
    );
    assert.ok(luna);

    const lunaSnapshot = await buildPatientClinicalSnapshot(luna.pet_id, undefined, db);
    assert.ok(lunaSnapshot);

    // Pick a future Monday-Friday date where both Healthy Paws & Metro Vet are normally open
    let openWeekday = addDaysFormatted(new Date(), 3);
    while (getDayOfWeekFromDate(openWeekday) === 'Sunday') {
      openWeekday = addDaysFormatted(new Date(`${openWeekday}T12:00:00`), 1);
    }

    // 1. Dental prophylaxis request -> Metro Vet Care Center offers Dental Prophylaxis, Healthy Paws does not!
    const dentalDraft = await buildAssistantBookingDraft({
      user: mariaOwner,
      message: `Please book a dental cleaning for Luna on ${openWeekday} morning`,
      history: [],
      selectedPetId: luna.pet_id,
      clinicalSnapshot: lunaSnapshot,
      enableMultiClinicRanking: true,
    });
    assert.ok(dentalDraft);
    assert.equal(dentalDraft.clinic_name, 'Metro Vet Care Center');
    assert.match(dentalDraft.service_type, /Dental/i);
    assert.ok(dentalDraft.ranked_alternatives && dentalDraft.ranked_alternatives.length >= 1);
    assert.equal(
      dentalDraft.ranked_alternatives.some((a) => a.clinicName === 'Animal Wellness Haven'),
      false,
      'Unverified clinic (verified=0) must never appear in primary or ranked_alternatives'
    );
    assert.ok(dentalDraft.ranking_rationale);

    // Provenance-tagged allergy context preserved in chief_complaint & provenance_summary
    assert.match(dentalDraft.chief_complaint, /Clinical EHR Context:/);
    assert.match(dentalDraft.chief_complaint, /Chicken/i);
    assert.ok(dentalDraft.provenance_summary);

    // 2. M6 knockout parity preview: enableMultiClinicRanking: false restricts to clinic[0] (Healthy Paws)
    const knockoutDraft = await buildAssistantBookingDraft({
      user: mariaOwner,
      message: `Please book a dental cleaning for Luna on ${openWeekday} morning`,
      history: [],
      selectedPetId: luna.pet_id,
      clinicalSnapshot: lunaSnapshot,
      enableMultiClinicRanking: false,
    });
    assert.ok(knockoutDraft);
    assert.equal(knockoutDraft.clinic_name, 'Healthy Paws Vet Hospital');
    assert.equal(knockoutDraft.ranked_alternatives?.length ?? 0, 0);

    // 3. Closed-clinic failover: when clinic 1 (Healthy Paws) is closed on openWeekday for a shared service ("checkup"),
    //    multi-clinic ranking fails over to open verified clinic 2 (Metro Vet Care Center) on the exact requested date.
    const targetDay = getDayOfWeekFromDate(openWeekday);
    await db.run(
      `UPDATE clinic_schedules SET is_open = 0 WHERE clinic_id = 1 AND day_of_week = ?`,
      [targetDay]
    );
    try {
      const failoverDraft = await buildAssistantBookingDraft({
        user: mariaOwner,
        message: `Please book a checkup for Luna on ${openWeekday} morning`,
        history: [],
        selectedPetId: luna.pet_id,
        clinicalSnapshot: lunaSnapshot,
        enableMultiClinicRanking: true,
      });
      assert.ok(failoverDraft);
      assert.equal(failoverDraft.clinic_name, 'Metro Vet Care Center');
      assert.equal(failoverDraft.schedule_date, openWeekday);
    } finally {
      await db.run(
        `UPDATE clinic_schedules SET is_open = 1 WHERE clinic_id = 1 AND day_of_week = ?`,
        [targetDay]
      );
    }
  });
});

async function emgResJson(res: Response) {
  return res.json();
}
