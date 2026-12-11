import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { POST as assistantPost } from '@/app/api/assistant/route';
import { createSession } from '@/lib/auth';
import {
  assertTestEnvironment,
  getDb,
  resetDbForTests,
  resolveSqliteTargetPath,
} from '@/lib/db';
import {
  AppointmentConflictError,
  createTransactionalAppointment,
} from '@/lib/services/appointments';
import {
  buildAssistantBookingDraft,
  hasBookingIntent,
  synthesizeClinicalComplaint,
} from '@/lib/services/assistant-booking';
import type { Appointment, Pet, User } from '@/types';

const mutableEnv = process.env as Record<string, string | undefined>;

describe('Milestone 1.1 Baseline: Merged feat/agentic-ai Conversational Booking & Characterization Harness', () => {
  let ownerUser: User;
  let ownerToken: string;
  let ownerPets: Pet[];

  before(async () => {
    assert.equal(process.env.NODE_ENV, 'test', 'Expected preload hook to force NODE_ENV=test');
    assert.equal(
      process.env.PETTA_SQLITE_PATH,
      ':memory:',
      'Expected preload hook to isolate PETTA_SQLITE_PATH=:memory: prior to ESM imports'
    );

    await resetDbForTests();
    const db = await getDb();

    const foundOwner = await db.get<User>(
      `SELECT user_id, full_name, email, phone_number, role, clinic_id, license_number, specialization, created_at
       FROM users WHERE role = 'owner' ORDER BY user_id ASC LIMIT 1`
    );
    assert.ok(foundOwner, 'Expected seeded pet owner user in baseline database');
    ownerUser = foundOwner;

    ownerPets = await db.all<Pet>(
      `SELECT * FROM pets WHERE owner_id = ? ORDER BY pet_id ASC`,
      [ownerUser.user_id]
    );
    assert.ok(ownerPets.length > 0, 'Expected seeded pets for baseline owner');

    ownerToken = await createSession(ownerUser.user_id);
  });

  after(async () => {
    mutableEnv.NODE_ENV = 'test';
    mutableEnv.PETTA_SQLITE_PATH = ':memory:';
    await resetDbForTests();
  });

  it('forces NODE_ENV=test and PETTA_SQLITE_PATH=:memory: via preload even when parent shell sets non-empty production values', () => {
    const decoyDbPath = path.join(process.cwd(), 'data', 'should-not-exist.db');
    assert.equal(fs.existsSync(decoyDbPath), false);

    const out = execFileSync(
      process.execPath,
      [
        '--import',
        './tests/register-ts-paths.mjs',
        '-e',
        'process.stdout.write(`${process.env.NODE_ENV}|${process.env.PETTA_SQLITE_PATH}`)',
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PETTA_SQLITE_PATH: decoyDbPath,
        },
        encoding: 'utf8',
      }
    );
    assert.equal(out, 'test|:memory:');
    assert.equal(fs.existsSync(decoyDbPath), false, 'Decoy SQLite file must never be created');
  });

  it('resolves default data/petta.db when PETTA_SQLITE_PATH is unset in real process.env and blocks zero-arg resetDbForTests() outside NODE_ENV=test', async () => {
    const expectedDefault = path.join(process.cwd(), 'data', 'petta.db');

    // 1. Test zero-argument runtime behavior with PETTA_SQLITE_PATH genuinely removed from process.env
    const originalSqlitePath = mutableEnv.PETTA_SQLITE_PATH;
    try {
      delete mutableEnv.PETTA_SQLITE_PATH;
      assert.equal(resolveSqliteTargetPath(), expectedDefault);

      mutableEnv.PETTA_SQLITE_PATH = '   ';
      assert.equal(resolveSqliteTargetPath(), expectedDefault);

      mutableEnv.PETTA_SQLITE_PATH = ':memory:';
      assert.equal(resolveSqliteTargetPath(), ':memory:');
    } finally {
      if (originalSqlitePath === undefined) {
        delete mutableEnv.PETTA_SQLITE_PATH;
      } else {
        mutableEnv.PETTA_SQLITE_PATH = originalSqlitePath;
      }
    }

    // Also test pure env-object helper directly
    assert.equal(resolveSqliteTargetPath({}), expectedDefault);

    // 2. Verify resetDbForTests accepts zero override arguments and checks real process.env.NODE_ENV
    assert.equal(resetDbForTests.length, 0, 'resetDbForTests must not accept caller override parameters');
    assert.throws(() => assertTestEnvironment({ NODE_ENV: 'production' }), /restricted to NODE_ENV=test/i);

    const originalNodeEnv = mutableEnv.NODE_ENV;
    try {
      mutableEnv.NODE_ENV = 'production';
      await assert.rejects(() => resetDbForTests(), /restricted to NODE_ENV=test/i);

      mutableEnv.NODE_ENV = 'development';
      await assert.rejects(() => resetDbForTests(), /restricted to NODE_ENV=test/i);
    } finally {
      mutableEnv.NODE_ENV = originalNodeEnv;
    }

    // Confirm persistent :memory: connection survived blocked reset attempts
    const db = await getDb();
    const row = await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    assert.ok((row?.c ?? 0) > 0, 'Expected in-memory SQLite singleton to remain intact');
  });

  it('seeds baseline relational tables cleanly in isolated SQLite memory DB', async () => {
    const db = await getDb();
    const clinicCount = await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM clinics WHERE verified = 1`
    );
    const recordCount = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM medical_records`);
    const vaxCount = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM vaccination_ledger`);

    assert.ok((clinicCount?.c ?? 0) >= 1, 'Expected at least 1 verified clinic');
    assert.ok((recordCount?.c ?? 0) >= 1, 'Expected seeded medical_records');
    assert.ok((vaxCount?.c ?? 0) >= 1, 'Expected seeded vaccination_ledger');
  });

  it('detects English and Taglish booking intents while ignoring general care questions', () => {
    assert.equal(
      hasBookingIntent('Can we book a checkup for Milo tomorrow morning?'),
      true
    );
    assert.equal(
      hasBookingIntent('Pa-book naman si Milo sa Healthy Paws bukas ng umaga'),
      true
    );
    assert.equal(
      hasBookingIntent('Kailangan ko magpa-checkup sa vet ngayong linggo'),
      true
    );
    assert.equal(
      hasBookingIntent('Gaano kadalas dapat paliguan ang Shih Tzu?'),
      false
    );
  });

  it('synthesizes structured clinical chief complaints from English and Taglish symptom descriptions', () => {
    const resp = synthesizeClinicalComplaint({
      userMessages: ['Milo has been coughing at night and lethargic for the last 2 days'],
      serviceType: 'General Clinical Checkup',
      urgent: false,
    });
    assert.equal(resp.symptomsDetected, true);
    assert.match(resp.chiefComplaint, /coughing/i);
    assert.match(resp.chiefComplaint, /lethargy/i);
    assert.match(resp.chiefComplaint, /48 hours/i);
    assert.match(resp.chiefComplaint, /auscultation/i);

    const giTaglish = synthesizeClinicalComplaint({
      userMessages: ['Nagsusuka at walang gana kumain kahapon pa'],
      serviceType: 'General Clinical Checkup',
      urgent: false,
    });
    assert.equal(giTaglish.symptomsDetected, true);
    assert.match(giTaglish.chiefComplaint, /vomiting/i);
    assert.match(giTaglish.chiefComplaint, /decreased appetite/i);
    assert.match(giTaglish.chiefComplaint, /since yesterday/i);

    const routine = synthesizeClinicalComplaint({
      userMessages: ['Please schedule annual rabies booster'],
      serviceType: 'Routine Vaccination Booster',
      urgent: false,
    });
    assert.equal(routine.symptomsDetected, false);
    assert.match(routine.chiefComplaint, /Routine annual booster renewal/i);
  });

  it('verifies DB row state before commit, after commit, and no-extra-row invariant after 409 duplicate rejection', async () => {
    const db = await getDb();
    const targetPet = ownerPets[0];
    const draft = await buildAssistantBookingDraft({
      user: ownerUser,
      message: `Milo (${targetPet.name}) has been coughing for 2 days, can we book a checkup at Healthy Paws tomorrow afternoon?`,
      history: [],
      selectedPetId: targetPet.pet_id,
      urgent: false,
    });

    assert.ok(draft, 'Expected buildAssistantBookingDraft to return a booking draft');
    assert.equal(draft.pet_id, targetPet.pet_id);
    assert.match(draft.clinic_name, /Healthy Paws/i);
    assert.equal(draft.symptoms_detected, true);
    assert.ok(draft.available_slots.length > 0, 'Expected available clinic slots');

    const countMatchingRows = async () => {
      const row = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM appointments
         WHERE pet_id = ? AND clinic_id = ? AND schedule_date = ? AND time_slot = ? AND status != 'Cancelled'`,
        [draft.pet_id, draft.clinic_id, draft.schedule_date, draft.time_slot]
      );
      return Number(row?.c ?? 0);
    };

    const totalBefore = Number(
      (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );
    assert.equal(await countMatchingRows(), 0, 'Expected 0 matching rows prior to commit');

    const created = await createTransactionalAppointment(
      {
        pet_id: draft.pet_id,
        clinic_id: draft.clinic_id,
        service_type: draft.service_type,
        schedule_date: draft.schedule_date,
        time_slot: draft.time_slot,
        chief_complaint: draft.chief_complaint,
      },
      ownerUser
    );
    assert.ok(created.appt_id > 0);
    assert.equal(await countMatchingRows(), 1, 'Expected exactly 1 persisted row after commit');

    const persistedRow = await db.get<Appointment>(
      `SELECT * FROM appointments WHERE appt_id = ?`,
      [created.appt_id]
    );
    assert.ok(persistedRow, 'Expected committed appointment row to exist in SQLite');
    assert.equal(persistedRow.pet_id, draft.pet_id);
    assert.equal(persistedRow.clinic_id, draft.clinic_id);
    assert.equal(persistedRow.schedule_date, draft.schedule_date);
    assert.equal(persistedRow.time_slot, draft.time_slot);
    assert.equal(persistedRow.chief_complaint, draft.chief_complaint);
    assert.equal(persistedRow.status, 'Pending');

    const totalAfterFirst = Number(
      (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );
    assert.equal(totalAfterFirst, totalBefore + 1);

    // Duplicate booking for same pet + date + slot must reject with 409 AND create zero extra rows
    await assert.rejects(
      () =>
        createTransactionalAppointment(
          {
            pet_id: draft.pet_id,
            clinic_id: draft.clinic_id,
            service_type: draft.service_type,
            schedule_date: draft.schedule_date,
            time_slot: draft.time_slot,
            chief_complaint: 'Should never be inserted on 409 conflict',
          },
          ownerUser
        ),
      (err: unknown) => err instanceof AppointmentConflictError && err.status === 409
    );

    assert.equal(
      await countMatchingRows(),
      1,
      'Expected matching appointment count to remain 1 after 409 duplicate conflict rejection'
    );
    const totalAfterDuplicate = Number(
      (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );
    assert.equal(
      totalAfterDuplicate,
      totalAfterFirst,
      'Expected total appointment rows to remain unchanged after 409 duplicate conflict rejection'
    );
  });

  // NOTE (Updated deliberately in Milestone 3): Replaces flat M1 regex guardrail
  // (`source: 'petta_safety_guardrail'`) with the stateless Clinical Safety & Constraint Governor
  // (`source: 'petta_safety_governor'`).
  it('[Characterization: M1 -> M3 Governor Transition] enforces auth, deterministic emergency governor, and offline booking fallback on POST /api/assistant', async () => {
    const unauthRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer invalid-session-token',
        },
        body: JSON.stringify({ message: 'Hello' }),
      })
    );
    assert.equal(unauthRes.status, 401);

    const emergencyRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          message: 'Tulong! Nangingisay si Milo ngayon at walang malay!',
          pet_id: ownerPets[0].pet_id,
        }),
      })
    );
    assert.equal(emergencyRes.status, 200);
    const emergencyBody = (await emergencyRes.json()) as {
      urgent: boolean;
      source: string;
      reply: string;
    };
    assert.equal(emergencyBody.urgent, true);
    assert.equal(emergencyBody.source, 'petta_safety_governor');

    const offlineBookingRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          message: 'Pa-book po ng checkup for Milo sa Healthy Paws sa Friday morning, makati balat niya',
          pet_id: ownerPets[0].pet_id,
        }),
      })
    );
    assert.equal(offlineBookingRes.status, 200);
    const offlineBookingBody = (await offlineBookingRes.json()) as {
      urgent: boolean;
      source: string;
      booking_draft: { pet_id: number; symptoms_detected: boolean } | null;
    };
    assert.equal(offlineBookingBody.urgent, false);
    assert.equal(offlineBookingBody.source, 'petta_booking_engine');
    assert.ok(offlineBookingBody.booking_draft);
    assert.equal(offlineBookingBody.booking_draft.symptoms_detected, true);
  });
});
