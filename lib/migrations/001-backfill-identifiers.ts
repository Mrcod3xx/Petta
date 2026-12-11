import { assertTestEnvironment, type SqlParam } from '@/lib/db';

export type BackfilledIdentifierType = 'iso_11784_microchip' | 'legacy_unclassified';

export interface MigrationQueryExecutor {
  get<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  run(sql: string, params?: SqlParam[]): Promise<{ changes: number }>;
  execScript(sqlScript: string): Promise<void>;
}

export interface ClassifiedLegacyIdentifier {
  identifierType: BackfilledIdentifierType;
  identifierValue: string;
  rawValue: string;
  rfidProtocol: 'UNKNOWN' | null;
}

export interface BackfillConflictGroup {
  identifierType: BackfilledIdentifierType;
  identifierValue: string;
  petIds: number[];
  rawValues: string[];
}

export interface IdentifierBackfillReport {
  scannedNonNullPets: number;
  skippedBlankCount: number;
  migratedActiveCount: number;
  conflictDistinctValueCount: number;
  conflictFlaggedRowCount: number;
  conflicts: BackfillConflictGroup[];
}

export interface BackfillFaultInjection {
  failAfterBackfillRows: number;
}

export class InjectedMigrationFaultError extends Error {
  constructor(insertedRows: number) {
    super(`Injected mid-backfill migration fault after ${insertedRows} inserted row(s)`);
    this.name = 'InjectedMigrationFaultError';
  }
}

export function classifyLegacyIdentifier(rawValue: string): ClassifiedLegacyIdentifier | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Strip ASCII whitespace and hyphens so formatted 15-digit chips like
  // '9851-4100-2934-812' or '985 141 001 234 567' normalize cleanly.
  const compact = trimmed.replace(/[\s-]+/g, '');
  if (/^\d{15}$/.test(compact)) {
    return {
      identifierType: 'iso_11784_microchip',
      identifierValue: compact,
      rawValue,
      rfidProtocol: 'UNKNOWN',
    };
  }

  return {
    identifierType: 'legacy_unclassified',
    identifierValue: trimmed,
    rawValue,
    rfidProtocol: null,
  };
}

export async function backfillLegacyPetIdentifiers(
  tx: MigrationQueryExecutor,
  options?: { faultInjection?: BackfillFaultInjection }
): Promise<IdentifierBackfillReport> {
  if (options?.faultInjection) {
    assertTestEnvironment(process.env);
  }

  const rows = await tx.all<{ pet_id: number | string; microchip_id: string }>(
    `SELECT pet_id, microchip_id
     FROM pets
     WHERE microchip_id IS NOT NULL
     ORDER BY pet_id ASC`
  );

  let skippedBlankCount = 0;
  interface CandidateEntry {
    petId: number;
    classified: ClassifiedLegacyIdentifier;
  }

  const groups = new Map<string, CandidateEntry[]>();

  for (const row of rows) {
    const classified = classifyLegacyIdentifier(String(row.microchip_id));
    if (!classified) {
      skippedBlankCount += 1;
      continue;
    }
    const key = `${classified.identifierType}::${classified.identifierValue}`;
    const list = groups.get(key) ?? [];
    list.push({
      petId: Number(row.pet_id),
      classified,
    });
    groups.set(key, list);
  }

  let migratedActiveCount = 0;
  let conflictDistinctValueCount = 0;
  let conflictFlaggedRowCount = 0;
  let insertedRows = 0;
  const conflicts: BackfillConflictGroup[] = [];

  for (const entries of groups.values()) {
    const isConflict = entries.length > 1;
    const status = isConflict ? 'conflict_flagged' : 'active';

    if (isConflict) {
      conflictDistinctValueCount += 1;
      conflictFlaggedRowCount += entries.length;
      conflicts.push({
        identifierType: entries[0].classified.identifierType,
        identifierValue: entries[0].classified.identifierValue,
        petIds: entries.map((e) => e.petId),
        rawValues: entries.map((e) => e.classified.rawValue),
      });
    } else {
      migratedActiveCount += 1;
    }

    for (const entry of entries) {
      await tx.run(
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.petId,
          entry.classified.identifierType,
          null,
          entry.classified.identifierValue,
          entry.classified.rawValue,
          entry.classified.rfidProtocol,
          status,
          'unverified_reported',
          null,
          null,
          null,
          isConflict ? 'migration_001_backfill_duplicate_conflict' : 'migration_001_backfill',
        ]
      );

      insertedRows += 1;
      if (
        options?.faultInjection &&
        insertedRows >= options.faultInjection.failAfterBackfillRows
      ) {
        throw new InjectedMigrationFaultError(insertedRows);
      }
    }
  }

  return {
    scannedNonNullPets: rows.length,
    skippedBlankCount,
    migratedActiveCount,
    conflictDistinctValueCount,
    conflictFlaggedRowCount,
    conflicts,
  };
}
