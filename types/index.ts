export type UserRole = 'owner' | 'vet' | 'staff' | 'admin';

export type AppointmentStatus =
  | 'Pending'
  | 'Confirmed'
  | 'Checked-In'
  | 'In-Consultation'
  | 'Completed'
  | 'Cancelled';

export type RecordType = 'vaccine' | 'deworming' | 'note';

export interface User {
  user_id: number;
  full_name: string;
  email: string;
  phone_number?: string | null;
  role: UserRole;
  clinic_id?: number | null;
  clinic_name?: string | null;
  license_number?: string | null;
  specialization?: string | null;
  created_at: string;
}

export interface Pet {
  pet_id: number;
  owner_id: number;
  owner_name?: string;
  owner_phone?: string | null;
  name: string;
  species: string;
  breed: string;
  sex: 'Male' | 'Female' | 'Unknown';
  date_of_birth: string;
  current_weight_kg?: number | null;
  allergies?: string | null;
  microchip_id?: string | null;
  status: string;
  created_at?: string;
}

export interface HealthRecord {
  record_id: number;
  appt_id?: number | null;
  pet_id: number;
  clinic_id: number;
  clinic_name?: string;
  vet_id: number;
  vet_name?: string;
  vet_license?: string | null;
  record_type: RecordType;
  date_administered: string;
  weight_kg?: number | null;
  temperature_c?: number | null;
  clinical_findings?: string | null;
  diagnosis?: string | null;
  treatment_plan?: string | null;
  notes?: string | null;
  // Joined from vaccination_ledger when vaccine/deworming
  vaccination_id?: number | null;
  vaccine_name?: string | null;
  manufacturer?: string | null;
  batch_lot_number?: string | null;
  dosage_info?: string | null;
  next_due_date?: string | null;
  // Joined from linked appointment when available
  appt_chief_complaint?: string | null;
  appt_service_type?: string | null;
  created_at?: string;
}

export interface Clinic {
  clinic_id: number;
  clinic_name: string;
  location: string;
  address_detail?: string | null;
  contact_info: string;
  services_offered: string;
  slot_duration_minutes: number;
  concurrent_vets: number;
  default_max_per_slot: number;
  verified: boolean;
  created_at?: string;
}

export interface Schedule {
  schedule_id: number;
  clinic_id: number;
  day_of_week:
    | 'Monday'
    | 'Tuesday'
    | 'Wednesday'
    | 'Thursday'
    | 'Friday'
    | 'Saturday'
    | 'Sunday';
  is_open: boolean;
  open_time: string;
  close_time: string;
  max_slots_per_hour: number;
}

export interface ClinicSlotAvailability {
  time_slot: string;
  label: string;
  period: 'morning' | 'afternoon';
  max_capacity: number;
  booked_count: number;
  remaining: number;
  available: boolean;
}

export interface Appointment {
  appt_id: number;
  pet_id: number;
  pet_name?: string;
  pet_species?: string;
  pet_breed?: string;
  owner_id: number;
  owner_name?: string;
  owner_phone?: string | null;
  clinic_id: number;
  clinic_name?: string;
  clinic_location?: string;
  attending_vet_id?: number | null;
  vet_name?: string | null;
  service_type: string;
  schedule_date: string;
  time_slot: string;
  date_time: string;
  chief_complaint?: string | null;
  status: AppointmentStatus;
  created_at?: string;
  updated_at?: string;
}

export interface ReminderNotification {
  notification_id: number;
  user_id: number;
  pet_id?: number | null;
  pet_name?: string | null;
  appt_id?: number | null;
  type: 'appointment' | 'booster' | 'deworming' | 'system';
  title: string;
  message: string;
  due_date?: string | null;
  is_read: boolean;
  created_at: string;
}

export interface AssistantBookingDraft {
  pet_id: number;
  pet_name: string;
  pet_species: string;
  pet_breed: string;
  clinic_id: number;
  clinic_name: string;
  clinic_location: string;
  service_type: string;
  schedule_date: string;
  time_slot: string;
  time_slot_label: string;
  chief_complaint: string;
  symptoms_detected: boolean;
  date_adjusted_note?: string | null;
  available_slots: ClinicSlotAvailability[];
  ranked_alternatives?: MultiClinicRankedCandidate[];
  ranking_rationale?: string;
  provenance_summary?: string | null;
  session_id?: string | null;
  state_version?: number | null;
}

// ---------------------------------------------------------------------------
// Clinical Intelligence & Extensible Patient Identifier Types (Milestone 2b)
// ---------------------------------------------------------------------------

export type FactAuthority = 'vet_verified' | 'owner_reported' | 'system_derived';

export type AllergyStatus =
  | 'vet_confirmed'
  | 'owner_reported_unverified'
  | 'no_known_allergies'
  | 'owner_reported_none'
  | 'unrecorded'
  | 'conflicting';

export type PetIdentifierType =
  | 'iso_11784_microchip'
  | 'municipal_dog_tag'
  | 'ehealth_card'
  | 'clinic_legacy_id'
  | 'legacy_unclassified';

export type PetIdentifierStatus =
  | 'active'
  | 'superseded'
  | 'revoked'
  | 'conflict_flagged';

export type PetIdentifierVerificationState =
  | 'unverified_reported'
  | 'vet_verified_physical';

export interface PetIdentifierRecord {
  identifierId: number;
  petId: number;
  identifierType: PetIdentifierType;
  issuerClinicId: number | null;
  identifierValue: string;
  rawValue: string;
  formatValid: boolean;
  rfidProtocol: 'FDX_B' | 'HDX' | 'UNKNOWN' | null;
  status: PetIdentifierStatus;
  verificationState: PetIdentifierVerificationState;
  verifiedByUserId: number | null;
  verifiedAt: string | null;
  supersededById: number | null;
  changeReason: string | null;
  recordedAt: string;
}

export interface ProvenanceRef {
  sourceTable:
    | 'pets'
    | 'pet_identifiers'
    | 'medical_records'
    | 'vaccination_ledger'
    | 'appointments';
  sourceRecordId: number;
  authority: FactAuthority;
  observedAt: string | null;
  recordedAt: string;
}

export interface ClinicalFact<T = string> {
  value: T;
  provenance: ProvenanceRef[];
  derivation?: {
    method: string;
    version: string;
  };
}

export interface DataConflict {
  field: 'weight_kg' | 'allergies' | 'pet_identifiers';
  summary: string;
  candidates: Array<{
    value: string | number;
    authority: FactAuthority;
    observedAt: string | null;
    sourceTable: ProvenanceRef['sourceTable'];
    sourceRecordId: number;
  }>;
  resolvedValue: string | number | null;
  resolutionRule: string;
}

export interface DataQualityReport {
  completenessRatio: number; // Informational field coverage only (NOT clinical confidence)
  missingCriticalFields: string[];
  staleFields: Array<{ field: string; daysOld: number; thresholdDays: number }>;
  unverifiedFactCount: number;
  conflicts: DataConflict[];
  insufficientForTriage: boolean;
  clarificationPrompts: string[];
}

export interface PatientClinicalSnapshot {
  petId: number;
  generatedAt: string;
  demographics: {
    name: string;
    species: string;
    breed: string;
    sex: string;
    dateOfBirth: string | null;
    ageMonths: number | null;
    lifeStage: 'pediatric' | 'adult' | 'senior' | 'unknown';
  };
  identifiers: ClinicalFact<PetIdentifierRecord>[];
  allergyStatus: AllergyStatus;
  allergies: ClinicalFact<string>[];
  medicalHistory: ClinicalFact<{
    recordType: string;
    diagnosis: string | null;
    findings: string | null;
    treatmentPlan: string | null;
  }>[];
  vaccinationStatus: ClinicalFact<{
    vaccineName: string;
    batchLotNumber: string;
    nextDueDate: string | null;
    daysUntilDue: number | null;
    status: 'overdue' | 'due_soon' | 'up_to_date';
  }>[];
  dewormingStatus: ClinicalFact<{
    productName: string;
    batchLotNumber: string | null;
    nextDueDate: string | null;
    daysUntilDue: number | null;
    status: 'overdue' | 'due_soon' | 'up_to_date';
  }>[];
  weightTrajectory: ClinicalFact<{
    points: Array<{
      date: string;
      weightKg: number;
      authority: FactAuthority;
      recordId: number;
    }>;
    baselineVetKg: number | null;
    previousVetKg: number | null;
    latestKg: number | null;
    absoluteChangeKg: number | null;
    percentageChange: number | null;
    trend: 'decreasing' | 'stable' | 'increasing' | 'insufficient_data';
  }>;
  dataQuality: DataQualityReport;
}

// ---------------------------------------------------------------------------
// Milestone 3: Asymmetric Extraction, Cited Rules & Stateless Safety Governor
// ---------------------------------------------------------------------------

export type ClinicalRuleReviewStatus = 'provisional_pending_vet_review' | 'vet_reviewed';

export type SubstanceExposureStatus =
  | 'confirmed_or_suspected_ingestion'
  | 'proposed_administration_only'
  | 'negated_exposure'
  | 'unknown';

export interface ExtractedSubstanceExposure {
  substanceId: string;
  substanceLabel: string;
  canonicalAllergenKey: string | null;
  isToxicHazard: boolean;
  exposureStatus: SubstanceExposureStatus;
  matchedSpan: string;
}

export type SymptomCategory =
  | 'respiratory'
  | 'gi'
  | 'derm'
  | 'msk'
  | 'otic_ocular'
  | 'neuro_tox_hemo'
  | 'uro'
  | 'general';

export interface ExtractedSymptom {
  symptomId: string;
  label: string;
  category: SymptomCategory;
  emergencyRuleId: string | null;
  polarity: 'affirmed' | 'negated' | 'uncertain';
  temporalStatus: 'current' | 'historical_or_resolved' | 'unknown';
  matchedSpan: string;
}

export interface ClinicalExtractionResult {
  symptoms: ExtractedSymptom[];
  exposures: ExtractedSubstanceExposure[];
  durationDaysEstimate: number | null;
  slmValidationStatus: 'not_used' | 'valid' | 'rejected_fallback';
}

export interface ClinicalRuleMetadata {
  ruleId: string;
  version: string;
  category: 'emergency' | 'contraindication' | 'triage' | 'preventive' | 'data_quality';
  description: string;
  sourceOrganization: string;
  sourceTitle: string;
  sourceUrl: string;
  reviewStatus: ClinicalRuleReviewStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  effectiveFrom: string;
  effectiveUntil: string | null;
  enabled: boolean;
}

export type ClinicalUrgencyLevel =
  | 'EMERGENCY_IMMEDIATE'
  | 'URGENT_SAMEDAY'
  | 'SOON_24_48H'
  | 'ROUTINE_CONSULT'
  | 'PREVENTIVE_ONLY'
  | 'INSUFFICIENT_DATA';

export type PreventiveHealthStatus = 'OVERDUE' | 'DUE_SOON' | 'UP_TO_DATE' | 'NO_RECORDS';

export interface ContraindicationAlert {
  ruleId: string;
  reviewStatus: ClinicalRuleReviewStatus;
  substance: string;
  exposureStatus: SubstanceExposureStatus;
  conflictType: 'recorded_allergy' | 'species_toxicity' | 'human_medication_danger';
  allergyStatus?: AllergyStatus;
  provenanceCitation: string;
  sourceOrganization: string;
  sourceTitle: string;
  sourceUrl: string;
  warningMessage: string; // Strictly non-prescribing
}

export interface TriggeredRuleTrace {
  ruleId: string;
  version: string;
  reviewStatus: ClinicalRuleReviewStatus;
  summary: string;
  sourceOrganization: string;
  sourceTitle: string;
  sourceUrl: string;
  contributingRecordIds: number[];
}

export interface GovernorDecision {
  // Pure stateless clinical evaluation (no conversationStage!)
  rulesetVersion: string;
  reviewStatusBanner: 'PROVISIONAL_PENDING_VET_REVIEW';
  emergencyOverride: boolean;
  requiresClarificationFirst: boolean;
  clarificationQuestions: string[];
  clinicalUrgency: ClinicalUrgencyLevel;
  provisionalRiskAssessment: {
    score: number | null;
    statusLabel: 'EXPERIMENTAL_PROVISIONAL_UNVALIDATED';
    evidenceFactors: string[];
  };
  preventiveStatus: PreventiveHealthStatus;
  contraindicationAlerts: ContraindicationAlert[];
  triggeredRules: TriggeredRuleTrace[];
}

// ---------------------------------------------------------------------------
// Milestone 4: Persistent Session FSM, Capability-Gated Actions & Multi-Clinic Ranking
// ---------------------------------------------------------------------------

export type ConversationStage =
  | 'INTAKE'
  | 'CONTEXT_VALIDATION'
  | 'NORMAL_WORKFLOW'
  | 'URGENT_ESCALATION'
  | 'OWNER_REVIEW'
  | 'TRANSACTIONAL_BOOKING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'NEEDS_HUMAN_REVIEW';

export type PettaActionType =
  | 'CREATE_BOOKING_DRAFT'
  | 'CONFIRM_BOOKING'
  | 'RESUME_SUSPENDED_DRAFT'
  | 'CANCEL_SESSION'
  | 'REDACT_SESSION'
  | 'READ_SESSION_LOGS';

export interface MultiClinicRankedCandidate {
  clinicId: number;
  clinicName: string;
  clinicLocation: string;
  serviceType: string;
  serviceMatched: boolean;
  scheduleDate: string;
  timeSlot: string;
  timeSlotLabel: string;
  daysFromRequested: number;
  remainingCapacity: number;
  rankScore: number;
  rationale: string;
  availableSlots: ClinicSlotAvailability[];
}

export interface AssistantSessionCollectedEntities {
  clinicId?: number;
  serviceType?: string;
  preferredDate?: string;
  preferredTime?: string;
  reportedSymptoms?: ExtractedSymptom[];
  candidatePetIds?: number[];
  pendingBookingMessage?: string;
  lastBookingDraft?: AssistantBookingDraft | null;
  lastConfirmedApptId?: number | null;
}

export interface AssistantSessionRecord {
  sessionId: string;
  userId: number;
  petId: number | null;
  stage: ConversationStage;
  stateVersion: number;
  collectedEntities: AssistantSessionCollectedEntities;
  suspendedDraft: AssistantBookingDraft | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AssistantSessionLogEntry {
  logId: number;
  sessionId: string | null;
  petId: number | null;
  userPrompt: string | null;
  aiResponse: string | null;
  redactedAt: string | null;
  clinicalUrgency: ClinicalUrgencyLevel;
  preventiveStatus: PreventiveHealthStatus;
  rulesetVersion: string;
  triggeredRules: TriggeredRuleTrace[];
  flaggedUrgent: boolean;
  llmAvailable: boolean;
  createdAt: string;
}

export interface DisambiguationPetOption {
  pet_id: number;
  name: string;
  species: string;
  breed: string;
}
