import type { ClinicalRuleMetadata } from '@/types';

export const CLINICAL_RULESET_VERSION = '1.0.0';
const EFFECTIVE_FROM_V1 = '2026-12-11T00:00:00Z';

/**
 * Versioned Clinical Rule Registry (v1.0.0).
 * Every rule carries an HTTP-200-verified authoritative veterinary reference URL and is explicitly
 * marked `provisional_pending_vet_review` (`reviewedBy: null`) until formal veterinarian sign-off.
 */
export const CLINICAL_RULES_V1: Record<string, ClinicalRuleMetadata> = {
  // ---------------- Gate 1: Deterministic Emergency Override Rules ----------------
  'EMG-RESP-01': {
    ruleId: 'EMG-RESP-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Acute respiratory distress / dyspnea (open-mouth breathing in cats, gasping, cyanotic/pale gums, or marked labored breathing).',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Control of Respiratory Disease in Animals & Emergency Medicine in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/respiratory-system/respiratory-system-introduction/control-of-respiratory-disease-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'EMG-NEURO-01': {
    ruleId: 'EMG-NEURO-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Active seizure activity, status epilepticus, acute collapse, or unresponsiveness.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Epilepsy in Small Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/nervous-system/epilepsy-in-small-animals/epilepsy-in-small-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'EMG-HEMO-01': {
    ruleId: 'EMG-HEMO-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Severe active uncontrolled hemorrhage, major bleeding trauma, or frank hematemesis.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Emergency Medicine in Animals (Circulation & Hemorrhage Control)',
    sourceUrl:
      'https://www.merckvetmanual.com/emergency-medicine-and-critical-care/emergency-medicine-introduction/emergency-medicine-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'EMG-URO-01': {
    ruleId: 'EMG-URO-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Suspected urinary obstruction / anuria (repeated unproductive straining with little or no urine output).',
    sourceOrganization: 'MSD / Merck Veterinary Manual',
    sourceTitle: 'Urethral Obstruction in Small Animals',
    sourceUrl:
      'https://www.msdvetmanual.com/urinary-system/urolithiasis-in-small-animals/urethral-obstruction-in-small-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'EMG-GI-01': {
    ruleId: 'EMG-GI-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Suspected gastric dilatation-volvulus (GDV): nonproductive retching paired with acute abdominal distension/hardness.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Gastric Dilation and Volvulus in Small Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/digestive-system/surgical-problems-of-the-gastrointestinal-tract-in-small-animals/gastric-dilation-and-volvulus-in-small-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'EMG-TOX-01': {
    ruleId: 'EMG-TOX-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'emergency',
    description:
      'Confirmed or suspected acute ingestion/exposure to a high-risk veterinary toxin or human analgesic.',
    sourceOrganization: 'ASPCA Animal Poison Control Center & Merck Veterinary Manual',
    sourceTitle: 'Overview of Rodenticide Poisoning in Animals & ASPCA Poison Control',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/rodenticide-poisoning/overview-of-rodenticide-poisoning-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },

  // ---------------- Deterministic Contraindication & Household Hazard Rules ----------------
  'CONTRA-ALLERGY-01': {
    ruleId: 'CONTRA-ALLERGY-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Proposed or ingested food/medication conflicts with a patient-specific recorded allergy (vet_confirmed, owner_reported_unverified, or conflicting). Never prescribes substitute diets.',
    sourceOrganization: 'WSAVA',
    sourceTitle: 'WSAVA Global Nutrition Guidelines',
    sourceUrl: 'https://wsava.org/global-guidelines/global-nutrition-guidelines/',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-SHARED-PARACETAMOL-01': {
    ruleId: 'TOX-SHARED-PARACETAMOL-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Paracetamol / acetaminophen (e.g., Biogesic, Tempra) poses severe methemoglobinemia and hepatotoxicity risk in cats and dogs.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Toxicoses From Human Analgesics in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/toxicoses-from-human-analgesics/toxicoses-from-human-analgesics-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-SHARED-NSAID-01': {
    ruleId: 'TOX-SHARED-NSAID-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Human NSAIDs (ibuprofen, naproxen, mefenamic acid) cause severe gastrointestinal ulceration and acute kidney injury in companion animals.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Toxicoses From Human Analgesics in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/toxicoses-from-human-analgesics/toxicoses-from-human-analgesics-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-CANINE-XYLITOL-01': {
    ruleId: 'TOX-CANINE-XYLITOL-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Xylitol triggers rapid insulin-mediated hypoglycemia and acute hepatic necrosis in dogs.',
    sourceOrganization: 'ASPCA Animal Poison Control Center',
    sourceTitle: 'People Foods to Avoid Feeding Your Pets',
    sourceUrl:
      'https://www.aspca.org/pet-care/aspca-poison-control/people-foods-avoid-feeding-your-pets',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-SHARED-CHOCOLATE-01': {
    ruleId: 'TOX-SHARED-CHOCOLATE-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Chocolate / cocoa / tablea methylxanthines (theobromine, caffeine) cause cardiotoxicity and CNS excitation; never estimate safe doses when weight/type/amount are uncertain.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Chocolate Toxicosis in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/food-hazards/chocolate-toxicosis-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-SHARED-GRAPE-01': {
    ruleId: 'TOX-SHARED-GRAPE-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Grapes, raisins, and sultanas (ubas / pasas) carry idiosyncratic acute kidney injury risk in dogs.',
    sourceOrganization: 'MSD / Merck Veterinary Manual',
    sourceTitle: 'Grape, Raisin, and Tamarind (Vitis spp, Tamarindus spp) Toxicosis in Dogs',
    sourceUrl:
      'https://www.msdvetmanual.com/toxicology/food-hazards/grape-raisin-and-tamarind-vitis-spp-tamarindus-spp-toxicosis-in-dogs',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-SHARED-ALLIUM-01': {
    ruleId: 'TOX-SHARED-ALLIUM-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Allium spp. (onions, garlic, leeks, chives / sibuyas, bawang) cause oxidative Heinz-body hemolytic anemia in cats and dogs.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Garlic and Onion (Allium spp) Toxicosis in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/food-hazards/garlic-and-onion-allium-spp-toxicosis-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-FELINE-LILY-01': {
    ruleId: 'TOX-FELINE-LILY-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'True lilies and daylilies (Lilium / Hemerocallis — leaves, petals, pollen, vase water) cause acute fatal nephrotoxicity in cats.',
    sourceOrganization: 'ASPCA Animal Poison Control Center',
    sourceTitle: 'Toxic and Non-toxic Plants: Lily',
    sourceUrl:
      'https://www.aspca.org/pet-care/aspca-poison-control/toxic-and-non-toxic-plants/lily',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TOX-FELINE-PERMETHRIN-01': {
    ruleId: 'TOX-FELINE-PERMETHRIN-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'contraindication',
    description:
      'Canine-formulated permethrin / pyrethroid spot-on products cause severe neurotoxicity, tremors, and seizures when applied to cats.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Plant-Derived Insecticide Toxicosis in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/toxicology/insecticide-and-acaricide-organic-toxicity/plant-derived-insecticide-toxicosis-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },

  // ---------------- Gate 2: Asymmetric Triage & Data-Quality Rules ----------------
  'TRIAGE-UNCERTAIN-REDFLAG-01': {
    ruleId: 'TRIAGE-UNCERTAIN-REDFLAG-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'triage',
    description:
      'Asymmetric safety escalation: uncertain red-flag symptom triggers mandatory clarification and urgent same-day veterinary assessment rather than silent dismissal.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Emergency Medicine in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/emergency-medicine-and-critical-care/emergency-medicine-introduction/emergency-medicine-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TRIAGE-HISTORICAL-REDFLAG-01': {
    ruleId: 'TRIAGE-HISTORICAL-REDFLAG-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'triage',
    description:
      'Recent historical or resolved red-flag event (e.g., same-day transient seizure or prior-night trace hematemesis) escalates to urgent same-day evaluation.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Epilepsy in Small Animals & Emergency Medicine in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/nervous-system/epilepsy-in-small-animals/epilepsy-in-small-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TRIAGE-WEIGHT-TRAJECTORY-01': {
    ruleId: 'TRIAGE-WEIGHT-TRAJECTORY-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'triage',
    description:
      'Documented longitudinal weight loss (<= -5.0%) paired with active systemic or GI symptoms elevates urgency to same-day evaluation.',
    sourceOrganization: 'WSAVA',
    sourceTitle: 'WSAVA Global Nutrition Guidelines (5th Vital Assessment)',
    sourceUrl: 'https://wsava.org/global-guidelines/global-nutrition-guidelines/',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'TRIAGE-PROVISIONAL-STRAT-01': {
    ruleId: 'TRIAGE-PROVISIONAL-STRAT-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'triage',
    description:
      'Provisional non-emergency symptom stratification across organ systems, duration, and patient life stage.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Emergency Medicine in Animals',
    sourceUrl:
      'https://www.merckvetmanual.com/emergency-medicine-and-critical-care/emergency-medicine-introduction/emergency-medicine-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
  'DQ-INSUFFICIENT-01': {
    ruleId: 'DQ-INSUFFICIENT-01',
    version: CLINICAL_RULESET_VERSION,
    category: 'data_quality',
    description:
      'Insufficient clinical context or unspecified complaint prevents risk scoring and requires targeted symptom/red-flag clarification first.',
    sourceOrganization: 'Merck Veterinary Manual',
    sourceTitle: 'Emergency Medicine in Animals (Initial Triage Survey)',
    sourceUrl:
      'https://www.merckvetmanual.com/emergency-medicine-and-critical-care/emergency-medicine-introduction/emergency-medicine-in-animals',
    reviewStatus: 'provisional_pending_vet_review',
    reviewedBy: null,
    reviewedAt: null,
    effectiveFrom: EFFECTIVE_FROM_V1,
    effectiveUntil: null,
    enabled: true,
  },
};

export function getClinicalRule(ruleId: string): ClinicalRuleMetadata {
  const rule = CLINICAL_RULES_V1[ruleId];
  if (!rule) {
    throw new Error(`Unknown clinical rule ID: ${ruleId}`);
  }
  return rule;
}
