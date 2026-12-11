import { z } from 'zod';
import type {
  ClinicalExtractionResult,
  ExtractedSubstanceExposure,
  ExtractedSymptom,
  SubstanceExposureStatus,
  SymptomCategory,
} from '@/types';

// ---------------------------------------------------------------------------
// Strict Zod Schema Boundary for Optional Untrusted 3B SLM Extractions
// ---------------------------------------------------------------------------

export const SlmExtractionPayloadSchema = z
  .object({
    symptoms: z
      .array(
        z.object({
          symptomId: z.string().min(1).max(64),
          label: z.string().min(1).max(120),
          category: z.enum([
            'respiratory',
            'gi',
            'derm',
            'msk',
            'otic_ocular',
            'neuro_tox_hemo',
            'uro',
            'general',
          ]),
          polarity: z.enum(['affirmed', 'negated', 'uncertain']),
          temporalStatus: z.enum(['current', 'historical_or_resolved', 'unknown']),
          matchedSpan: z.string().max(160).default('slm'),
        })
      )
      .default([]),
    durationDaysEstimate: z.number().min(0).max(3650).nullable().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Deterministic Clause-Level EN / Tagalog / Taglish / SMS Extractor
// (Bikol/Cebuano negation grammar is explicitly out of scope / Future Work)
// ---------------------------------------------------------------------------

interface SymptomPatternDef {
  symptomId: string;
  label: string;
  category: SymptomCategory;
  emergencyRuleId: string | null;
  patterns: RegExp[];
}

const SYMPTOM_DEFS: SymptomPatternDef[] = [
  // --- Gate 1 Critical Emergency Red-Flag Candidates ---
  {
    symptomId: 'dyspnea',
    label: 'acute respiratory distress / labored breathing',
    category: 'respiratory',
    emergencyRuleId: 'EMG-RESP-01',
    patterns: [
      /\b(?:difficulty\s+breathing|hard\s+time\s+breathing|labored\s+breathing|gasping(?:\s+for\s+air)?|open[- ]mouth\s+breathing)\b/i,
      /\b(?:hirap|nahihirapan|nahirapan)\s+(?:siya\s+|sya\s+|syang\s+|siyang\s+|ba\s+)?huminga\b/i,
      /\bnakabuka\s+(?:ang\s+|yung\s+)?bibig(?:\s+[^.!?,]{0,25})?\s*(?:habang\s+humihinga|pag\s+humihinga|ngaun|ngayon)?\b/i,
      /\bhinahabol\s+(?:niya\s+|nya\s+|ang\s+)?hininga\b/i,
    ],
  },
  {
    symptomId: 'seizure_collapse',
    label: 'seizure activity or acute collapse',
    category: 'neuro_tox_hemo',
    emergencyRuleId: 'EMG-NEURO-01',
    patterns: [
      /\b(?:seizure(?:s)?|convulsion(?:s)?|nangingisay|nangisay|kombulsyon)\b/i,
      /\b(?:bumubula\s+(?:ang\s+)?bibig|bula\s+bibig)\b/i,
      /\b(?:walang\s+malay|unconscious|unresponsive|collapse(?:d)?|biglang\s+bumagsak|bumagsak)\b/i,
    ],
  },
  {
    symptomId: 'trace_blood',
    label: 'trace or streaked blood observation',
    category: 'neuro_tox_hemo',
    emergencyRuleId: null, // Escalates to URGENT_SAMEDAY rather than immediate shock override
    patterns: [
      /\b(?:konting|kaunting|bahid\s+ng|konting\s+bahid\s+ng|trace|streak(?:s|ed)?(?:\s+of)?|spot(?:s)?\s+of)\s+(?:bahid\s+ng\s+)?(?:dugo|blood)\b/i,
    ],
  },
  {
    symptomId: 'severe_bleeding',
    label: 'active hemorrhage or hematemesis',
    category: 'neuro_tox_hemo',
    emergencyRuleId: 'EMG-HEMO-01',
    patterns: [
      /\b(?:bleeding(?:\s+non-?stop)?|dumudugo|tuloy-?tuloy\s+(?:ang\s+)?dugo|maraming\s+dugo|suka\s+ng\s+dugo|vomiting\s+blood|coughing\s+blood|\bdugo\b|\bblood\b)\b/i,
    ],
  },
  {
    symptomId: 'anuria_obstruction',
    label: 'unproductive urinary straining / suspected anuria',
    category: 'uro',
    emergencyRuleId: 'EMG-URO-01',
    patterns: [
      /\b(?:wala(?:ng)?|wla(?:ng)?)\s+(?:talagang\s+|namang\s+)?lumalabas\s+na\s+ihi\b/i,
      /\b(?:hindi|hndi|di|d|can'?t|cannot|unable\s+to)\s+(?:maka-?ihi|makaihi)\b/i,
      /\b(?:straining|trying)\s+to\s+(?:pee|urinate)[^.!?]{0,45}\b(?:nothing|no\s+urine|zero)\b/i,
    ],
  },
  {
    symptomId: 'dysuria_with_output',
    label: 'painful urination with urine output',
    category: 'uro',
    emergencyRuleId: null,
    patterns: [/\b(?:masakit\s+umihi|painful\s+urination|dysuria)\b/i],
  },

  // --- Non-Emergency Clinical Symptoms ---
  {
    symptomId: 'vomiting',
    label: 'vomiting',
    category: 'gi',
    emergencyRuleId: null,
    patterns: [
      /\b(?:vomit(?:ing|ed|s)?|throwing\s+up|nagsusuka|nagsuka|sumusuka|susuka|\bsuka\b)\b/i,
    ],
  },
  {
    symptomId: 'diarrhea',
    label: 'diarrhea / loose stool',
    category: 'gi',
    emergencyRuleId: null,
    patterns: [
      /\b(?:diarrh(?:ea|oea)|loose\s+stool(?:s)?|watery\s+stool(?:s)?|nagtatae|nagtae|pagtatae|malambot\s+(?:ang\s+|yung\s+)?(?:pupu|dumi|tae))\b/i,
    ],
  },
  {
    symptomId: 'inappetence',
    label: 'decreased appetite / inappetence',
    category: 'gi',
    emergencyRuleId: null,
    patterns: [
      /\b(?:not\s+eating|won'?t\s+eat|loss\s+of\s+appetite|no\s+appetite|decreased\s+appetite|humina\s+kumain|ayaw\s+kumain|walang\s+gana(?:\s+kumain)?|hindi\s+kumakain)\b/i,
    ],
  },
  {
    symptomId: 'picky_appetite',
    label: 'selective / picky food preference',
    category: 'gi',
    emergencyRuleId: null,
    patterns: [/\b(?:maarte(?:\s+lang|\s+lng)?(?:\s+talaga|\s+tlga)?\s+sa\s+(?:bagong\s+)?(?:pagkain|cat\s+food|dog\s+food|food)|picky\s+eater)\b/i],
  },
  {
    symptomId: 'coughing',
    label: 'coughing',
    category: 'respiratory',
    emergencyRuleId: null,
    patterns: [/\b(?:cough(?:ing|s|ed)?|umuubo|inuubo|umiubo|umubo|\bubo\b|hacking)\b/i],
  },
  {
    symptomId: 'sneezing_nasal',
    label: 'sneezing / nasal discharge',
    category: 'respiratory',
    emergencyRuleId: null,
    patterns: [/\b(?:sneez(?:ing|es|ed)?|bahing|runny\s+nose|nasal\s+discharge|sipon)\b/i],
  },
  {
    symptomId: 'fever',
    label: 'suspected fever / hyperthermia',
    category: 'general',
    emergencyRuleId: null,
    patterns: [/\b(?:fever(?:ish)?|nilalagnat|may\s+lagnat|\blagnat\b|mainit\s+(?:ang\s+|yung\s+)?katawan)\b/i],
  },
  {
    symptomId: 'lethargy',
    label: 'lethargy / generalized weakness',
    category: 'general',
    emergencyRuleId: null,
    patterns: [
      /\b(?:letharg(?:ic|y)|matamlay|nanghihina|mahina|sluggish|low\s+energy|walang\s+sigla)\b/i,
    ],
  },
  {
    symptomId: 'lameness',
    label: 'limping / lameness',
    category: 'msk',
    emergencyRuleId: null,
    patterns: [
      /\b(?:limp(?:ing|s)?|pipelay[- ]?pilay|pipilay[- ]?pilay|\bpilay\b|ika-?ika|sore\s+paw)\b/i,
    ],
  },
  {
    symptomId: 'ear_irritation',
    label: 'otic irritation / ear scratching',
    category: 'otic_ocular',
    emergencyRuleId: null,
    patterns: [
      /\b(?:itchy\s+ears?|ear\s+(?:scratching|infection|discharge|odor)|shaking\s+(?:his|her|their)\s+head|kamot\s+ng\s+tenga)\b/i,
      /\b(?:makati|nangangati)\s+(?:lang\s+|lng\s+)?(?:talaga\s+|tlga\s+)?(?:ang\s+|yung\s+)?tenga\b/i,
    ],
  },
  {
    symptomId: 'pruritus_ectoparasites',
    label: 'pruritus / skin irritation or fleas',
    category: 'derm',
    emergencyRuleId: null,
    patterns: [
      /\b(?:itch(?:y|ing)|scratch(?:ing|es)|nangangati|makati|rash(?:es)?|hot\s*spot|pulgas|fleas?|garapata|ticks?)\b/i,
    ],
  },
  {
    symptomId: 'wound',
    label: 'superficial wound / swelling',
    category: 'msk',
    emergencyRuleId: null,
    patterns: [/\b(?:wound|sugat|bite\s+mark|swelling|namamaga)\b/i],
  },
];

interface SubstancePatternDef {
  substanceId: string;
  substanceLabel: string;
  canonicalAllergenKey: string | null;
  isToxicHazard: boolean;
  felineSpecificOnly?: boolean;
  canineSpecificOnly?: boolean;
  patterns: RegExp[];
}

const SUBSTANCE_DEFS: SubstancePatternDef[] = [
  // --- Toxic Hazards ---
  {
    substanceId: 'rodenticide',
    substanceLabel: 'Rodenticide / Poison (lason sa daga)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:rat\s+poison|rodenticide|lason(?:\s+sa\s+daga)?|antifreeze|ethylene\s+glycol|poison|toxin)\b/i],
  },
  {
    substanceId: 'paracetamol',
    substanceLabel: 'Paracetamol / Acetaminophen (Biogesic / Tempra)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:paracetamol|acetaminophen|biogesic|tempra|tylenol)\b/i],
  },
  {
    substanceId: 'human_nsaid',
    substanceLabel: 'Human NSAID (Ibuprofen / Naproxen / Mefenamic Acid)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:ibuprofen|advil|motrin|alaxan|naproxen|flanax|aleve|mefenamic|ponstan)\b/i],
  },
  {
    substanceId: 'xylitol',
    substanceLabel: 'Xylitol',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    canineSpecificOnly: true,
    patterns: [/\b(?:xylitol|sugar[- ]free\s+gum)\b/i],
  },
  {
    substanceId: 'chocolate',
    substanceLabel: 'Chocolate / Cocoa / Tablea',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:dark\s+chocolate|baking\s+chocolate|chocolate|cocoa|tablea|tsokolate)\b/i],
  },
  {
    substanceId: 'grapes_raisins',
    substanceLabel: 'Grapes / Raisins (ubas / pasas)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:grapes?|raisins?|sultanas?|ubas|pasas)\b/i],
  },
  {
    substanceId: 'allium',
    substanceLabel: 'Allium spp. (Onion / Garlic / Sibuyas / Bawang)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    patterns: [/\b(?:onions?|garlic|leeks?|chives?|sibuyas|bawang)\b/i],
  },
  {
    substanceId: 'lily',
    substanceLabel: 'Lily (Lilium / Hemerocallis)',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    felineSpecificOnly: true,
    patterns: [/\b(?:daylil(?:y|ies)|easter\s+lil(?:y|ies)|tiger\s+lil(?:y|ies)|lil(?:y|ies))\b/i],
  },
  {
    substanceId: 'permethrin',
    substanceLabel: 'Canine Permethrin / Pyrethroid Spot-On',
    canonicalAllergenKey: null,
    isToxicHazard: true,
    felineSpecificOnly: true,
    patterns: [
      /\b(?:permethrin|pyrethroid)\b/i,
      /\b(?:anti-?tick|spot[- ]on|flea\s+drops?)[^.!?]{0,35}\b(?:ng\s+aso|for\s+dogs?|dog'?s)\b/i,
    ],
  },

  // --- Common Dietary & Drug Allergens (Matched against PatientClinicalSnapshot.allergies) ---
  {
    substanceId: 'allergen_chicken',
    substanceLabel: 'Chicken',
    canonicalAllergenKey: 'chicken',
    isToxicHazard: false,
    patterns: [/\b(?:chicken|manok)\b/i],
  },
  {
    substanceId: 'allergen_beef',
    substanceLabel: 'Beef',
    canonicalAllergenKey: 'beef',
    isToxicHazard: false,
    patterns: [/\b(?:beef|baka)\b/i],
  },
  {
    substanceId: 'allergen_fish',
    substanceLabel: 'Fish / Tuna / Salmon',
    canonicalAllergenKey: 'fish',
    isToxicHazard: false,
    patterns: [/\b(?:fish|tuna|salmon|isda)\b/i],
  },
  {
    substanceId: 'allergen_dairy',
    substanceLabel: 'Dairy / Milk',
    canonicalAllergenKey: 'dairy',
    isToxicHazard: false,
    patterns: [/\b(?:dairy|milk|cheese|gatas)\b/i],
  },
  {
    substanceId: 'allergen_egg',
    substanceLabel: 'Egg',
    canonicalAllergenKey: 'egg',
    isToxicHazard: false,
    patterns: [/\b(?:eggs?|itlog)\b/i],
  },
  {
    substanceId: 'allergen_pork',
    substanceLabel: 'Pork',
    canonicalAllergenKey: 'pork',
    isToxicHazard: false,
    patterns: [/\b(?:pork|baboy)\b/i],
  },
  {
    substanceId: 'allergen_lamb',
    substanceLabel: 'Lamb',
    canonicalAllergenKey: 'lamb',
    isToxicHazard: false,
    patterns: [/\blamb\b/i],
  },
  {
    substanceId: 'allergen_sulfonamide',
    substanceLabel: 'Sulfonamide antibiotics',
    canonicalAllergenKey: 'sulfonamide antibiotics',
    isToxicHazard: false,
    patterns: [/\b(?:sulfa|sulfonamides?)\b/i],
  },
  {
    substanceId: 'allergen_penicillin',
    substanceLabel: 'Penicillin / Amoxicillin',
    canonicalAllergenKey: 'penicillin / amoxicillin',
    isToxicHazard: false,
    patterns: [/\b(?:penicillin|amoxicillin)\b/i],
  },
];

const NEGATOR_TOKEN_REGEX =
  /\b(?:hindi|hndi|di|d|wala|walang|wla|wlang|no|not|never|without|zero|none)\b/gi;

// Words allowed inside local negation scope between a negator and the negated symptom/substance
const NEGATION_BRIDGE_TOKENS = new Set([
  'na',
  'pa',
  'po',
  'ba',
  'naman',
  'nman',
  'nmn',
  'namang',
  'din',
  'rin',
  'ding',
  'ring',
  'talaga',
  'tlga',
  'talagang',
  'pang',
  'siya',
  'sya',
  'siyang',
  'syang',
  'niya',
  'nya',
  'ako',
  'ko',
  'si',
  'c',
  'ang',
  'yung',
  'ung',
  'ng',
  'sa',
  'active',
  'any',
  'other',
  'more',
  'longer',
  'sign',
  'signs',
  'of',
  'nakain',
  'kumain',
  'kinain',
  'nakakain',
  'nainom',
  'uminom',
  'is',
  'are',
  'was',
  'were',
  'has',
  'have',
  'had',
  'does',
  'do',
  'did',
]);

const DISJUNCTION_CONNECTORS = new Set(['o', 'or', 'nor']);

const GLOBAL_META_UNCERTAINTY_REGEX =
  /\b(?:hindi\s+(?:pa\s+)?(?:ako\s+)?(?:masyadong\s+|mashadong\s+|gaanong\s+)?(?:sigurado|sure)|di\s+(?:ko\s+|ako\s+)?(?:pa\s+)?(?:mashado(?:ng)?\s+|masyado(?:ng)?\s+|gaanong\s+)?(?:sure|sigurado)|not\s+(?:really\s+|quite\s+|totally\s+)?sure|unsure\s+(?:if|whether))\b/i;

const LOCAL_UNCERTAINTY_REGEX =
  /\b(?:not\s+sure\s+if|unsure\s+if|uncertain\s+if|hindi\s+(?:ako\s+)?sigurado\s+kung|di\s+(?:ako\s+|ko\s+)?sure\s+kung)\b/i;

const ACTIVE_NOW_TEMPORAL_REGEX =
  /\b(?:ngayon|ngaun|right\s+now|currently|tuloy-?tuloy|non-?stop|ngaun\s+lng|ngayon\s+lang)\b/i;

const HISTORICAL_RESOLVED_TEMPORAL_REGEX =
  /\b(?:kaninang\s+umaga|kahapon|kagabi|earlier\s+today|this\s+morning|yesterday|last\s+night|bago\s+tumigil|tumigil\s+na|ok\s+na(?:\s+raw|\s+daw|\s+ngayon|\s+ngaun)?|okay\s+na|saglit\s+lang)\b/i;

const PROPOSED_ADMINISTRATION_REGEX =
  /\b(?:pwede|puwede|pwde|okay\s+lang\s+ba|ok\s+lang\s+ba|is\s+(?:it|[a-z0-9\s-]{1,30})\s+(?:okay|ok|safe|fine)|can\s+(?:i|we)\s+(?:give|feed|apply|use|put)|should\s+(?:i|we)\s+(?:give|feed|apply)|balak\s+ko\s+(?:bigyan|painumin|ipakain|palitan))\b/i;

const CONFIRMED_OR_SUSPECTED_INGESTION_REGEX =
  /\b(?:nakakain|kumain|nakain|kinain|nainom|uminom|pinainom\s+ko(?:\s+na)?|nilagyan\s+ko(?:\s+na)?|naipatak|aksidenteng\s+(?:nakain|nainom|nalagyan)|ate|eaten|ingested|swallowed|chewed|licked|drank|accidentally\s+(?:gave|applied|put|ate|fed))\b/i;

function splitIntoClauses(message: string): string[] {
  return message
    .split(
      /(?:[.!?;,\n]+|\b(?:pero|kaso|kaya\s+lang|ngunit|subalit|but|however|although|though|except|yet)\b)/i
    )
    .map((c) => c.trim())
    .filter(Boolean);
}

function isMatchInLocalNegationScope(clause: string, matchStart: number): boolean {
  const prefix = clause.slice(0, matchStart);
  NEGATOR_TOKEN_REGEX.lastIndex = 0;

  let lastNegatorEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = NEGATOR_TOKEN_REGEX.exec(prefix)) !== null) {
    lastNegatorEnd = m.index + m[0].length;
  }

  if (lastNegatorEnd < 0) {
    return false;
  }

  const between = prefix
    .slice(lastNegatorEnd)
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .trim();

  if (!between) {
    return true;
  }

  const words = between.split(/\s+/).filter(Boolean);
  if (words.length <= 5 && words.every((w) => NEGATION_BRIDGE_TOKENS.has(w))) {
    return true;
  }

  // Coordinated negation scope across disjunction ("wla din dugo o [seizure]", "no bleeding or [seizures]")
  const lastWord = words[words.length - 1];
  if (words.length <= 6 && DISJUNCTION_CONNECTORS.has(lastWord)) {
    return true;
  }

  return false;
}

function classifyClauseTemporalStatus(
  clause: string,
  fullMessage: string
): 'current' | 'historical_or_resolved' | 'unknown' {
  if (ACTIVE_NOW_TEMPORAL_REGEX.test(clause)) {
    return 'current';
  }
  if (HISTORICAL_RESOLVED_TEMPORAL_REGEX.test(clause)) {
    return 'historical_or_resolved';
  }
  if (
    HISTORICAL_RESOLVED_TEMPORAL_REGEX.test(fullMessage) &&
    !ACTIVE_NOW_TEMPORAL_REGEX.test(fullMessage)
  ) {
    return 'historical_or_resolved';
  }
  return 'current';
}

function detectGdvComposite(message: string, clauses: string[]): ExtractedSymptom | null {
  const retchingRe =
    /\b(?:trying\s+to\s+vomit\s+with\s+nothing\s+coming\s+out|unproductive\s+retching|dry\s+heaving|pilit\s+sumusuka\s+(?:pero\s+)?wala(?:ng)?\s+lumalabas)\b/i;
  const bloatRe =
    /\b(?:(?:stomach|abdomen|belly|tiyan)[^.!?]{0,40}\b(?:bloated|distended|swollen|hard|lumobo|matigas)|(?:bloated|distended|lumobo)[^.!?]{0,30}\b(?:stomach|abdomen|belly|tiyan))\b/i;

  const rMatch = message.match(retchingRe);
  const bMatch = message.match(bloatRe);
  if (!rMatch || !bMatch) return null;

  // Confirm neither component is explicitly negated
  const anyNegatedRetch = clauses.some((c) => {
    const idx = c.search(retchingRe);
    return idx >= 0 && isMatchInLocalNegationScope(c, idx);
  });
  if (anyNegatedRetch) return null;

  return {
    symptomId: 'gdv_bloat',
    label: 'nonproductive retching with acute abdominal distension (suspected GDV)',
    category: 'gi',
    emergencyRuleId: 'EMG-GI-01',
    polarity: 'affirmed',
    temporalStatus: 'current',
    matchedSpan: `${rMatch[0]} + ${bMatch[0]}`,
  };
}

function extractDurationDaysEstimate(text: string): number | null {
  const lower = text.toLowerCase();
  const daysMatch = lower.match(/(\d+|one|two|three|four|five|six|seven)\s*(?:days?|araw)/i);
  if (daysMatch) {
    const map: Record<string, number> = {
      one: 1,
      two: 2,
      three: 3,
      four: 4,
      five: 5,
      six: 6,
      seven: 7,
    };
    const v = map[daysMatch[1]] ?? Number(daysMatch[1]);
    return Number.isFinite(v) ? v : null;
  }
  const weeksMatch = lower.match(/(\d+|a|one|two)\s*(?:weeks?|linggo)/i);
  if (weeksMatch) {
    const w = weeksMatch[1];
    const mult = w === 'a' || w === 'one' ? 1 : w === 'two' ? 2 : Number(w);
    return Number.isFinite(mult) ? mult * 7 : 7;
  }
  if (/\b(?:yesterday|kahapon|kagabi|last\s+night)\b/i.test(lower)) {
    return 1;
  }
  return null;
}

export function extractClinicalSignals(
  message: string,
  options?: {
    species?: string | null;
    rawUntrustedSlmJson?: string | null;
  }
): ClinicalExtractionResult {
  const clauses = splitIntoClauses(message);
  const hasGlobalUncertainty = GLOBAL_META_UNCERTAINTY_REGEX.test(message);
  const isFeline = options?.species ? /cat|feline|pusa/i.test(options.species) : null;
  const isCanine = options?.species ? /dog|canine|aso/i.test(options.species) : null;

  const symptomById = new Map<string, ExtractedSymptom>();

  // 0. Check composite GDV pattern before individual GI patterns
  const gdv = detectGdvComposite(message, clauses);
  if (gdv) {
    symptomById.set(gdv.symptomId, gdv);
  }

  // 1. Clause-by-clause symptom extraction with local negation, uncertainty, and temporal status
  for (const clause of clauses) {
    const hasTraceBloodInClause = SYMPTOM_DEFS.find((d) => d.symptomId === 'trace_blood')!.patterns.some(
      (re) => re.test(clause)
    );
    const hasPickyAppetiteInClause = SYMPTOM_DEFS.find((d) => d.symptomId === 'picky_appetite')!.patterns.some(
      (re) => re.test(clause)
    );

    for (const def of SYMPTOM_DEFS) {
      if (def.symptomId === 'severe_bleeding' && hasTraceBloodInClause) {
        // Prevent trace/streaked blood ("konting dugo") from also firing frank hemorrhage override
        continue;
      }
      if (def.symptomId === 'inappetence' && hasPickyAppetiteInClause) {
        continue;
      }
      if (def.symptomId === 'vomiting' && gdv && /trying\s+to\s+vomit\s+with\s+nothing/i.test(clause)) {
        continue;
      }
      if (
        def.symptomId === 'pruritus_ectoparasites' &&
        SYMPTOM_DEFS.find((d) => d.symptomId === 'ear_irritation')!.patterns.some((re) =>
          re.test(clause)
        )
      ) {
        // Avoid double-counting ear-specific itching ("makati tenga") as generalized skin pruritus
        continue;
      }

      for (const re of def.patterns) {
        const match = re.exec(clause);
        if (!match) continue;

        // Note: anuria_obstruction patterns natively encode inability/absence of urine ("wala lumalabas na ihi", "hindi makaihi")
        const negated =
          def.symptomId === 'anuria_obstruction'
            ? false
            : isMatchInLocalNegationScope(clause, match.index);
        let polarity: ExtractedSymptom['polarity'] = negated ? 'negated' : 'affirmed';

        if (!negated) {
          const clauseHasHedgingQuestion = /\bparang\b/i.test(clause) && /\?/.test(message);
          if (
            LOCAL_UNCERTAINTY_REGEX.test(clause) ||
            (hasGlobalUncertainty && (def.emergencyRuleId !== null || clauseHasHedgingQuestion))
          ) {
            polarity = 'uncertain';
          }
        }

        const temporalStatus = negated
          ? 'current'
          : classifyClauseTemporalStatus(clause, message);

        const candidate: ExtractedSymptom = {
          symptomId: def.symptomId,
          label: def.label,
          category: def.category,
          emergencyRuleId: def.emergencyRuleId,
          polarity,
          temporalStatus,
          matchedSpan: match[0],
        };

        const existing = symptomById.get(def.symptomId);
        if (!existing) {
          symptomById.set(def.symptomId, candidate);
        } else {
          // Asymmetric precedence across multiple clauses (e.g. "may konting dugo kagabi, pero ngayon d na nagsusuka"):
          // affirmed > uncertain > negated; current > historical_or_resolved
          const rank = { affirmed: 3, uncertain: 2, negated: 1 };
          if (rank[candidate.polarity] > rank[existing.polarity]) {
            symptomById.set(def.symptomId, candidate);
          } else if (
            candidate.polarity === existing.polarity &&
            candidate.temporalStatus === 'current' &&
            existing.temporalStatus !== 'current'
          ) {
            symptomById.set(def.symptomId, candidate);
          }
        }
        break;
      }
    }
  }

  // 2. Clause-by-clause substance & exposureStatus extraction
  const exposureById = new Map<string, ExtractedSubstanceExposure>();
  const messageHasIngestionVerb = CONFIRMED_OR_SUSPECTED_INGESTION_REGEX.test(message);
  const messageIsProposedInquiry =
    PROPOSED_ADMINISTRATION_REGEX.test(message) && !messageHasIngestionVerb;

  for (const clause of clauses) {
    for (const sub of SUBSTANCE_DEFS) {
      if (sub.felineSpecificOnly && isFeline === false) {
        continue;
      }
      if (sub.canineSpecificOnly && isCanine === false) {
        continue;
      }

      for (const re of sub.patterns) {
        const match = re.exec(clause);
        if (!match) continue;

        const negated = isMatchInLocalNegationScope(clause, match.index);
        let exposureStatus: SubstanceExposureStatus;
        if (negated) {
          exposureStatus = 'negated_exposure';
        } else if (
          CONFIRMED_OR_SUSPECTED_INGESTION_REGEX.test(clause) ||
          messageHasIngestionVerb
        ) {
          exposureStatus = 'confirmed_or_suspected_ingestion';
        } else if (PROPOSED_ADMINISTRATION_REGEX.test(clause) || messageIsProposedInquiry) {
          exposureStatus = 'proposed_administration_only';
        } else {
          exposureStatus = 'unknown';
        }

        const existing = exposureById.get(sub.substanceId);
        const expRank: Record<SubstanceExposureStatus, number> = {
          confirmed_or_suspected_ingestion: 4,
          unknown: 3,
          proposed_administration_only: 2,
          negated_exposure: 1,
        };
        if (!existing || expRank[exposureStatus] > expRank[existing.exposureStatus]) {
          exposureById.set(sub.substanceId, {
            substanceId: sub.substanceId,
            substanceLabel: sub.substanceLabel,
            canonicalAllergenKey: sub.canonicalAllergenKey,
            isToxicHazard: sub.isToxicHazard,
            exposureStatus,
            matchedSpan: match[0],
          });
        }
        break;
      }
    }
  }

  // 3. Validate optional untrusted 3B SLM JSON via Zod (NEVER allowing SLM to erase deterministic flags!)
  let slmValidationStatus: ClinicalExtractionResult['slmValidationStatus'] = 'not_used';
  if (options?.rawUntrustedSlmJson !== undefined && options?.rawUntrustedSlmJson !== null) {
    try {
      const parsedJson = JSON.parse(options.rawUntrustedSlmJson);
      const validated = SlmExtractionPayloadSchema.safeParse(parsedJson);
      if (!validated.success) {
        slmValidationStatus = 'rejected_fallback';
      } else {
        slmValidationStatus = 'valid';
        // Additive-only merge for non-conflicting non-emergency symptoms; SLM can NEVER negate or overwrite
        // any deterministic symptom or deterministic red flag.
        for (const slmSym of validated.data.symptoms) {
          if (!symptomById.has(slmSym.symptomId) && slmSym.polarity !== 'negated') {
            symptomById.set(slmSym.symptomId, {
              symptomId: slmSym.symptomId,
              label: slmSym.label,
              category: slmSym.category,
              emergencyRuleId: null,
              polarity: slmSym.polarity,
              temporalStatus: slmSym.temporalStatus,
              matchedSpan: slmSym.matchedSpan,
            });
          }
        }
      }
    } catch {
      slmValidationStatus = 'rejected_fallback';
    }
  }

  return {
    symptoms: [...symptomById.values()],
    exposures: [...exposureById.values()],
    durationDaysEstimate: extractDurationDaysEstimate(message),
    slmValidationStatus,
  };
}
