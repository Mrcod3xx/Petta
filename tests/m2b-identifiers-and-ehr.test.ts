import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

import { POST as assistantPost } from '@/app/api/assistant/route';
import { GET as clinicalSnapshotGet } from '@/app/api/pets/[id]/clinical-snapshot/route';
import { PATCH as petPatch } from '@/app/api/pets/[id]/route';
import { POST as petsPost } from '@/app/api/pets/route';
import { createSession } from '@/lib/auth';
import { getDb, resetDbForTests, type DbClient, type DbExecutor, type SqlParam } from '@/lib/db';
import { createPgSessionMigrationTarget, runMigrations } from '@/lib/migrations/runner';
import {
  ALLOWED_IDENTIFIER_STATUS_TRANSITIONS,
  bindOrReplacePetIdentifier,
  IdentifierServiceError,
  isAllowedIdentifierTransition,
  lookupPetIdentifier,
  transitionPetIdentifierStatus,
} from '@/lib/services/pet-identifiers';
import {
  buildPatientClinicalSnapshot,
  serializeSnapshotForUntrustedPrompt,
} from '@/lib/services/temporal-ehr';
import { addDaysFormatted } from '@/lib/slots';
import type { PatientClinicalSnapshot, Pet, User } from '@/types';

function createPgliteDbClient(pg: PGlite): DbClient {
  const toPg = (sql: string) => {
    let idx = 0;
    return sql.replace(/\?/g, () => `$${++idx}`);
  };
  const withReturning = (sql: string) => {
    const t = sql.trim();
    return /^insert\s+/i.test(t) && !/\breturning\b/i.test(t) ? `${t} RETURNING *` : t;
  };
  const pickId = (row?: Record<string, unknown>): number => {
    if (!row) return 0;
    for (const k of [
      'identifier_id',
      'pet_id',
      'record_id',
      'vaccination_id',
      'appt_id',
      'user_id',
      'clinic_id',
    ]) {
      if (row[k] !== undefined && row[k] !== null) return Number(row[k]);
    }
    return 0;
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
      const res = await pg.query(toPg(withReturning(sql)), params);
      return {
        lastInsertRowid: pickId(res.rows[0] as Record<string, unknown> | undefined),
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

describe('Milestone 2b: Pet Identifier Service, Tier 0-2 Disclosure & Multi-Source Temporal EHR', () => {
  let mariaOwner: User;
  let carlosOwner: User;
  let drRenzVet: User;
  let adminUser: User;
  let mariaToken: string;
  let carlosToken: string;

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
    adminUser = users.find((u) => u.role === 'admin')!;

    assert.ok(mariaOwner && carlosOwner && drRenzVet && adminUser);

    mariaToken = await createSession(mariaOwner.user_id);
    carlosToken = await createSession(carlosOwner.user_id);
  });

  after(async () => {
    await resetDbForTests();
  });

  it('auto-applies Migration 001 on SQLite startup, backfills seeded pets, and exposes NO identifier lookup HTTP route in M2b', async () => {
    const db = await getDb();
    const milo = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Milo'`);
    const luna = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Luna'`);
    assert.ok(milo && luna);

    const miloIds = await db.all<{
      identifier_type: string;
      identifier_value: string;
      raw_value: string;
      status: string;
      verification_state: string;
      rfid_protocol: string | null;
    }>(`SELECT * FROM pet_identifiers WHERE pet_id = ?`, [milo.pet_id]);

    assert.equal(miloIds.length, 1);
    assert.equal(miloIds[0].identifier_type, 'iso_11784_microchip');
    assert.equal(miloIds[0].identifier_value, '985141002934812');
    assert.equal(miloIds[0].raw_value, '9851-4100-2934-812');
    assert.equal(miloIds[0].status, 'active');
    assert.equal(miloIds[0].verification_state, 'unverified_reported');
    assert.equal(miloIds[0].rfid_protocol, 'UNKNOWN');

    // Scope check: zero HTTP identifier lookup endpoint exists in M2b (deferred to Post-Proposal Track C)
    assert.equal(
      fs.existsSync(path.join(process.cwd(), 'app', 'api', 'pets', 'by-microchip')),
      false
    );
    assert.equal(
      fs.existsSync(path.join(process.cwd(), 'app', 'api', 'identifiers')),
      false
    );
  });

  it('enforces identifier lifecycle transitions, transactional dual-write to pets.microchip_id, and vet-verified owner tamper protection (SQLite & PostgreSQL)', async () => {
    // 1. Lifecycle transition matrix check
    assert.deepEqual(ALLOWED_IDENTIFIER_STATUS_TRANSITIONS.superseded, []);
    assert.deepEqual(ALLOWED_IDENTIFIER_STATUS_TRANSITIONS.revoked, []);
    assert.equal(isAllowedIdentifierTransition('active', 'superseded'), true);
    assert.equal(isAllowedIdentifierTransition('active', 'revoked'), true);
    assert.equal(isAllowedIdentifierTransition('conflict_flagged', 'active'), true);
    assert.equal(isAllowedIdentifierTransition('superseded', 'active'), false);
    assert.equal(isAllowedIdentifierTransition('revoked', 'active'), false);

    // 2. Test full lifecycle & dual-write via pet CRUD routes + service on SQLite
    const createRes = await petsPost(
      new Request('http://localhost:3000/api/pets', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          name: 'Choco',
          species: 'Canine',
          breed: 'Shih Tzu',
          sex: 'Male',
          date_of_birth: '2024-03-10',
          current_weight_kg: 5.2,
          allergies: '',
          microchip_id: '9851-4100-7777-111',
        }),
      })
    );
    assert.equal(createRes.status, 201);
    const choco = (await createRes.json()) as Pet;
    assert.equal(choco.microchip_id, '985141007777111');

    // Vet physically verifies Choco's chip (upgrading unverified_reported -> vet_verified_physical)
    const verifiedRec = await bindOrReplacePetIdentifier({
      petId: choco.pet_id,
      identifierType: 'iso_11784_microchip',
      rawInput: '985141007777111',
      rfidProtocol: 'FDX_B',
      verificationState: 'vet_verified_physical',
      actor: drRenzVet,
    });
    assert.equal(verifiedRec.verificationState, 'vet_verified_physical');
    assert.equal(verifiedRec.rfidProtocol, 'FDX_B');
    assert.equal(verifiedRec.verifiedByUserId, drRenzVet.user_id);

    // Owner attempting to overwrite vet-verified chip via PATCH /api/pets/[id] MUST fail with 403
    const tamperRes = await petPatch(
      new Request(`http://localhost:3000/api/pets/${choco.pet_id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          name: 'Choco',
          species: 'Canine',
          breed: 'Shih Tzu',
          sex: 'Male',
          date_of_birth: '2024-03-10',
          current_weight_kg: 5.2,
          allergies: '',
          microchip_id: '985141007777222',
        }),
      }),
      { params: Promise.resolve({ id: String(choco.pet_id) }) }
    );
    assert.equal(tamperRes.status, 403);

    const db = await getDb();
    const chocoAfterTamper = await db.get<Pet>(`SELECT * FROM pets WHERE pet_id = ?`, [
      choco.pet_id,
    ]);
    assert.equal(chocoAfterTamper?.microchip_id, '985141007777111');

    // Authorized vet replacement succeeds, marks old row superseded with superseded_by, and dual-writes pets.microchip_id
    const replacedRec = await bindOrReplacePetIdentifier({
      petId: choco.pet_id,
      identifierType: 'iso_11784_microchip',
      rawInput: '9851-4100-7777-222',
      rfidProtocol: 'HDX',
      verificationState: 'vet_verified_physical',
      changeReason: 'chip_migration_replacement',
      actor: drRenzVet,
    });
    assert.equal(replacedRec.identifierValue, '985141007777222');
    assert.equal(replacedRec.status, 'active');

    const chocoAfterVetReplace = await db.get<Pet>(`SELECT * FROM pets WHERE pet_id = ?`, [
      choco.pet_id,
    ]);
    assert.equal(chocoAfterVetReplace?.microchip_id, '985141007777222');

    const oldRow = await db.get<{ status: string; superseded_by: number }>(
      `SELECT status, superseded_by FROM pet_identifiers WHERE identifier_id = ?`,
      [verifiedRec.identifierId]
    );
    assert.equal(oldRow?.status, 'superseded');
    assert.equal(Number(oldRow?.superseded_by), replacedRec.identifierId);

    // Terminal state invariant: superseded -> active MUST reject with 409 even for admin
    await assert.rejects(
      () =>
        transitionPetIdentifierStatus({
          identifierId: verifiedRec.identifierId,
          targetStatus: 'active',
          reason: 'illegal_reactivation_attempt',
          actor: adminUser,
        }),
      (err: unknown) => err instanceof IdentifierServiceError && err.status === 409
    );

    // 3. Also verify identical bind + replacement + conflict_flagged resolution on real PostgreSQL (PGlite)
    const pg = new PGlite();
    try {
      await runMigrations(createPgSessionMigrationTarget(pg));
      const pgClient = createPgliteDbClient(pg);
      await pgClient.run(
        `INSERT INTO users (full_name, email, password_hash, role)
         VALUES ('PG Owner', 'pgowner@test.local', 'h', 'owner'),
                ('PG Vet', 'pgvet@test.local', 'h', 'vet')`
      );
      await pgClient.run(
        `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth)
         VALUES (1, 'PgDog', 'Canine', 'Aspin', 'Male', '2023-05-05')`
      );

      const pgOwner: User = {
        user_id: 1,
        full_name: 'PG Owner',
        email: 'pgowner@test.local',
        role: 'owner',
        created_at: new Date().toISOString(),
      };
      const pgVet: User = {
        user_id: 2,
        full_name: 'PG Vet',
        email: 'pgvet@test.local',
        role: 'vet',
        created_at: new Date().toISOString(),
      };

      const boundPg = await bindOrReplacePetIdentifier(
        {
          petId: 1,
          identifierType: 'ehealth_card',
          rawInput: 'NAGA-EHC-2026-0001',
          actor: pgOwner,
        },
        pgClient
      );
      assert.equal(boundPg.status, 'active');

      const flaggedPg = await transitionPetIdentifierStatus(
        {
          identifierId: boundPg.identifierId,
          targetStatus: 'conflict_flagged',
          reason: 'audit_hold',
          actor: pgVet,
        },
        pgClient
      );
      assert.equal(flaggedPg.status, 'conflict_flagged');

      // Owner cannot resolve conflict_flagged -> active (403)
      await assert.rejects(
        () =>
          transitionPetIdentifierStatus(
            {
              identifierId: boundPg.identifierId,
              targetStatus: 'active',
              reason: 'owner_self_clear',
              actor: pgOwner,
            },
            pgClient
          ),
        (err: unknown) => err instanceof IdentifierServiceError && err.status === 403
      );

      // Vet CAN resolve conflict_flagged -> active
      const resolvedPg = await transitionPetIdentifierStatus(
        {
          identifierId: boundPg.identifierId,
          targetStatus: 'active',
          reason: 'physical_card_verified',
          actor: pgVet,
        },
        pgClient
      );
      assert.equal(resolvedPg.status, 'active');
    } finally {
      await pg.close();
    }
  });

  it('enforces explicit lookup namespaces and exact [-90d, +30d] Tier 0-2 active care relationship boundaries', async () => {
    const db = await getDb();
    const refNow = new Date('2026-12-11T12:00:00Z');

    // Create a clean test pet owned by Maria with an active ISO chip and an anti-rabies record at Clinic 1
    const petInsert = await db.run(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, allergies)
       VALUES (?, 'BoundaryDog', 'Canine', 'Aspin', 'Female', '2023-04-01', 'Beef')`,
      [mariaOwner.user_id]
    );
    const petId = petInsert.lastInsertRowid;

    await bindOrReplacePetIdentifier({
      petId,
      identifierType: 'iso_11784_microchip',
      rawInput: '985141005555001',
      actor: mariaOwner,
      referenceNow: refNow,
    });

    const recInsert = await db.run(
      `INSERT INTO medical_records (pet_id, clinic_id, vet_id, record_type, date_administered, weight_kg, diagnosis)
       VALUES (?, 1, ?, 'vaccine', '2026-10-01', 14.2, 'Anti-rabies vaccination')`,
      [petId, drRenzVet.user_id]
    );
    await db.run(
      `INSERT INTO vaccination_ledger (record_id, pet_id, vaccine_name, batch_lot_number, date_administered, next_due_date)
       VALUES (?, ?, 'Anti-Rabies Vaccine', 'RAB-01', '2026-10-01', '2027-10-01')`,
      [recInsert.lastInsertRowid, petId]
    );

    // Vet at verified Clinic 2 (Metro Vet Care Center, verified=1, ZERO medical_records for BoundaryDog)
    const clinic2Vet: User = {
      user_id: 901,
      full_name: 'Dr. External Clinic2',
      email: 'ext2@metro.vet',
      role: 'vet',
      clinic_id: 2,
      created_at: refNow.toISOString(),
    };

    // Vet at UNVERIFIED Clinic 3 (Animal Wellness Haven, verified=0)
    const unverifiedClinic3Vet: User = {
      user_id: 902,
      full_name: 'Dr. Unverified Clinic3',
      email: 'ext3@unverified.vet',
      role: 'vet',
      clinic_id: 3,
      created_at: refNow.toISOString(),
    };

    // 1. Unverified clinic is blocked with 403
    await assert.rejects(
      () =>
        lookupPetIdentifier({
          identifierType: 'iso_11784_microchip',
          identifierValue: '985141005555001',
          actor: unverifiedClinic3Vet,
          referenceNow: refNow,
        }),
      (err: unknown) => err instanceof IdentifierServiceError && err.status === 403
    );

    // 2. Unrelated owner (Carlos) probing Maria's microchip is blocked with 403
    await assert.rejects(
      () =>
        lookupPetIdentifier({
          identifierType: 'iso_11784_microchip',
          identifierValue: '985141005555001',
          actor: carlosOwner,
          referenceNow: refNow,
        }),
      (err: unknown) => err instanceof IdentifierServiceError && err.status === 403
    );

    // 3. Wrong namespace (looking up 15-digit value as ehealth_card) returns Tier 0 unmatched
    const wrongNamespace = await lookupPetIdentifier({
      identifierType: 'ehealth_card',
      identifierValue: '985141005555001',
      actor: clinic2Vet,
      referenceNow: refNow,
    });
    assert.equal(wrongNamespace.tier, 0);
    assert.equal(wrongNamespace.matched, false);

    // 4. Verified external Clinic 2 with NO appointments -> Tier 1 (minimal disclosure, ZERO owner PII or clinical chart)
    const tier1NoAppt = await lookupPetIdentifier({
      identifierType: 'iso_11784_microchip',
      identifierValue: '985141005555001',
      actor: clinic2Vet,
      referenceNow: refNow,
    });
    assert.equal(tier1NoAppt.tier, 1);
    if (tier1NoAppt.tier === 1) {
      assert.equal(tier1NoAppt.species, 'Canine');
      assert.equal(tier1NoAppt.rabiesComplianceStatus, 'up_to_date');
      assert.equal(tier1NoAppt.managingClinicRelayAvailable, true);
      assert.equal('snapshot' in tier1NoAppt, false);
      assert.equal('owner_name' in tier1NoAppt, false);
    }

    // Helper to test exact appointment day offsets at Clinic 2
    const testDayOffset = async (
      offsetDays: number,
      status: 'Confirmed' | 'Cancelled' = 'Confirmed'
    ) => {
      await db.run(`DELETE FROM appointments WHERE pet_id = ? AND clinic_id = 2`, [petId]);
      const dateStr = addDaysFormatted(refNow, offsetDays);
      await db.run(
        `INSERT INTO appointments (pet_id, owner_id, clinic_id, service_type, schedule_date, time_slot, date_time, status)
         VALUES (?, ?, 2, 'Checkup', ?, '10:00', ?, ?)`,
        [petId, mariaOwner.user_id, dateStr, `${dateStr}T10:00:00`, status]
      );
      return lookupPetIdentifier({
        identifierType: 'iso_11784_microchip',
        identifierValue: '985141005555001',
        actor: clinic2Vet,
        referenceNow: refNow,
      });
    };

    // Exact boundary checks: -91d -> Tier 1; -90d -> Tier 2; +30d -> Tier 2; +31d -> Tier 1; -5d Cancelled -> Tier 1
    assert.equal((await testDayOffset(-91)).tier, 1, 'Expected -91 days to fall outside care window (Tier 1)');
    assert.equal((await testDayOffset(-90)).tier, 2, 'Expected -90 days to qualify for active care window (Tier 2)');
    assert.equal((await testDayOffset(30)).tier, 2, 'Expected +30 days to qualify for active care window (Tier 2)');
    assert.equal((await testDayOffset(31)).tier, 1, 'Expected +31 days to fall outside care window (Tier 1)');
    assert.equal(
      (await testDayOffset(-5, 'Cancelled')).tier,
      1,
      'Expected Cancelled appointment inside window NOT to grant Tier 2 access'
    );
  });

  it('computes all 5 AllergyStatus states, multi-record weight trajectory provenance, weight conflicts, and staleness accurately', async () => {
    const db = await getDb();
    const refNow = new Date('2026-12-11T12:00:00Z');

    // 1. Seeded Luna -> vet_confirmed ('Chicken')
    const luna = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Luna'`);
    const lunaSnap = await buildPatientClinicalSnapshot(luna!.pet_id, { referenceNow: refNow });
    assert.ok(lunaSnap);
    assert.equal(lunaSnap.allergyStatus, 'vet_confirmed');
    assert.ok(lunaSnap.allergies.some((a) => a.value === 'Chicken'));
    assert.ok(
      lunaSnap.allergies[0].provenance.some((p) => p.sourceTable === 'medical_records' && p.authority === 'vet_verified')
    );

    // 2. Seeded Bantay -> owner_reported_unverified ('Sulfonamide antibiotics')
    const bantay = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Bantay'`);
    const bantaySnap = await buildPatientClinicalSnapshot(bantay!.pet_id, { referenceNow: refNow });
    assert.ok(bantaySnap);
    assert.equal(bantaySnap.allergyStatus, 'owner_reported_unverified');

    // 3. Seeded Milo -> no_known_allergies ('None known' on profile, no food/drug allergen in vet otitis note)
    const milo = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Milo'`);
    const miloSnap = await buildPatientClinicalSnapshot(milo!.pet_id, { referenceNow: refNow });
    assert.ok(miloSnap);
    assert.equal(miloSnap.allergyStatus, 'no_known_allergies');

    // 4. Unrecorded allergy + multi-visit weight drop (30.4 -> 29.5 -> 28.2 = -2.2 kg / -7.2%) + profile weight conflict (31.0 kg)
    const unrecPetRes = await db.run(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, current_weight_kg, allergies)
       VALUES (?, 'TrajectoryDog', 'Canine', 'Labrador', 'Male', '2018-01-15', 31.0, NULL)`,
      [mariaOwner.user_id]
    );
    const trajPetId = unrecPetRes.lastInsertRowid;

    const r1 = await db.run(
      `INSERT INTO medical_records (pet_id, clinic_id, vet_id, record_type, date_administered, weight_kg, notes)
       VALUES (?, 1, ?, 'note', '2026-02-01', 30.4, 'Baseline check')`,
      [trajPetId, drRenzVet.user_id]
    );
    const r2 = await db.run(
      `INSERT INTO medical_records (pet_id, clinic_id, vet_id, record_type, date_administered, weight_kg, notes)
       VALUES (?, 1, ?, 'note', '2026-03-15', 29.5, 'Mid check')`,
      [trajPetId, drRenzVet.user_id]
    );
    const r3 = await db.run(
      `INSERT INTO medical_records (pet_id, clinic_id, vet_id, record_type, date_administered, weight_kg, notes)
       VALUES (?, 1, ?, 'note', '2026-04-10', 28.2, 'Latest check — >180d ago to also test stale weight')`,
      [trajPetId, drRenzVet.user_id]
    );

    const trajSnap = await buildPatientClinicalSnapshot(trajPetId, { referenceNow: refNow });
    assert.ok(trajSnap);
    assert.equal(trajSnap.demographics.lifeStage, 'senior');
    assert.equal(trajSnap.allergyStatus, 'unrecorded');
    assert.ok(trajSnap.dataQuality.missingCriticalFields.includes('allergy_declaration'));

    // Multi-record provenance must cite all 3 contributing medical_records IDs
    assert.equal(trajSnap.weightTrajectory.value.baselineVetKg, 30.4);
    assert.equal(trajSnap.weightTrajectory.value.previousVetKg, 29.5);
    assert.equal(trajSnap.weightTrajectory.value.latestKg, 28.2);
    assert.equal(trajSnap.weightTrajectory.value.absoluteChangeKg, -2.2);
    assert.equal(trajSnap.weightTrajectory.value.percentageChange, -7.2);
    assert.equal(trajSnap.weightTrajectory.value.trend, 'decreasing');
    assert.deepEqual(
      trajSnap.weightTrajectory.provenance.map((p) => p.sourceRecordId),
      [r1.lastInsertRowid, r2.lastInsertRowid, r3.lastInsertRowid]
    );

    // Must detect conflict between 31.0 kg profile weight and 28.2 kg vet weight + stale weight (>180 days)
    const weightConflict = trajSnap.dataQuality.conflicts.find((c) => c.field === 'weight_kg');
    assert.ok(weightConflict, 'Expected weight conflict between 31.0 kg profile and 28.2 kg vet record');
    assert.equal(weightConflict.resolvedValue, 28.2);
    assert.ok(trajSnap.dataQuality.staleFields.some((s) => s.field === 'weight_kg'));

    // 5. Conflicting allergy state ('None' on profile vs 'Suspected fish protein allergy' in vet record)
    const conflictAllergyPetRes = await db.run(
      `INSERT INTO pets (owner_id, name, species, breed, sex, date_of_birth, allergies)
       VALUES (?, 'ConflictCat', 'Feline', 'Puspin', 'Female', '2023-07-01', 'None')`,
      [mariaOwner.user_id]
    );
    const conflictCatId = conflictAllergyPetRes.lastInsertRowid;
    await db.run(
      `INSERT INTO medical_records (pet_id, clinic_id, vet_id, record_type, date_administered, clinical_findings)
       VALUES (?, 1, ?, 'note', '2026-11-10', 'Suspected fish protein allergy noted after tuna diet.')`,
      [conflictCatId, drRenzVet.user_id]
    );

    const conflictSnap = await buildPatientClinicalSnapshot(conflictCatId, {
      referenceNow: refNow,
    });
    assert.ok(conflictSnap);
    assert.equal(
      conflictSnap.allergyStatus,
      'conflicting',
      'Conflicting NKDA + vet allergen must NEVER resolve silently to no_known_allergies'
    );
    assert.ok(conflictSnap.allergies.some((a) => a.value === 'Fish'));
    assert.ok(conflictSnap.dataQuality.conflicts.some((c) => c.field === 'allergies'));

    // Untrusted prompt serializer wraps facts inside <patient_facts_readonly> delimiters
    const serialized = serializeSnapshotForUntrustedPrompt(conflictSnap);
    assert.ok(serialized.startsWith('<patient_facts_readonly>'));
    assert.ok(serialized.endsWith('</patient_facts_readonly>'));
    assert.match(serialized, /conflicting: Fish/);
  });

  it('enforces authorization on GET /api/pets/[id]/clinical-snapshot and attaches clinical_snapshot on POST /api/assistant only for authorized pets', async () => {
    const db = await getDb();
    const milo = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Milo'`);
    const bantay = await db.get<Pet>(`SELECT * FROM pets WHERE name = 'Bantay'`);
    assert.ok(milo && bantay);

    // 1. Unauthenticated -> 401
    const unauthRes = await clinicalSnapshotGet(
      new Request(`http://localhost:3000/api/pets/${milo.pet_id}/clinical-snapshot`, {
        headers: { Authorization: 'Bearer invalid-token' },
      }),
      { params: Promise.resolve({ id: String(milo.pet_id) }) }
    );
    assert.equal(unauthRes.status, 401);

    // 2. Carlos attempting to read Maria's pet snapshot -> 403
    const forbiddenRes = await clinicalSnapshotGet(
      new Request(`http://localhost:3000/api/pets/${milo.pet_id}/clinical-snapshot`, {
        headers: { Authorization: `Bearer ${carlosToken}` },
      }),
      { params: Promise.resolve({ id: String(milo.pet_id) }) }
    );
    assert.equal(forbiddenRes.status, 403);

    // 3. Maria reading her own pet Milo's snapshot -> 200
    const okRes = await clinicalSnapshotGet(
      new Request(`http://localhost:3000/api/pets/${milo.pet_id}/clinical-snapshot`, {
        headers: { Authorization: `Bearer ${mariaToken}` },
      }),
      { params: Promise.resolve({ id: String(milo.pet_id) }) }
    );
    assert.equal(okRes.status, 200);
    const snapJson = (await okRes.json()) as PatientClinicalSnapshot;
    assert.equal(snapJson.petId, milo.pet_id);
    assert.equal(snapJson.demographics.name, 'Milo');

    // 4. POST /api/assistant attaches clinical_snapshot for Maria's own pet, but returns null snapshot if passed Carlos's Bantay
    const ownAssistantRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          message: 'How is Milo doing?',
          pet_id: milo.pet_id,
        }),
      })
    );
    const ownBody = (await ownAssistantRes.json()) as {
      clinical_snapshot: PatientClinicalSnapshot | null;
    };
    assert.ok(ownBody.clinical_snapshot);
    assert.equal(ownBody.clinical_snapshot.petId, milo.pet_id);

    const crossOwnerAssistantRes = await assistantPost(
      new Request('http://localhost:3000/api/assistant', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mariaToken}`,
        },
        body: JSON.stringify({
          message: 'Check Bantay records',
          pet_id: bantay.pet_id,
        }),
      })
    );
    const crossBody = (await crossOwnerAssistantRes.json()) as {
      clinical_snapshot: PatientClinicalSnapshot | null;
    };
    assert.equal(crossBody.clinical_snapshot, null);
  });
});
