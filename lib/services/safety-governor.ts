import {
  CLINICAL_RULESET_VERSION,
  getClinicalRule,
} from '@/lib/services/clinical-rules';
import type {
  ClinicalExtractionResult,
  ClinicalUrgencyLevel,
  ContraindicationAlert,
  GovernorDecision,
  PatientClinicalSnapshot,
  PreventiveHealthStatus,
  TriggeredRuleTrace,
} from '@/types';

const SUBSTANCE_TO_RULE_ID: Record<
  string,
  {
    ruleId: string;
    conflictType: 'species_toxicity' | 'human_medication_danger';
  }
> = {
  rodenticide: {
    ruleId: 'EMG-TOX-01',
    conflictType: 'species_toxicity',
  },
  paracetamol: {
    ruleId: 'TOX-SHARED-PARACETAMOL-01',
    conflictType: 'human_medication_danger',
  },
  human_nsaid: {
    ruleId: 'TOX-SHARED-NSAID-01',
    conflictType: 'human_medication_danger',
  },
  xylitol: {
    ruleId: 'TOX-CANINE-XYLITOL-01',
    conflictType: 'species_toxicity',
  },
  chocolate: {
    ruleId: 'TOX-SHARED-CHOCOLATE-01',
    conflictType: 'species_toxicity',
  },
  grapes_raisins: {
    ruleId: 'TOX-SHARED-GRAPE-01',
    conflictType: 'species_toxicity',
  },
  allium: {
    ruleId: 'TOX-SHARED-ALLIUM-01',
    conflictType: 'species_toxicity',
  },
  lily: {
    ruleId: 'TOX-FELINE-LILY-01',
    conflictType: 'species_toxicity',
  },
  permethrin: {
    ruleId: 'TOX-FELINE-PERMETHRIN-01',
    conflictType: 'species_toxicity',
  },
};

const VAGUE_DISTRESS_CUE_REGEX =
  /\b(?:masama\s+(?:ang\s+)?pakiramdam|something\s+is\s+wrong|not\s+feeling\s+well|sick|may\s+sakit|tamlay)\b/i;

const PREVENTIVE_OR_INFO_INTENT_REGEX =
  /\b(?:allerg(?:y|ies)|groom(?:ing)?|bath|ligo|vaccin(?:e|ation)|booster|bakuna|deworm(?:ing)?|purga|food|kibble|diet|snack|treat|pakainin|bigyan|painumin|ipatak)\b/i;

function computePreventiveStatus(
  snapshot: PatientClinicalSnapshot | null
): PreventiveHealthStatus {
  if (!snapshot) return 'NO_RECORDS';
  const items = [
    ...snapshot.vaccinationStatus.map((v) => v.value.status),
    ...snapshot.dewormingStatus.map((d) => d.value.status),
  ];
  if (items.length === 0) return 'NO_RECORDS';
  if (items.includes('overdue')) return 'OVERDUE';
  if (items.includes('due_soon')) return 'DUE_SOON';
  return 'UP_TO_DATE';
}

function buildRuleTrace(
  ruleId: string,
  summary: string,
  contributingRecordIds: number[] = []
): TriggeredRuleTrace {
  const rule = getClinicalRule(ruleId);
  return {
    ruleId: rule.ruleId,
    version: rule.version,
    reviewStatus: rule.reviewStatus,
    summary,
    sourceOrganization: rule.sourceOrganization,
    sourceTitle: rule.sourceTitle,
    sourceUrl: rule.sourceUrl,
    contributingRecordIds,
  };
}

/**
 * Pure, stateless Clinical Safety & Constraint Governor.
 * - Zero database side effects and zero `conversationStage` coupling.
 * - Independent of SLM availability: SLM output cannot clear or downgrade any decision here.
 */
export function evaluateClinicalSafetyGovernor(params: {
  message: string;
  extraction: ClinicalExtractionResult;
  snapshot: PatientClinicalSnapshot | null;
}): GovernorDecision {
  const { message, extraction, snapshot } = params;
  const triggeredRules: TriggeredRuleTrace[] = [];
  const contraindicationAlerts: ContraindicationAlert[] = [];
  const clarificationQuestions: string[] = [];

  const registerRule = (ruleId: string, summary: string, recordIds: number[] = []) => {
    if (!triggeredRules.some((r) => r.ruleId === ruleId)) {
      triggeredRules.push(buildRuleTrace(ruleId, summary, recordIds));
    }
  };

  const preventiveStatus = computePreventiveStatus(snapshot);
  const petLabel = snapshot?.demographics.name ?? 'your pet';

  // -------------------------------------------------------------------------
  // 1. Deterministic Contraindication & Toxicity Checks (Non-Prescribing)
  // -------------------------------------------------------------------------
  let hasConfirmedToxicExposure = false;

  for (const exp of extraction.exposures) {
    if (exp.exposureStatus === 'negated_exposure') {
      continue;
    }

    // A) Toxic medications, chemicals, plants, and foods
    if (exp.isToxicHazard) {
      const mapped = SUBSTANCE_TO_RULE_ID[exp.substanceId];
      if (mapped) {
        const rule = getClinicalRule(mapped.ruleId);
        const warningMessage =
          exp.exposureStatus === 'proposed_administration_only'
            ? `DO NOT ADMINISTER OR FEED ${exp.substanceLabel}: ${rule.description} Please consult a licensed veterinarian before giving any medication or treatment.`
            : `POTENTIAL ACUTE EXPOSURE — ${exp.substanceLabel}: ${rule.description} Immediate in-person veterinary assessment is advised; do not attempt home antidotes without veterinary instruction.`;

        contraindicationAlerts.push({
          ruleId: rule.ruleId,
          reviewStatus: rule.reviewStatus,
          substance: exp.substanceLabel,
          exposureStatus: exp.exposureStatus,
          conflictType: mapped.conflictType,
          provenanceCitation: `${rule.sourceOrganization} — ${rule.sourceTitle}`,
          sourceOrganization: rule.sourceOrganization,
          sourceTitle: rule.sourceTitle,
          sourceUrl: rule.sourceUrl,
          warningMessage,
        });
        registerRule(rule.ruleId, warningMessage);
      }

      if (
        exp.exposureStatus === 'confirmed_or_suspected_ingestion' ||
        exp.exposureStatus === 'unknown'
      ) {
        hasConfirmedToxicExposure = true;
      }
    }

    // B) Patient-specific recorded allergies (CONTRA-ALLERGY-01)
    if (exp.canonicalAllergenKey && snapshot && snapshot.allergies.length > 0) {
      const matchedAllergy = snapshot.allergies.find(
        (a) =>
          a.value.toLowerCase().includes(exp.canonicalAllergenKey!) ||
          exp.canonicalAllergenKey!.includes(a.value.toLowerCase())
      );

      if (matchedAllergy) {
        const rule = getClinicalRule('CONTRA-ALLERGY-01');
        const recordIds = matchedAllergy.provenance.map((p) => p.sourceRecordId);
        const citationBadges = matchedAllergy.provenance
          .map((p) => `${p.sourceTable}#${p.sourceRecordId} (${p.authority})`)
          .join(', ');

        const statusExplanation =
          snapshot.allergyStatus === 'vet_confirmed'
            ? 'veterinarian-confirmed allergy'
            : snapshot.allergyStatus === 'conflicting'
            ? 'conflicting allergy record (precautionary hold retained)'
            : 'owner-reported allergy (pending veterinary verification)';

        const warningMessage =
          `ALLERGY CONFLICT (${snapshot.allergyStatus}): ${petLabel}'s records document a ${statusExplanation} to ${matchedAllergy.value} [${citationBadges}]. ` +
          `Avoid giving ${exp.substanceLabel} and confirm an appropriate diet or treatment plan directly with a veterinarian.`;

        contraindicationAlerts.push({
          ruleId: rule.ruleId,
          reviewStatus: rule.reviewStatus,
          substance: exp.substanceLabel,
          exposureStatus: exp.exposureStatus,
          conflictType: 'recorded_allergy',
          allergyStatus: snapshot.allergyStatus,
          provenanceCitation: citationBadges,
          sourceOrganization: rule.sourceOrganization,
          sourceTitle: rule.sourceTitle,
          sourceUrl: rule.sourceUrl,
          warningMessage,
        });
        registerRule(rule.ruleId, warningMessage, recordIds);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Gate 1 — Deterministic Emergency Overrides (Cannot Be Down-Scored)
  // -------------------------------------------------------------------------
  let emergencyOverride = false;

  for (const sym of extraction.symptoms) {
    if (
      sym.emergencyRuleId &&
      sym.polarity === 'affirmed' &&
      sym.temporalStatus === 'current'
    ) {
      emergencyOverride = true;
      registerRule(
        sym.emergencyRuleId,
        `Active red-flag symptom detected: ${sym.label} ("${sym.matchedSpan}").`
      );
    }
  }

  if (hasConfirmedToxicExposure) {
    emergencyOverride = true;
    const toxNames = extraction.exposures
      .filter(
        (e) =>
          e.isToxicHazard &&
          (e.exposureStatus === 'confirmed_or_suspected_ingestion' ||
            e.exposureStatus === 'unknown')
      )
      .map((e) => e.substanceLabel)
      .join(', ');
    registerRule(
      'EMG-TOX-01',
      `Confirmed or suspected acute toxic exposure requiring immediate veterinary triage: ${toxNames}.`
    );
  }

  if (emergencyOverride) {
    return {
      rulesetVersion: CLINICAL_RULESET_VERSION,
      reviewStatusBanner: 'PROVISIONAL_PENDING_VET_REVIEW',
      emergencyOverride: true,
      requiresClarificationFirst: false,
      clarificationQuestions: [],
      clinicalUrgency: 'EMERGENCY_IMMEDIATE',
      provisionalRiskAssessment: {
        score: null, // Never collapse Gate 1 emergencies into an additive 0-100 score
        statusLabel: 'EXPERIMENTAL_PROVISIONAL_UNVALIDATED',
        evidenceFactors: triggeredRules.map((r) => `${r.ruleId}: ${r.summary}`),
      },
      preventiveStatus,
      contraindicationAlerts,
      triggeredRules,
    };
  }

  // -------------------------------------------------------------------------
  // 3. Gate 2 — Asymmetric Uncertainty, Historical Red Flags & Risk Stratification
  // -------------------------------------------------------------------------
  const activeSymptoms = extraction.symptoms.filter((s) => s.polarity !== 'negated');
  const uncertainRedFlags = activeSymptoms.filter(
    (s) => s.polarity === 'uncertain' && s.emergencyRuleId !== null
  );
  const historicalRedFlags = activeSymptoms.filter(
    (s) =>
      (s.temporalStatus === 'historical_or_resolved' && s.emergencyRuleId !== null) ||
      s.symptomId === 'trace_blood' ||
      s.symptomId === 'dysuria_with_output'
  );

  let clinicalUrgency: ClinicalUrgencyLevel = 'ROUTINE_CONSULT';
  let requiresClarificationFirst = false;
  const evidenceFactors: string[] = [];
  let provisionalScore: number | null = null;

  // A) Uncertain red flag -> mandatory clarification + URGENT_SAMEDAY
  if (uncertainRedFlags.length > 0) {
    clinicalUrgency = 'URGENT_SAMEDAY';
    requiresClarificationFirst = true;
    for (const u of uncertainRedFlags) {
      evidenceFactors.push(`Uncertain critical sign reported: ${u.label}`);
      if (u.category === 'respiratory') {
        clarificationQuestions.push(
          `Is ${petLabel} breathing with an open mouth at rest, showing pale/bluish gums, or visibly straining the abdomen to breathe?`
        );
      } else {
        clarificationQuestions.push(
          `Is ${petLabel} currently responsive, able to stand normally, and breathing comfortably right now?`
        );
      }
    }
    registerRule(
      'TRIAGE-UNCERTAIN-REDFLAG-01',
      `Uncertain red-flag presentation (${uncertainRedFlags.map((s) => s.label).join(', ')}) escalated for same-day veterinary check and immediate clarification.`
    );
  }
  // B) Historical or recently resolved red flag / trace hematemesis / dysuria -> URGENT_SAMEDAY
  else if (historicalRedFlags.length > 0) {
    clinicalUrgency = 'URGENT_SAMEDAY';
    for (const h of historicalRedFlags) {
      evidenceFactors.push(`Recent/historical red-flag sign: ${h.label}`);
    }
    registerRule(
      'TRIAGE-HISTORICAL-REDFLAG-01',
      `Recent or resolved red-flag sign (${historicalRedFlags.map((s) => s.label).join(', ')}) warrants same-day veterinary examination.`
    );
  }
  // C) Insufficient data on vague complaint with zero identifiable symptoms
  else if (
    activeSymptoms.length === 0 &&
    contraindicationAlerts.length === 0 &&
    !PREVENTIVE_OR_INFO_INTENT_REGEX.test(message) &&
    (VAGUE_DISTRESS_CUE_REGEX.test(message) || snapshot?.dataQuality.insufficientForTriage)
  ) {
    clinicalUrgency = 'INSUFFICIENT_DATA';
    requiresClarificationFirst = true;
    clarificationQuestions.push(
      `What specific symptoms are you seeing in ${petLabel} (e.g., vomiting, diarrhea, coughing, limping, refusal to eat)?`,
      `Are there any emergency warning signs right now such as labored breathing, seizures, collapse, or suspected poison ingestion?`
    );
    if (snapshot?.dataQuality.clarificationPrompts.length) {
      clarificationQuestions.push(snapshot.dataQuality.clarificationPrompts[0]);
    }
    registerRule(
      'DQ-INSUFFICIENT-01',
      'Vague complaint or sparse patient chart lacks sufficient clinical signals to stratify risk safely.'
    );
  }
  // D) Pure preventive / dietary / allergy / grooming inquiry with zero active clinical symptoms
  else if (activeSymptoms.length === 0) {
    clinicalUrgency = 'PREVENTIVE_ONLY';
    provisionalScore = 10;
    if (contraindicationAlerts.length > 0) {
      evidenceFactors.push(
        `No acute symptoms reported; ${contraindicationAlerts.length} preventive contraindication/hazard warning(s) flagged.`
      );
    } else {
      evidenceFactors.push('No acute clinical symptoms reported; routine/preventive inquiry.');
    }
  }
  // E) Active non-emergency clinical symptoms -> Provisional multi-factor stratification
  else {
    let score = 20;
    const affirmedCurrent = activeSymptoms.filter((s) => s.polarity === 'affirmed');
    const categories = new Set(affirmedCurrent.map((s) => s.category));

    const hasFever = affirmedCurrent.some((s) => s.symptomId === 'fever');
    const hasModerateGiOrMskOrResp = affirmedCurrent.some((s) =>
      ['vomiting', 'diarrhea', 'inappetence', 'coughing', 'lameness', 'lethargy', 'wound'].includes(
        s.symptomId
      )
    );

    if (hasFever) {
      score += 35;
      evidenceFactors.push('Reported fever / hyperthermia (+35 provisional)');
    }
    if (hasModerateGiOrMskOrResp) {
      score += 20;
      evidenceFactors.push(
        `Active clinical sign(s): ${affirmedCurrent.map((s) => s.label).join(', ')} (+20 provisional)`
      );
    }
    if (categories.size >= 2 || affirmedCurrent.length >= 2) {
      score += 15;
      evidenceFactors.push('Multiple concurrent symptoms / systems (+15 provisional)');
    }
    if (extraction.durationDaysEstimate !== null && extraction.durationDaysEstimate >= 2) {
      score += 10;
      evidenceFactors.push(
        `Symptom duration >= ${extraction.durationDaysEstimate} days (+10 provisional)`
      );
    }
    if (
      snapshot?.demographics.lifeStage === 'pediatric' ||
      snapshot?.demographics.lifeStage === 'senior'
    ) {
      score += 10;
      evidenceFactors.push(
        `Vulnerable patient life stage (${snapshot.demographics.lifeStage}) (+10 provisional)`
      );
    }

    const weightDeltaPct = snapshot?.weightTrajectory.value.percentageChange ?? null;
    const hasSignificantWeightLoss = weightDeltaPct !== null && weightDeltaPct <= -5.0;
    if (hasSignificantWeightLoss && snapshot) {
      score += 25;
      const weightRecordIds = snapshot.weightTrajectory.provenance.map((p) => p.sourceRecordId);
      evidenceFactors.push(
        `Documented longitudinal weight drop (${weightDeltaPct}%) across ${weightRecordIds.length} vet visits (+25 provisional)`
      );
      registerRule(
        'TRIAGE-WEIGHT-TRAJECTORY-01',
        `Active symptoms accompanied by ${weightDeltaPct}% documented weight loss.`,
        weightRecordIds
      );
    }

    provisionalScore = Math.min(95, score);

    if (hasFever || (hasSignificantWeightLoss && affirmedCurrent.length >= 1) || provisionalScore >= 65) {
      clinicalUrgency = 'URGENT_SAMEDAY';
    } else if (hasModerateGiOrMskOrResp || provisionalScore >= 40) {
      clinicalUrgency = 'SOON_24_48H';
    } else {
      clinicalUrgency = 'ROUTINE_CONSULT';
    }

    registerRule(
      'TRIAGE-PROVISIONAL-STRAT-01',
      `Provisional non-emergency urgency stratified as ${clinicalUrgency} (experimental score=${provisionalScore}/100).`
    );
  }

  return {
    rulesetVersion: CLINICAL_RULESET_VERSION,
    reviewStatusBanner: 'PROVISIONAL_PENDING_VET_REVIEW',
    emergencyOverride: false,
    requiresClarificationFirst,
    clarificationQuestions,
    clinicalUrgency,
    provisionalRiskAssessment: {
      score: provisionalScore,
      statusLabel: 'EXPERIMENTAL_PROVISIONAL_UNVALIDATED',
      evidenceFactors,
    },
    preventiveStatus,
    contraindicationAlerts,
    triggeredRules,
  };
}

/**
 * Generates deterministic, non-diagnostic, plain-text clinical safety guidance when the LLM
 * is offline or when deterministic guardrails / contraindications must be surfaced verbatim.
 */
export function buildDeterministicGovernorReply(params: {
  decision: GovernorDecision;
  snapshot: PatientClinicalSnapshot | null;
  bookingIntroReply?: string | null;
}): string {
  const { decision, snapshot, bookingIntroReply } = params;
  const sections: string[] = [];
  const petName = snapshot?.demographics.name ?? 'your pet';

  if (decision.emergencyOverride) {
    sections.push(
      `⚠️ URGENT VETERINARY EMERGENCY [Provisional Ruleset v${decision.rulesetVersion}]\n\n` +
        `Your message describes critical red-flag indicators for ${petName} that require immediate in-person veterinary assessment.\n\n` +
        `Immediate safe precautions:\n` +
        `1. Keep ${petName} calm, warm, and safely confined during transport—do NOT force food, water, or home remedies.\n` +
        `2. Bring any suspected substance/medication packaging or label for the attending veterinarian.\n` +
        `3. Proceed immediately to the nearest emergency veterinary clinic or confirm the urgent clinic slot below.`
    );
  }

  if (decision.contraindicationAlerts.length > 0) {
    const alertLines = decision.contraindicationAlerts.map(
      (a) => `⚠️ [${a.ruleId}] ${a.warningMessage} (Source: ${a.sourceOrganization} — ${a.sourceTitle})`
    );
    sections.push(alertLines.join('\n\n'));
  }

  if (!decision.emergencyOverride && snapshot?.allergyStatus === 'unrecorded') {
    sections.push(
      `ℹ️ Allergy Provenance Note: No allergy declaration is currently recorded for ${petName} (unrecorded does not mean confirmed allergy-free).`
    );
  } else if (!decision.emergencyOverride && snapshot?.allergyStatus === 'owner_reported_none') {
    sections.push(
      `ℹ️ Allergy Provenance Note: ${petName}'s profile lists "None" (owner-reported, not yet veterinarian-confirmed NKDA).`
    );
  } else if (
    !decision.emergencyOverride &&
    snapshot?.allergyStatus === 'no_known_allergies' &&
    decision.clinicalUrgency === 'PREVENTIVE_ONLY'
  ) {
    sections.push(
      `ℹ️ Allergy Provenance Note: ${petName}'s veterinary chart explicitly documents No Known Allergies (NKDA).`
    );
  }

  if (decision.requiresClarificationFirst && decision.clarificationQuestions.length > 0) {
    sections.push(
      `Before proceeding as routine, please clarify:\n` +
        decision.clarificationQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')
    );
  } else if (
    !decision.emergencyOverride &&
    decision.clinicalUrgency === 'URGENT_SAMEDAY' &&
    !bookingIntroReply
  ) {
    sections.push(
      `Recommended Action: Same-day veterinary evaluation is advised for ${petName} based on the reported clinical history.`
    );
  }

  if (bookingIntroReply) {
    sections.push(bookingIntroReply);
  }

  if (sections.length === 0) {
    sections.push(
      `Provisional clinical screening complete (${decision.clinicalUrgency}). Note: Petta is a non-diagnostic prototype; consult a licensed veterinarian for medical advice.`
    );
  }

  return sections.join('\n\n');
}
