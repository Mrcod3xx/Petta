import { getDb, type DbExecutor } from '@/lib/db';
import type {
  ClinicalExtractionResult,
  GovernorDecision,
  PatientClinicalSnapshot,
} from '@/types';

export async function recordAssistantDecisionLog(
  params: {
    sessionId?: string | null;
    userId: number;
    petId: number | null;
    userPrompt: string;
    aiResponse: string;
    extraction: ClinicalExtractionResult;
    snapshot: PatientClinicalSnapshot | null;
    decision: GovernorDecision;
    llmAvailable: boolean;
    latencyMs: number;
  },
  executorOverride?: DbExecutor
): Promise<number> {
  const db = executorOverride ?? (await getDb());

  const snapshotRefs = params.snapshot
    ? {
        petId: params.snapshot.petId,
        allergyStatus: params.snapshot.allergyStatus,
        allergyRefs: params.snapshot.allergies.flatMap((a) => a.provenance),
        weightRefs: params.snapshot.weightTrajectory.provenance,
        conflictFields: params.snapshot.dataQuality.conflicts.map((c) => c.field),
      }
    : null;

  const res = await db.run(
    `INSERT INTO ai_chat_logs (
      session_id,
      user_id,
      pet_id,
      user_prompt,
      ai_response,
      redacted_at,
      extracted_json,
      snapshot_refs_json,
      triggered_rules_json,
      ruleset_version,
      clinical_urgency,
      preventive_status,
      flagged_urgent,
      llm_available,
      latency_ms
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.sessionId ?? null,
      params.userId,
      params.petId,
      params.userPrompt,
      params.aiResponse,
      JSON.stringify(params.extraction),
      JSON.stringify(snapshotRefs ?? []),
      JSON.stringify(params.decision.triggeredRules),
      params.decision.rulesetVersion,
      params.decision.clinicalUrgency,
      params.decision.preventiveStatus,
      params.decision.emergencyOverride || params.decision.clinicalUrgency === 'URGENT_SAMEDAY'
        ? 1
        : 0,
      params.llmAvailable ? 1 : 0,
      Math.max(0, Math.round(params.latencyMs)),
    ]
  );

  return res.lastInsertRowid;
}
