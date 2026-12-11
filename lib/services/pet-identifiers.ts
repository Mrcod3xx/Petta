import { getDb, type DbClient, type DbExecutor } from '@/lib/db';
import { classifyLegacyIdentifier } from '@/lib/migrations/001-backfill-identifiers';
import {
  buildPatientClinicalSnapshot,
  mapIdentifierRowToRecord,
} from '@/lib/services/temporal-ehr';
import { addDaysFormatted, formatLocalDate } from '@/lib/slots';
import type {
  PatientClinicalSnapshot,
  PetIdentifierRecord,
  PetIdentifierStatus,
  PetIdentifierType,
  PetIdentifierVerificationState,
  User,
} from '@/types';

export const CARE_WINDOW_PAST_DAYS = 90;
export const CARE_WINDOW_FUTURE_DAYS = 30;

export const ALLOWED_IDENTIFIER_STATUS_TRANSITIONS: Record<
  PetIdentifierStatus,
  readonly PetIdentifierStatus[]
> = {
  active: ['superseded', 'revoked', 'conflict_flagged'],
  conflict_flagged: ['active', 'revoked'],
  superseded: [], // Terminal historical state — never reactivated
  revoked: [], // Terminal historical state — never reactivated
};

export class IdentifierServiceError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'IdentifierServiceError';
    this.status = status;
  }
}

export function isAllowedIdentifierTransition(
  fromStatus: PetIdentifierStatus,
  toStatus: PetIdentifierStatus
): boolean {
  return ALLOWED_IDENTIFIER_STATUS_TRANSITIONS[fromStatus].includes(toStatus);
}

export function normalizeIdentifierValueForType(
  identifierType: PetIdentifierType,
  rawInput: string,
  issuerClinicId: number | null = null
): {
  normalizedValue: string;
  rawValue: string;
  issuerClinicId: number | null;
  formatValid: boolean;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new IdentifierServiceError('Identifier value cannot be empty', 400);
  }

  if (identifierType === 'clinic_legacy_id') {
    if (!issuerClinicId || !Number.isInteger(issuerClinicId) || issuerClinicId <= 0) {
      throw new IdentifierServiceError(
        'issuerClinicId is required for clinic_legacy_id identifiers',
        400
      );
    }
    return {
      normalizedValue: trimmed,
      rawValue: rawInput,
      issuerClinicId,
      formatValid: true,
    };
  }

  if (issuerClinicId !== null && issuerClinicId !== undefined) {
    throw new IdentifierServiceError(
      `issuerClinicId must be null for global/non-clinic identifierType "${identifierType}"`,
      400
    );
  }

  if (identifierType === 'iso_11784_microchip') {
    const compact = trimmed.replace(/[\s-]+/g, '');
    const formatValid = /^\d{15}$/.test(compact);
    return {
      normalizedValue: compact,
      rawValue: rawInput,
      issuerClinicId: null,
      formatValid,
    };
  }

  return {
    normalizedValue: trimmed,
    rawValue: rawInput,
    issuerClinicId: null,
    formatValid: true,
  };
}

/**
 * Single-source-of-truth projection: derives `pets.microchip_id` strictly from `pet_identifiers`
 * inside the caller's active transaction so legacy readers remain consistent without independent writes.
 */
export async function syncLegacyPetMicrochipColumnInTx(
  tx: DbExecutor,
  petId: number
): Promise<string | null> {
  const activeRows = await tx.all<Record<string, unknown>>(
    `SELECT *
     FROM pet_identifiers
     WHERE pet_id = ? AND status = 'active' AND issuer_clinic_id IS NULL
     ORDER BY
       CASE WHEN identifier_type = 'iso_11784_microchip' THEN 0 ELSE 1 END ASC,
       identifier_id DESC`,
    [petId]
  );

  const chosenValue =
    activeRows.length > 0 ? String(activeRows[0].identifier_value) : null;

  await tx.run(`UPDATE pets SET microchip_id = ? WHERE pet_id = ?`, [
    chosenValue,
    petId,
  ]);

  return chosenValue;
}

export async function bindOrReplacePetIdentifierInTx(
  tx: DbExecutor,
  params: {
    petId: number;
    identifierType: PetIdentifierType;
    rawInput: string;
    issuerClinicId?: number | null;
    rfidProtocol?: 'FDX_B' | 'HDX' | 'UNKNOWN' | null;
    verificationState?: PetIdentifierVerificationState;
    changeReason?: string;
    actor: User;
    referenceNow?: Date;
  }
): Promise<PetIdentifierRecord> {
  const pet = await tx.get<{ pet_id: number; owner_id: number }>(
    `SELECT pet_id, owner_id FROM pets WHERE pet_id = ?`,
    [params.petId]
  );
  if (!pet) {
    throw new IdentifierServiceError('Pet not found', 404);
  }

  const actor = params.actor;
  if (actor.role === 'owner' && Number(pet.owner_id) !== actor.user_id) {
    throw new IdentifierServiceError('You can only manage identifiers for your own pets', 403);
  }

  const requestedVerification: PetIdentifierVerificationState =
    params.verificationState ?? 'unverified_reported';
  if (requestedVerification === 'vet_verified_physical' && actor.role !== 'vet' && actor.role !== 'admin') {
    throw new IdentifierServiceError(
      'Only a licensed veterinarian or admin can record physical chip verification',
      403
    );
  }

  if (params.identifierType === 'clinic_legacy_id' && actor.role === 'owner') {
    throw new IdentifierServiceError(
      'Pet owners cannot assign clinic_legacy_id identifiers',
      403
    );
  }

  const normalized = normalizeIdentifierValueForType(
    params.identifierType,
    params.rawInput,
    params.issuerClinicId ?? null
  );

  if (params.identifierType === 'iso_11784_microchip' && !normalized.formatValid) {
    throw new IdentifierServiceError(
      'ISO 11784 microchip identifier must contain exactly 15 numeric digits',
      400
    );
  }

  // Check if another pet already holds this active identifier in the same namespace
  const existingHolder =
    normalized.issuerClinicId === null
      ? await tx.get<{ identifier_id: number; pet_id: number }>(
          `SELECT identifier_id, pet_id FROM pet_identifiers
           WHERE identifier_type = ? AND issuer_clinic_id IS NULL
             AND identifier_value = ? AND status = 'active'`,
          [params.identifierType, normalized.normalizedValue]
        )
      : await tx.get<{ identifier_id: number; pet_id: number }>(
          `SELECT identifier_id, pet_id FROM pet_identifiers
           WHERE identifier_type = ? AND issuer_clinic_id = ?
             AND identifier_value = ? AND status = 'active'`,
          [params.identifierType, normalized.issuerClinicId, normalized.normalizedValue]
        );

  if (existingHolder && Number(existingHolder.pet_id) !== params.petId) {
    throw new IdentifierServiceError(
      `Active identifier "${normalized.normalizedValue}" is already assigned to another pet`,
      409
    );
  }

  // Find current active identifier for this pet in the same type/clinic slot
  const currentActive =
    normalized.issuerClinicId === null
      ? await tx.get<Record<string, unknown>>(
          `SELECT * FROM pet_identifiers
           WHERE pet_id = ? AND identifier_type = ? AND issuer_clinic_id IS NULL AND status = 'active'
           ORDER BY identifier_id DESC LIMIT 1`,
          [params.petId, params.identifierType]
        )
      : await tx.get<Record<string, unknown>>(
          `SELECT * FROM pet_identifiers
           WHERE pet_id = ? AND identifier_type = ? AND issuer_clinic_id = ? AND status = 'active'
           ORDER BY identifier_id DESC LIMIT 1`,
          [params.petId, params.identifierType, normalized.issuerClinicId]
        );

  const nowIso = (params.referenceNow ?? new Date()).toISOString();

  if (currentActive) {
    const curRec = mapIdentifierRowToRecord(currentActive);

    // Owner cannot overwrite or alter a vet-verified physical identifier
    if (curRec.verificationState === 'vet_verified_physical' && actor.role === 'owner') {
      if (curRec.identifierValue !== normalized.normalizedValue) {
        throw new IdentifierServiceError(
          'Cannot overwrite a veterinarian-verified identifier; authorized veterinary replacement is required',
          403
        );
      }
      return curRec;
    }

    // Same value already active on this pet -> idempotent (or upgrade verification if vet/admin)
    if (curRec.identifierValue === normalized.normalizedValue) {
      if (
        requestedVerification === 'vet_verified_physical' &&
        curRec.verificationState !== 'vet_verified_physical'
      ) {
        await tx.run(
          `UPDATE pet_identifiers
           SET verification_state = 'vet_verified_physical',
               verified_by = ?,
               verified_at = ?,
               rfid_protocol = COALESCE(?, rfid_protocol)
           WHERE identifier_id = ?`,
          [actor.user_id, nowIso, params.rfidProtocol ?? null, curRec.identifierId]
        );
        const upgraded = await tx.get<Record<string, unknown>>(
          `SELECT * FROM pet_identifiers WHERE identifier_id = ?`,
          [curRec.identifierId]
        );
        await syncLegacyPetMicrochipColumnInTx(tx, params.petId);
        return mapIdentifierRowToRecord(upgraded!);
      }
      await syncLegacyPetMicrochipColumnInTx(tx, params.petId);
      return curRec;
    }
  }

  const effectiveProtocol =
    params.identifierType === 'iso_11784_microchip'
      ? params.rfidProtocol ?? 'UNKNOWN'
      : null;

  const insertRes = await tx.run(
    `INSERT INTO pet_identifiers (
      pet_id,
      identifier_type,
      issuer_clinic_id,
      identifier_value,
      raw_value,
      rfid_protocol,
      status,
      verification_state,
      verified_by,
      verified_at,
      superseded_by,
      change_reason
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?)`,
    [
      params.petId,
      params.identifierType,
      normalized.issuerClinicId,
      normalized.normalizedValue,
      normalized.rawValue,
      effectiveProtocol,
      requestedVerification,
      requestedVerification === 'vet_verified_physical' ? actor.user_id : null,
      requestedVerification === 'vet_verified_physical' ? nowIso : null,
      params.changeReason ?? (currentActive ? 'identifier_replacement' : 'initial_bind'),
    ]
  );

  const newIdentifierId = insertRes.lastInsertRowid;

  if (currentActive) {
    await tx.run(
      `UPDATE pet_identifiers
       SET status = 'superseded',
           superseded_by = ?,
           change_reason = COALESCE(?, change_reason)
       WHERE identifier_id = ?`,
      [newIdentifierId, params.changeReason ?? 'superseded_by_replacement', Number(currentActive.identifier_id)]
    );
  }

  await syncLegacyPetMicrochipColumnInTx(tx, params.petId);

  const insertedRow = await tx.get<Record<string, unknown>>(
    `SELECT * FROM pet_identifiers WHERE identifier_id = ?`,
    [newIdentifierId]
  );
  return mapIdentifierRowToRecord(insertedRow!);
}

export async function bindOrReplacePetIdentifier(
  params: Parameters<typeof bindOrReplacePetIdentifierInTx>[1],
  dbOverride?: DbClient
): Promise<PetIdentifierRecord> {
  const db = dbOverride ?? (await getDb());
  return db.transaction((tx) => bindOrReplacePetIdentifierInTx(tx, params));
}

/**
 * Used by legacy `/api/pets` and `/api/pets/[id]` forms so `pets.microchip_id` is NEVER written
 * independently outside `pet-identifiers.ts`.
 */
export async function syncLegacyMicrochipInputInTx(
  tx: DbExecutor,
  params: {
    petId: number;
    rawMicrochipInput: string | null | undefined;
    actor: User;
  }
): Promise<void> {
  const raw = params.rawMicrochipInput ?? '';
  const classified = classifyLegacyIdentifier(raw);

  if (!classified) {
    // Clearing input: check if pet has active non-clinic identifiers
    const activeNonClinic = await tx.all<Record<string, unknown>>(
      `SELECT * FROM pet_identifiers
       WHERE pet_id = ? AND status = 'active' AND issuer_clinic_id IS NULL`,
      [params.petId]
    );

    for (const row of activeNonClinic) {
      const rec = mapIdentifierRowToRecord(row);
      if (rec.verificationState === 'vet_verified_physical' && params.actor.role === 'owner') {
        throw new IdentifierServiceError(
          'Cannot clear a veterinarian-verified identifier from pet profile',
          403
        );
      }
      await tx.run(
        `UPDATE pet_identifiers SET status = 'revoked', change_reason = 'profile_field_cleared'
         WHERE identifier_id = ?`,
        [rec.identifierId]
      );
    }

    await syncLegacyPetMicrochipColumnInTx(tx, params.petId);
    return;
  }

  // If transitioning between iso_11784_microchip and legacy_unclassified on profile edit,
  // supersede any active row of the other unclassified/ISO type first (unless vet-verified & actor is owner).
  const otherType =
    classified.identifierType === 'iso_11784_microchip'
      ? 'legacy_unclassified'
      : 'iso_11784_microchip';
  const otherActive = await tx.all<Record<string, unknown>>(
    `SELECT * FROM pet_identifiers
     WHERE pet_id = ? AND identifier_type = ? AND issuer_clinic_id IS NULL AND status = 'active'`,
    [params.petId, otherType]
  );

  for (const row of otherActive) {
    const rec = mapIdentifierRowToRecord(row);
    if (rec.verificationState === 'vet_verified_physical' && params.actor.role === 'owner') {
      throw new IdentifierServiceError(
        'Cannot replace a veterinarian-verified identifier from pet profile',
        403
      );
    }
  }

  const created = await bindOrReplacePetIdentifierInTx(tx, {
    petId: params.petId,
    identifierType: classified.identifierType,
    rawInput: raw,
    rfidProtocol: classified.rfidProtocol,
    verificationState: 'unverified_reported',
    changeReason: 'pet_profile_sync',
    actor: params.actor,
  });

  for (const row of otherActive) {
    await tx.run(
      `UPDATE pet_identifiers
       SET status = 'superseded', superseded_by = ?, change_reason = 'superseded_by_profile_sync'
       WHERE identifier_id = ?`,
      [created.identifierId, Number(row.identifier_id)]
    );
  }

  await syncLegacyPetMicrochipColumnInTx(tx, params.petId);
}

export async function transitionPetIdentifierStatus(
  params: {
    identifierId: number;
    targetStatus: PetIdentifierStatus;
    supersededById?: number | null;
    reason: string;
    actor: User;
  },
  dbOverride?: DbClient
): Promise<PetIdentifierRecord> {
  const db = dbOverride ?? (await getDb());
  return db.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      `SELECT pi.*, p.owner_id
       FROM pet_identifiers pi
       JOIN pets p ON p.pet_id = pi.pet_id
       WHERE pi.identifier_id = ?`,
      [params.identifierId]
    );
    if (!row) {
      throw new IdentifierServiceError('Identifier record not found', 404);
    }

    const current = mapIdentifierRowToRecord(row);
    const ownerId = Number(row.owner_id);

    if (params.actor.role === 'owner' && ownerId !== params.actor.user_id) {
      throw new IdentifierServiceError('Forbidden: pet belongs to another owner', 403);
    }

    if (!isAllowedIdentifierTransition(current.status, params.targetStatus)) {
      throw new IdentifierServiceError(
        `Invalid identifier lifecycle transition: "${current.status}" -> "${params.targetStatus}" is forbidden`,
        409
      );
    }

    if (current.status === 'conflict_flagged' && params.targetStatus === 'active') {
      if (params.actor.role !== 'vet' && params.actor.role !== 'admin') {
        throw new IdentifierServiceError(
          'Only an authorized veterinarian or admin can resolve conflict_flagged -> active',
          403
        );
      }
      const activeCollision =
        current.issuerClinicId === null
          ? await tx.get<{ identifier_id: number }>(
              `SELECT identifier_id FROM pet_identifiers
               WHERE identifier_type = ? AND issuer_clinic_id IS NULL
                 AND identifier_value = ? AND status = 'active'`,
              [current.identifierType, current.identifierValue]
            )
          : await tx.get<{ identifier_id: number }>(
              `SELECT identifier_id FROM pet_identifiers
               WHERE identifier_type = ? AND issuer_clinic_id = ?
                 AND identifier_value = ? AND status = 'active'`,
              [current.identifierType, current.issuerClinicId, current.identifierValue]
            );

      if (activeCollision) {
        throw new IdentifierServiceError(
          'Another active record already holds this identifier value',
          409
        );
      }
    }

    if (
      current.verificationState === 'vet_verified_physical' &&
      params.actor.role === 'owner'
    ) {
      throw new IdentifierServiceError(
        'Pet owners cannot modify or revoke a veterinarian-verified identifier',
        403
      );
    }

    if (params.targetStatus === 'superseded' && !params.supersededById) {
      throw new IdentifierServiceError(
        'Transitioning to superseded requires supersededById',
        400
      );
    }

    await tx.run(
      `UPDATE pet_identifiers
       SET status = ?,
           superseded_by = COALESCE(?, superseded_by),
           change_reason = ?
       WHERE identifier_id = ?`,
      [
        params.targetStatus,
        params.supersededById ?? null,
        params.reason,
        current.identifierId,
      ]
    );

    await syncLegacyPetMicrochipColumnInTx(tx, current.petId);

    const updated = await tx.get<Record<string, unknown>>(
      `SELECT * FROM pet_identifiers WHERE identifier_id = ?`,
      [current.identifierId]
    );
    return mapIdentifierRowToRecord(updated!);
  });
}

/**
 * Checks whether `actor` holds a Tier 2 Active Care Relationship for `petId`:
 * - Owner of `petId` (`pets.owner_id === actor.user_id`)
 * - System `admin`
 * - Verified clinic `vet`/`staff` whose `clinic_id` has either:
 *   (a) a non-cancelled appointment for `petId` within `[-90 days, +30 days]` inclusive of `referenceNow`, OR
 *   (b) an authored `medical_records` row for `petId` at `clinic_id`.
 */
export async function hasActiveCareRelationship(
  executor: DbExecutor,
  params: {
    petId: number;
    actor: User;
    referenceNow?: Date;
  }
): Promise<boolean> {
  const { petId, actor } = params;
  const referenceNow = params.referenceNow ?? new Date();

  const pet = await executor.get<{ pet_id: number; owner_id: number }>(
    `SELECT pet_id, owner_id FROM pets WHERE pet_id = ?`,
    [petId]
  );
  if (!pet) return false;

  if (actor.role === 'admin') return true;
  if (actor.role === 'owner') {
    return Number(pet.owner_id) === actor.user_id;
  }

  if ((actor.role === 'vet' || actor.role === 'staff') && actor.clinic_id) {
    const clinic = await executor.get<{ verified: number | boolean }>(
      `SELECT verified FROM clinics WHERE clinic_id = ?`,
      [actor.clinic_id]
    );
    if (!clinic || Number(clinic.verified) !== 1) {
      return false;
    }

    const authoredRecord = await executor.get<{ record_id: number }>(
      `SELECT record_id FROM medical_records
       WHERE pet_id = ? AND clinic_id = ?
       LIMIT 1`,
      [petId, actor.clinic_id]
    );
    if (authoredRecord) {
      return true;
    }

    const minDate = addDaysFormatted(referenceNow, -CARE_WINDOW_PAST_DAYS);
    const maxDate = addDaysFormatted(referenceNow, CARE_WINDOW_FUTURE_DAYS);

    const activeAppt = await executor.get<{ appt_id: number }>(
      `SELECT appt_id FROM appointments
       WHERE pet_id = ?
         AND clinic_id = ?
         AND status != 'Cancelled'
         AND schedule_date >= ?
         AND schedule_date <= ?
       LIMIT 1`,
      [petId, actor.clinic_id, minDate, maxDate]
    );
    return Boolean(activeAppt);
  }

  return false;
}

export type IdentifierLookupResult =
  | {
      tier: 0;
      matched: false;
      formatValid: boolean;
    }
  | {
      tier: 1;
      matched: true;
      formatValid: boolean;
      species: string;
      breed: string;
      sex: string;
      rabiesComplianceStatus: 'up_to_date' | 'due_soon' | 'overdue' | 'no_record';
      managingClinicRelayAvailable: boolean;
    }
  | {
      tier: 2;
      matched: true;
      formatValid: boolean;
      identifier: PetIdentifierRecord;
      snapshot: PatientClinicalSnapshot;
    };

export async function lookupPetIdentifier(
  params: {
    identifierType: PetIdentifierType;
    identifierValue: string;
    issuerClinicId?: number | null;
    actor: User;
    referenceNow?: Date;
  },
  executorOverride?: DbExecutor
): Promise<IdentifierLookupResult> {
  if (!params.identifierType) {
    throw new IdentifierServiceError('Explicit identifierType namespace is required', 400);
  }

  const db = executorOverride ?? (await getDb());
  const actor = params.actor;
  const referenceNow = params.referenceNow ?? new Date();

  // Verify clinic actors belong to a server-verified clinic before permitting any lookup
  if (actor.role === 'vet' || actor.role === 'staff') {
    if (!actor.clinic_id) {
      throw new IdentifierServiceError('Clinic affiliation required for clinic lookup', 403);
    }
    const clinic = await db.get<{ verified: number | boolean }>(
      `SELECT verified FROM clinics WHERE clinic_id = ?`,
      [actor.clinic_id]
    );
    if (!clinic || Number(clinic.verified) !== 1) {
      throw new IdentifierServiceError(
        'Unverified clinics are not authorized to perform patient identifier lookups',
        403
      );
    }
  }

  const normalized = normalizeIdentifierValueForType(
    params.identifierType,
    params.identifierValue,
    params.issuerClinicId ?? null
  );

  // Only `status = 'active'` rows resolve (superseded, revoked, conflict_flagged never resolve!)
  const matchedRow =
    normalized.issuerClinicId === null
      ? await db.get<Record<string, unknown>>(
          `SELECT * FROM pet_identifiers
           WHERE identifier_type = ?
             AND issuer_clinic_id IS NULL
             AND identifier_value = ?
             AND status = 'active'
           LIMIT 1`,
          [params.identifierType, normalized.normalizedValue]
        )
      : await db.get<Record<string, unknown>>(
          `SELECT * FROM pet_identifiers
           WHERE identifier_type = ?
             AND issuer_clinic_id = ?
             AND identifier_value = ?
             AND status = 'active'
           LIMIT 1`,
          [params.identifierType, normalized.issuerClinicId, normalized.normalizedValue]
        );

  if (!matchedRow) {
    return {
      tier: 0,
      matched: false,
      formatValid: normalized.formatValid,
    };
  }

  const identifierRec = mapIdentifierRowToRecord(matchedRow);
  const pet = await db.get<{
    pet_id: number;
    owner_id: number;
    species: string;
    breed: string;
    sex: string;
  }>(`SELECT pet_id, owner_id, species, breed, sex FROM pets WHERE pet_id = ?`, [
    identifierRec.petId,
  ]);

  if (!pet) {
    return {
      tier: 0,
      matched: false,
      formatValid: normalized.formatValid,
    };
  }

  if (actor.role === 'owner' && Number(pet.owner_id) !== actor.user_id) {
    throw new IdentifierServiceError(
      'Pet owners are not authorized to look up identifiers belonging to other owners',
      403
    );
  }

  const isTier2 = await hasActiveCareRelationship(db, {
    petId: Number(pet.pet_id),
    actor,
    referenceNow,
  });

  const snapshot = await buildPatientClinicalSnapshot(
    Number(pet.pet_id),
    { referenceNow },
    db
  );

  if (isTier2 && snapshot) {
    return {
      tier: 2,
      matched: true,
      formatValid: normalized.formatValid,
      identifier: identifierRec,
      snapshot,
    };
  }

  // Tier 1: Verified external clinic check without active care relationship
  // Returns strictly minimal non-PII animal & rabies compliance metadata + boolean relay flag.
  const rabiesEntry = snapshot?.vaccinationStatus.find((v) =>
    /rabies|rabisin/i.test(v.value.vaccineName)
  );
  const rabiesComplianceStatus = rabiesEntry ? rabiesEntry.value.status : 'no_record';

  const anyClinicHistory = await db.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM (
       SELECT clinic_id FROM medical_records WHERE pet_id = ?
       UNION
       SELECT clinic_id FROM appointments WHERE pet_id = ? AND status != 'Cancelled'
     ) sub`,
    [pet.pet_id, pet.pet_id]
  );

  return {
    tier: 1,
    matched: true,
    formatValid: normalized.formatValid,
    species: pet.species,
    breed: pet.breed,
    sex: pet.sex,
    rabiesComplianceStatus,
    managingClinicRelayAvailable: Number(anyClinicHistory?.c ?? 0) > 0,
  };
}
