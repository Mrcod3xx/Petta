import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

import { PATCH as appointmentReschedulePatch } from '@/app/api/appointments/[id]/reschedule/route';
import { POST as appointmentsPost } from '@/app/api/appointments/route';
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
import {
  AppointmentConflictError,
  computeBookingPayloadHash,
  createTransactionalAppointmentWithMeta,
  encodeCanonicalBookingLockDate,
  rescheduleTransactionalAppointment,
} from '@/lib/services/appointments';
import { addDaysFormatted, getDayOfWeekFromDate } from '@/lib/slots';
import type { Appointment, Pet, User } from '@/types';

interface ExecutedQueryTrace {
  sql: string;
  params: SqlParam[];
}

function createTracingPgliteDbClient(
  pg: PGlite,
  traceLog?: ExecutedQueryTrace[]
): DbClient {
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
      const pgSql = toPg(sql);
      traceLog?.push({ sql: pgSql.replace(/\s+/g, ' ').trim(), params });
      const res = await pg.query(pgSql, params);
      return res.rows[0] as T | undefined;
    },
    async all<T>(sql: string, params: SqlParam[] = []) {
      const pgSql = toPg(sql);
      traceLog?.push({ sql: pgSql.replace(/\s+/g, ' ').trim(), params });
      const res = await pg.query(pgSql, params);
      return res.rows as T[];
    },
    async run(sql: string, params: SqlParam[] = []) {
      const pgSql = toPg(withReturning(sql));
      traceLog?.push({ sql: pgSql.replace(/\s+/g, ' ').trim(), params });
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
    engine: 'postgres',
    ...executor,
    async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      traceLog?.push({ sql: 'BEGIN', params: [] });
      await pg.query('BEGIN');
      try {
        const out = await fn(executor);
        traceLog?.push({ sql: 'COMMIT', params: [] });
        await pg.query('COMMIT');
        return out;
      } catch (err) {
        traceLog?.push({ sql: 'ROLLBACK', params: [] });
        await pg.query('ROLLBACK').catch(() => {});
        throw err;
      }
    },
  };
}

function getNextOpenWeekday(offsetDays: number): { date: string; dayName: string } {
  let d = addDaysFormatted(new Date(), offsetDays);
  while (getDayOfWeekFromDate(d) === 'Sunday') {
    d = addDaysFormatted(new Date(`${d}T12:00:00`), 1);
  }
  return { date: d, dayName: getDayOfWeekFromDate(d) };
}

describe('Milestone 5: Canonical Booking Locks, Scoped Payload-Bound Idempotency & Rollback Verification', () => {
  let mariaOwner: User;
  let carlosOwner: User;
  let mariaToken: string;
  let carlosToken: string;
  let milo: Pet;
  let luna: Pet;
  let bantay: Pet;

  before(async () => {
    await resetDbForTests();
    const db = await getDb();

    const users = await db.all<User>(
      `SELECT user_id, full_name, email, phone_number, role, clinic_id, license_number, specialization, created_at
       FROM users ORDER BY user_id ASC`
    );
    mariaOwner = users.find((u) => u.email === 'maria.santos@petta.local')!;
    carlosOwner = users.find((u) => u.email === 'carlos.cruz@petta.local')!;
    assert.ok(mariaOwner && carlosOwner);

    mariaToken = await createSession(mariaOwner.user_id);
    carlosToken = await createSession(carlosOwner.user_id);

    milo = (await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Milo'`))!;
    luna = (await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Luna'`))!;
    bantay = (await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Bantay'`))!;
    assert.ok(milo && luna && bantay);
  });

  after(async () => {
    await resetDbForTests();
  });

  it('keeps frozen heldout-clinical-scenarios.v1.json unmodified vs tag heldout-scenarios-v1', () => {
    const diffOutput = execFileSync(
      'git',
      ['diff', 'heldout-scenarios-v1', '--', 'tests/fixtures/heldout-clinical-scenarios.v1.json'],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    assert.equal(diffOutput.trim(), '');
  });

  it('computes deterministic canonical booking payload hashes and lock keys', () => {
    const h1 = computeBookingPayloadHash({
      clinic_id: 1,
      pet_id: 2,
      schedule_date: '2026-12-20',
      service_type: 'General Clinical Checkup',
      time_slot: '09:15',
    });
    const h2 = computeBookingPayloadHash({
      clinic_id: Number('1'),
      pet_id: Number('2'),
      schedule_date: ' 2026-12-20 ',
      service_type: 'General   Clinical   Checkup',
      time_slot: '09:15',
    });
    assert.equal(h1, h2);
    assert.equal(h1.length, 64);

    // Every booking dimension produces a distinct hash
    const diffPet = computeBookingPayloadHash({
      clinic_id: 1,
      pet_id: 3,
      schedule_date: '2026-12-20',
      service_type: 'General Clinical Checkup',
      time_slot: '09:15',
    });
    const diffClinic = computeBookingPayloadHash({
      clinic_id: 2,
      pet_id: 2,
      schedule_date: '2026-12-20',
      service_type: 'General Clinical Checkup',
      time_slot: '09:15',
    });
    const diffSlot = computeBookingPayloadHash({
      clinic_id: 1,
      pet_id: 2,
      schedule_date: '2026-12-20',
      service_type: 'General Clinical Checkup',
      time_slot: '10:00',
    });
    assert.notEqual(diffPet, h1);
    assert.notEqual(diffClinic, h1);
    assert.notEqual(diffSlot, h1);

    assert.equal(encodeCanonicalBookingLockDate('2026-12-20'), 20261220);
  });

  it('serializes concurrent 2 requests x 1 remaining slot contention with strictly 1 success (201) and 1 conflict (409)', async () => {
    const db = await getDb();
    const { date, dayName } = getNextOpenWeekday(4);

    await db.run(
      `UPDATE clinic_schedules SET max_slots_per_hour = 1 WHERE clinic_id = 1 AND day_of_week = ?`,
      [dayName]
    );

    try {
      const slot = '10:00';
      const [resA, resB] = await Promise.all([
        appointmentsPost(
          new Request('http://localhost:3000/api/appointments', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${mariaToken}`,
            },
            body: JSON.stringify({
              pet_id: milo.pet_id,
              clinic_id: 1,
              service_type: 'General Clinical Checkup',
              schedule_date: date,
              time_slot: slot,
              idempotency_key: 'race-req-milo-1234',
            }),
          })
        ),
        appointmentsPost(
          new Request('http://localhost:3000/api/appointments', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${carlosToken}`,
            },
            body: JSON.stringify({
              pet_id: bantay.pet_id,
              clinic_id: 1,
              service_type: 'General Clinical Checkup',
              schedule_date: date,
              time_slot: slot,
              idempotency_key: 'race-req-bantay-5678',
            }),
          })
        ),
      ]);

      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);

      const countRow = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM appointments
         WHERE clinic_id = 1 AND schedule_date = ? AND time_slot = ? AND status != 'Cancelled'`,
        [date, slot]
      );
      assert.equal(Number(countRow?.c ?? 0), 1);
    } finally {
      await db.run(
        `UPDATE clinic_schedules SET max_slots_per_hour = 3 WHERE clinic_id = 1 AND day_of_week = ?`,
        [dayName]
      );
    }
  });

  it('enforces cross-endpoint lock contention between POST /api/appointments and PATCH /api/appointments/[id]/reschedule on the same slot', async () => {
    const db = await getDb();
    const { date, dayName } = getNextOpenWeekday(6);

    await db.run(
      `UPDATE clinic_schedules SET max_slots_per_hour = 1 WHERE clinic_id = 1 AND day_of_week = ?`,
      [dayName]
    );

    try {
      // Seed Maria's initial booking on 09:15 so she can attempt to reschedule into 11:30
      const seedRes = await appointmentsPost(
        new Request('http://localhost:3000/api/appointments', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mariaToken}`,
          },
          body: JSON.stringify({
            pet_id: luna.pet_id,
            clinic_id: 1,
            service_type: 'General Clinical Checkup',
            schedule_date: date,
            time_slot: '09:15',
            idempotency_key: 'seed-for-reschedule-race',
          }),
        })
      );
      assert.equal(seedRes.status, 201);
      const seededAppt = (await seedRes.json()) as Appointment;

      const contendedSlot = '11:30';
      const [createRes, rescheduleRes] = await Promise.all([
        appointmentsPost(
          new Request('http://localhost:3000/api/appointments', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${carlosToken}`,
            },
            body: JSON.stringify({
              pet_id: bantay.pet_id,
              clinic_id: 1,
              service_type: 'General Clinical Checkup',
              schedule_date: date,
              time_slot: contendedSlot,
              idempotency_key: 'cross-endpoint-create-1234',
            }),
          })
        ),
        appointmentReschedulePatch(
          new Request(`http://localhost:3000/api/appointments/${seededAppt.appt_id}/reschedule`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${mariaToken}`,
            },
            body: JSON.stringify({
              schedule_date: date,
              time_slot: contendedSlot,
            }),
          }),
          { params: Promise.resolve({ id: String(seededAppt.appt_id) }) }
        ),
      ]);

      const okCount = [createRes.status, rescheduleRes.status].filter(
        (s) => s === 200 || s === 201
      ).length;
      const conflictCount = [createRes.status, rescheduleRes.status].filter((s) => s === 409).length;

      assert.equal(okCount, 1, 'Expected exactly 1 operation to acquire the target slot');
      assert.equal(conflictCount, 1, 'Expected competing operation to fail with 409');

      const row = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM appointments
         WHERE clinic_id = 1 AND schedule_date = ? AND time_slot = ? AND status != 'Cancelled'`,
        [date, contendedSlot]
      );
      assert.equal(Number(row?.c ?? 0), 1);
    } finally {
      await db.run(
        `UPDATE clinic_schedules SET max_slots_per_hour = 3 WHERE clinic_id = 1 AND day_of_week = ?`,
        [dayName]
      );
    }
  });

  it('enforces user-scoped payload-bound idempotency (200 replay, 422 payload mismatch across pet/clinic/slot, and multi-user key isolation)', async () => {
    const db = await getDb();
    const { date } = getNextOpenWeekday(8);
    const sharedKey = 'idem-test-key-0001';

    const countBefore = Number(
      (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );

    // 1. Fresh booking -> 201
    const firstRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
          'Idempotency-Key': sharedKey,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '13:00',
        }),
      })
    );
    assert.equal(firstRes.status, 201);
    const firstAppt = (await firstRes.json()) as Appointment;

    // 2. Retry same user + same key + same payload (body key) -> 200 + X-Idempotent-Replay + zero extra rows
    const retryRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '13:00',
          idempotency_key: sharedKey,
        }),
      })
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.headers.get('X-Idempotent-Replay'), 'true');
    const retryAppt = (await retryRes.json()) as Appointment;
    assert.equal(retryAppt.appt_id, firstAppt.appt_id);

    // 3. Same key, different pet -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
    const diffPetRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
          'Idempotency-Key': sharedKey,
        },
        body: JSON.stringify({
          pet_id: luna.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '13:00',
        }),
      })
    );
    assert.equal(diffPetRes.status, 422);
    const diffPetBody = (await diffPetRes.json()) as { code: string };
    assert.equal(diffPetBody.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

    // 4. Same key, different clinic -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
    const diffClinicRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
          'Idempotency-Key': sharedKey,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          clinic_id: 2,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '13:00',
        }),
      })
    );
    assert.equal(diffClinicRes.status, 422);
    assert.equal(((await diffClinicRes.json()) as { code: string }).code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

    // 5. Same key, different time slot -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
    const diffSlotRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
          'Idempotency-Key': sharedKey,
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '14:30',
        }),
      })
    );
    assert.equal(diffSlotRes.status, 422);

    // 6. Conflicting header vs body key -> 400
    const conflictKeyRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
          'Idempotency-Key': 'header-key-11111',
        },
        body: JSON.stringify({
          pet_id: milo.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '14:30',
          idempotency_key: 'body-key-22222',
        }),
      })
    );
    assert.equal(conflictKeyRes.status, 400);

    // 7. Different authenticated user reusing same key string succeeds cleanly -> user-scoped uniqueness!
    const otherUserRes = await appointmentsPost(
      new Request('http://localhost:3000/api/appointments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${carlosToken}`,
          'Idempotency-Key': sharedKey,
        },
        body: JSON.stringify({
          pet_id: bantay.pet_id,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: date,
          time_slot: '15:15',
        }),
      })
    );
    assert.equal(otherUserRes.status, 201);

    const countAfter = Number(
      (await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );
    assert.equal(countAfter, countBefore + 2);

    // 8. M6 ablation knockout flag (`enableIdempotency: false`) ignores idempotency keys
    await assert.rejects(
      () =>
        createTransactionalAppointmentWithMeta(
          {
            pet_id: milo.pet_id,
            clinic_id: 1,
            service_type: 'General Clinical Checkup',
            schedule_date: date,
            time_slot: '13:00',
            idempotency_key: sharedKey,
          },
          mariaOwner,
          { enableIdempotency: false }
        ),
      (err: unknown) => err instanceof AppointmentConflictError && err.status === 409
    );
  });

  it('rolls back partial appointment rows on mid-transaction failure, executes pg_advisory_xact_lock BEFORE checks, and enforces idempotency on compiled PostgreSQL (PGlite)', async () => {
    const sqliteDb = await getDb();
    const { date: sqliteDate } = getNextOpenWeekday(10);

    const apptsBefore = Number(
      (await sqliteDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0
    );
    const notifsBefore = Number(
      (await sqliteDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications'))?.c ?? 0
    );

    // 1. SQLite injected mid-transaction failure AFTER appointment INSERT must roll back completely
    await assert.rejects(
      () =>
        createTransactionalAppointmentWithMeta(
          {
            pet_id: milo.pet_id,
            clinic_id: 1,
            service_type: 'General Clinical Checkup',
            schedule_date: sqliteDate,
            time_slot: '09:15',
            idempotency_key: 'rollback-recovery-key',
          },
          mariaOwner,
          {
            onAfterAppointmentInsertHook: async () => {
              throw new Error('INJECTED_MID_TX_FAULT');
            },
          }
        ),
      /INJECTED_MID_TX_FAULT/
    );

    assert.equal(
      Number((await sqliteDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0),
      apptsBefore,
      'Injected mid-tx failure must leave zero partial appointment rows'
    );
    assert.equal(
      Number((await sqliteDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications'))?.c ?? 0),
      notifsBefore
    );

    // Retry with the same key after rollback succeeds cleanly!
    const recovered = await createTransactionalAppointmentWithMeta(
      {
        pet_id: milo.pet_id,
        clinic_id: 1,
        service_type: 'General Clinical Checkup',
        schedule_date: sqliteDate,
        time_slot: '09:15',
        idempotency_key: 'rollback-recovery-key',
      },
      mariaOwner
    );
    assert.equal(recovered.replayed, false);
    assert.equal(
      Number((await sqliteDb.get<{ c: number }>('SELECT COUNT(*) AS c FROM appointments'))?.c ?? 0),
      apptsBefore + 1
    );

    // 2. Compiled PostgreSQL (PGlite): verify pg_advisory_xact_lock ordering, rollback, idempotency replay + 422, and reschedule lock
    const pg = new PGlite();
    try {
      await runMigrations(createPgSessionMigrationTarget(pg));
      const { date: pgDate, dayName: pgDay } = getNextOpenWeekday(11);

      await pg.query(
        `INSERT INTO clinics (clinic_id, clinic_name, location, contact_info, services_offered, slot_duration_minutes, default_max_per_slot, verified)
         VALUES (1, 'Healthy Paws PG', 'Naga City', '0917', 'General Clinical Checkup', 45, 2, 1)`
      );
      await pg.query(
        `INSERT INTO clinic_schedules (clinic_id, day_of_week, is_open, open_time, close_time, max_slots_per_hour)
         VALUES (1, $1, 1, '08:30', '17:30', 2)`,
        [pgDay]
      );
      await pg.query(
        `INSERT INTO users (user_id, full_name, email, password_hash, role)
         VALUES (1, 'Maria PG', 'maria@pg.local', 'hash', 'owner')`
      );
      await pg.query(
        `INSERT INTO pets (pet_id, owner_id, name, species, breed, sex, date_of_birth)
         VALUES (1, 1, 'Milo', 'Canine', 'Golden Retriever', 'Male', '2023-01-01')`
      );

      const traceLog: ExecutedQueryTrace[] = [];
      const pgClient = createTracingPgliteDbClient(pg, traceLog);
      const pgActor: User = {
        user_id: 1,
        full_name: 'Maria PG',
        email: 'maria@pg.local',
        role: 'owner',
        created_at: '2026-12-11T00:00:00Z',
      };

      // 2A. Mid-tx rollback on PostgreSQL
      await assert.rejects(
        () =>
          createTransactionalAppointmentWithMeta(
            {
              pet_id: 1,
              clinic_id: 1,
              service_type: 'General Clinical Checkup',
              schedule_date: pgDate,
              time_slot: '09:15',
              idempotency_key: 'pg-rollback-idem-key',
            },
            pgActor,
            {
              dbOverride: pgClient,
              onAfterAppointmentInsertHook: async () => {
                throw new Error('PG_INJECTED_FAULT');
              },
            }
          ),
        /PG_INJECTED_FAULT/
      );
      const pgCountAfterFault = await pg.query('SELECT COUNT(*) AS c FROM appointments');
      assert.equal(Number((pgCountAfterFault.rows[0] as { c: string }).c), 0);

      // 2B. Clean PostgreSQL create + lock ordering assertion
      traceLog.length = 0;
      const expectedDateKey = encodeCanonicalBookingLockDate(pgDate);
      const pgCreated = await createTransactionalAppointmentWithMeta(
        {
          pet_id: 1,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: pgDate,
          time_slot: '09:15',
          idempotency_key: 'pg-valid-idem-0001',
        },
        pgActor,
        { dbOverride: pgClient }
      );
      assert.equal(pgCreated.replayed, false);

      const lockIdx = traceLog.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const idemIdx = traceLog.findIndex((q) => q.sql.includes('idempotency_payload_hash'));
      const capIdx = traceLog.findIndex((q) => q.sql.includes('COUNT(*) as booked_count'));
      const insIdx = traceLog.findIndex((q) => q.sql.startsWith('INSERT INTO appointments'));
      assert.ok(lockIdx > 0, 'Expected pg_advisory_xact_lock after BEGIN');
      assert.deepEqual(traceLog[lockIdx].params, [1, expectedDateKey]);
      assert.ok(lockIdx < idemIdx && idemIdx < capIdx && capIdx < insIdx);

      // 2C. PostgreSQL idempotency replay (200 equivalent) + payload mismatch (422)
      const pgReplay = await createTransactionalAppointmentWithMeta(
        {
          pet_id: 1,
          clinic_id: 1,
          service_type: 'General Clinical Checkup',
          schedule_date: pgDate,
          time_slot: '09:15',
          idempotency_key: 'pg-valid-idem-0001',
        },
        pgActor,
        { dbOverride: pgClient }
      );
      assert.equal(pgReplay.replayed, true);
      assert.equal(pgReplay.appointment.appt_id, pgCreated.appointment.appt_id);

      await assert.rejects(
        () =>
          createTransactionalAppointmentWithMeta(
            {
              pet_id: 1,
              clinic_id: 1,
              service_type: 'General Clinical Checkup',
              schedule_date: pgDate,
              time_slot: '10:00',
              idempotency_key: 'pg-valid-idem-0001',
            },
            pgActor,
            { dbOverride: pgClient }
          ),
        (err: unknown) =>
          err instanceof AppointmentConflictError &&
          err.status === 422 &&
          err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
      );

      // 2D. PostgreSQL reschedule also acquires pg_advisory_xact_lock BEFORE capacity check & UPDATE
      traceLog.length = 0;
      const pgResched = await rescheduleTransactionalAppointment(
        pgCreated.appointment.appt_id,
        { schedule_date: pgDate, time_slot: '10:00' },
        pgActor,
        { dbOverride: pgClient }
      );
      assert.equal(pgResched.time_slot, '10:00');
      const rLockIdx = traceLog.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const rCapIdx = traceLog.findIndex((q) => q.sql.includes('COUNT(*) as booked_count'));
      const rUpdIdx = traceLog.findIndex((q) => q.sql.startsWith('UPDATE appointments'));
      assert.ok(rLockIdx > 0 && rLockIdx < rCapIdx && rCapIdx < rUpdIdx);
    } finally {
      await pg.close();
    }
  });
});
