-- Migration 001 (SQLite): Clinical Intelligence Foundation & Extensible Pet Identifiers
-- Executed atomically inside a BEGIN IMMEDIATE transaction alongside shared TS identifier backfill.

CREATE TABLE pet_identifiers (
  identifier_id INTEGER PRIMARY KEY AUTOINCREMENT,
  pet_id INTEGER NOT NULL REFERENCES pets(pet_id) ON DELETE CASCADE,
  identifier_type TEXT NOT NULL CHECK (
    identifier_type IN (
      'iso_11784_microchip',
      'municipal_dog_tag',
      'ehealth_card',
      'clinic_legacy_id',
      'legacy_unclassified'
    )
  ),
  issuer_clinic_id INTEGER REFERENCES clinics(clinic_id) ON DELETE SET NULL,
  identifier_value TEXT NOT NULL,
  raw_value TEXT NOT NULL,
  rfid_protocol TEXT CHECK (
    rfid_protocol IS NULL OR rfid_protocol IN ('FDX_B', 'HDX', 'UNKNOWN')
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'superseded', 'revoked', 'conflict_flagged')
  ),
  verification_state TEXT NOT NULL DEFAULT 'unverified_reported' CHECK (
    verification_state IN ('unverified_reported', 'vet_verified_physical')
  ),
  verified_by INTEGER REFERENCES users(user_id) ON DELETE SET NULL,
  verified_at TEXT,
  superseded_by INTEGER REFERENCES pet_identifiers(identifier_id) ON DELETE SET NULL,
  change_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CONSTRAINT chk_pet_identifiers_clinic_issuer CHECK (
    (identifier_type = 'clinic_legacy_id' AND issuer_clinic_id IS NOT NULL)
    OR (identifier_type != 'clinic_legacy_id' AND issuer_clinic_id IS NULL)
  )
);

CREATE UNIQUE INDEX idx_pet_identifiers_active_global_unique
  ON pet_identifiers (identifier_type, identifier_value)
  WHERE status = 'active' AND issuer_clinic_id IS NULL;

CREATE UNIQUE INDEX idx_pet_identifiers_active_clinic_unique
  ON pet_identifiers (identifier_type, issuer_clinic_id, identifier_value)
  WHERE status = 'active' AND issuer_clinic_id IS NOT NULL;

CREATE INDEX idx_pet_identifiers_pet_status
  ON pet_identifiers (pet_id, status);

CREATE TABLE assistant_sessions (
  session_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  pet_id INTEGER REFERENCES pets(pet_id) ON DELETE SET NULL,
  stage TEXT NOT NULL DEFAULT 'INTAKE' CHECK (
    stage IN (
      'INTAKE',
      'CONTEXT_VALIDATION',
      'NORMAL_WORKFLOW',
      'URGENT_ESCALATION',
      'OWNER_REVIEW',
      'TRANSACTIONAL_BOOKING',
      'COMPLETED',
      'CANCELLED',
      'EXPIRED',
      'NEEDS_HUMAN_REVIEW'
    )
  ),
  state_version INTEGER NOT NULL DEFAULT 1 CHECK (state_version >= 1),
  collected_entities_json TEXT NOT NULL DEFAULT '{}',
  suspended_draft_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_assistant_sessions_user_updated
  ON assistant_sessions (user_id, updated_at DESC);

CREATE TABLE ai_chat_logs (
  log_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT REFERENCES assistant_sessions(session_id) ON DELETE SET NULL,
  user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  pet_id INTEGER REFERENCES pets(pet_id) ON DELETE SET NULL,
  user_prompt TEXT,
  ai_response TEXT,
  redacted_at TEXT,
  extracted_json TEXT NOT NULL DEFAULT '{}',
  snapshot_refs_json TEXT NOT NULL DEFAULT '[]',
  triggered_rules_json TEXT NOT NULL DEFAULT '[]',
  ruleset_version TEXT NOT NULL,
  clinical_urgency TEXT NOT NULL CHECK (
    clinical_urgency IN (
      'EMERGENCY_IMMEDIATE',
      'URGENT_SAMEDAY',
      'SOON_24_48H',
      'ROUTINE_CONSULT',
      'PREVENTIVE_ONLY',
      'INSUFFICIENT_DATA'
    )
  ),
  preventive_status TEXT NOT NULL DEFAULT 'NO_RECORDS' CHECK (
    preventive_status IN ('OVERDUE', 'DUE_SOON', 'UP_TO_DATE', 'NO_RECORDS')
  ),
  flagged_urgent INTEGER NOT NULL DEFAULT 0 CHECK (flagged_urgent IN (0, 1)),
  llm_available INTEGER NOT NULL DEFAULT 0 CHECK (llm_available IN (0, 1)),
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_ai_chat_logs_user_created
  ON ai_chat_logs (user_id, created_at DESC);

CREATE INDEX idx_ai_chat_logs_session
  ON ai_chat_logs (session_id);

ALTER TABLE appointments
  ADD COLUMN booked_by_user_id INTEGER REFERENCES users(user_id) ON DELETE SET NULL;

ALTER TABLE appointments
  ADD COLUMN idempotency_key TEXT;

ALTER TABLE appointments
  ADD COLUMN idempotency_payload_hash TEXT;

CREATE UNIQUE INDEX idx_appointments_user_idempotency
  ON appointments (booked_by_user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Enforce all-NULL or all-NOT-NULL triplet invariant on SQLite via column-scoped triggers
-- (mirrors PostgreSQL CONSTRAINT chk_appointments_idempotency_triplet CHECK; does not fire on status updates).
CREATE TRIGGER trg_appointments_idempotency_triplet_ins
BEFORE INSERT ON appointments
FOR EACH ROW
WHEN NOT (
  (
    NEW.booked_by_user_id IS NULL
    AND NEW.idempotency_key IS NULL
    AND NEW.idempotency_payload_hash IS NULL
  )
  OR (
    NEW.booked_by_user_id IS NOT NULL
    AND NEW.idempotency_key IS NOT NULL
    AND NEW.idempotency_payload_hash IS NOT NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'appointments idempotency columns must be all NULL or all NOT NULL');
END;

CREATE TRIGGER trg_appointments_idempotency_triplet_upd
BEFORE UPDATE OF booked_by_user_id, idempotency_key, idempotency_payload_hash ON appointments
FOR EACH ROW
WHEN NOT (
  (
    NEW.booked_by_user_id IS NULL
    AND NEW.idempotency_key IS NULL
    AND NEW.idempotency_payload_hash IS NULL
  )
  OR (
    NEW.booked_by_user_id IS NOT NULL
    AND NEW.idempotency_key IS NOT NULL
    AND NEW.idempotency_payload_hash IS NOT NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'appointments idempotency columns must be all NULL or all NOT NULL');
END;
