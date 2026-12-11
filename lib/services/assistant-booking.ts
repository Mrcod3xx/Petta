import { getDb } from '@/lib/db';
import { getClinicSlotsForDate } from '@/lib/services/appointments';
import { extractClinicalSignals } from '@/lib/services/clinical-extractor';
import { addDaysFormatted, formatLocalDate, formatTime12h, toMinutes } from '@/lib/slots';
import type { AssistantBookingDraft, Clinic, ClinicSlotAvailability, Pet, User } from '@/types';

export interface AssistantHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

const BOOKING_INTENT_PATTERNS = [
  /\bbook\b/i,
  /\bbooking\b/i,
  /\bschedule\b/i,
  /\bappointment\b/i,
  /\bpa-?book\b/i,
  /\bpa-?sched(?:ule)?\b/i,
  /\bmagpa-?(?:check|checkup|check-up|vet|consult|bakuna|vaccin|deworm|purga|sched)/i,
  /\bset\s+(?:up\s+)?an?\s+(?:visit|appointment|checkup|check-up)\b/i,
  /\b(?:book|schedule|reserve|get)\s+(?:a\s+|an\s+)?(?:visit|slot|checkup|check-up|consultation|booster|vaccine|vaccination|deworming)\b/i,
  /\bcan\s+(?:we|i|you)\s+book\b/i,
  /\bneed\s+(?:to\s+)?(?:book|schedule|bring|take)\b.*\b(?:vet|clinic|visit|checkup|booster|vaccine)\b/i,
  /\bdalhin\s+sa\s+(?:vet|clinic)\b/i,
  /\bvisit\s+at\b/i,
];

export function hasBookingIntent(text: string): boolean {
  return BOOKING_INTENT_PATTERNS.some((re) => re.test(text));
}

interface SymptomSpec {
  id: string;
  label: string;
  category: 'respiratory' | 'gi' | 'derm' | 'msk' | 'otic_ocular' | 'neuro_emergency' | 'general';
  patterns: RegExp[];
}

const SYMPTOM_SPECS: SymptomSpec[] = [
  {
    id: 'coughing',
    label: 'coughing',
    category: 'respiratory',
    patterns: [/\bcough(?:ing|s|ed)?\b/i, /\b(?:umuubo|ubo)\b/i, /\bhacking\b/i],
  },
  {
    id: 'sneezing',
    label: 'sneezing',
    category: 'respiratory',
    patterns: [/\bsneez(?:ing|es|ed)?\b/i, /\bbahing\b/i],
  },
  {
    id: 'breathing',
    label: 'labored breathing',
    category: 'respiratory',
    patterns: [
      /\bdifficulty\s+breathing\b/i,
      /\bhard\s+time\s+breathing\b/i,
      /\bhirap\s+huminga\b/i,
      /\bheavy\s+panting\b/i,
      /\bwheez(?:ing|e)\b/i,
    ],
  },
  {
    id: 'nasal_discharge',
    label: 'nasal discharge',
    category: 'respiratory',
    patterns: [/\bnasal\s+discharge\b/i, /\brunny\s+nose\b/i, /\bsipon\b/i],
  },
  {
    id: 'lethargy',
    label: 'lethargy',
    category: 'general',
    patterns: [
      /\bletharg(?:ic|y)\b/i,
      /\bmatamlay\b/i,
      /\bweak(?:ness)?\b/i,
      /\bmahina\b/i,
      /\bsluggish\b/i,
      /\blow\s+energy\b/i,
      /\bwalang\s+sigla\b/i,
    ],
  },
  {
    id: 'vomiting',
    label: 'vomiting',
    category: 'gi',
    patterns: [/\bvomit(?:ing|ed|s)?\b/i, /\bthrowing\s+up\b/i, /\b(?:nag)?susuka\b/i, /\bsuka\b/i],
  },
  {
    id: 'diarrhea',
    label: 'diarrhea',
    category: 'gi',
    patterns: [
      /\bdiarrh(?:ea|oea)\b/i,
      /\bloose\s+stool/i,
      /\bwatery\s+stool/i,
      /\b(?:nag)?tatae\b/i,
      /\bpagtatae\b/i,
    ],
  },
  {
    id: 'inappetence',
    label: 'decreased appetite',
    category: 'gi',
    patterns: [
      /\bnot\s+eating\b/i,
      /\bwon'?t\s+eat\b/i,
      /\bloss\s+of\s+appetite\b/i,
      /\bno\s+appetite\b/i,
      /\bayaw\s+kumain\b/i,
      /\bwalang\s+gana\b/i,
      /\bhindi\s+kumakain\b/i,
    ],
  },
  {
    id: 'pruritus',
    label: 'pruritus / skin irritation',
    category: 'derm',
    patterns: [
      /\bitch(?:y|ing)\b/i,
      /\bscratch(?:ing|es)\b/i,
      /\bnangangati\b/i,
      /\bmakati\b/i,
      /\brash(?:es)?\b/i,
      /\bhot\s*spot/i,
      /\bhair\s*loss\b/i,
      /\bskin\s+(?:redness|irritation|lesion)/i,
    ],
  },
  {
    id: 'lameness',
    label: 'limping / lameness',
    category: 'msk',
    patterns: [/\blimp(?:ing|s)?\b/i, /\bpilay\b/i, /\bsore\s+paw\b/i, /\b favoring\s+(?:a|one)\s+leg\b/i],
  },
  {
    id: 'ear_irritation',
    label: 'otic irritation / ear scratching',
    category: 'otic_ocular',
    patterns: [
      /\bear\s+(?:scratching|infection|discharge|odor|smell)\b/i,
      /\bshaking\s+(?:his|her|their)?\s*head\b/i,
      /\bkamot\s+ng\s+tenga\b/i,
    ],
  },
  {
    id: 'eye_discharge',
    label: 'ocular discharge / redness',
    category: 'otic_ocular',
    patterns: [
      /\beye\s+(?:discharge|redness|swelling|irritation)\b/i,
      /\bwatery\s+eye/i,
      /\bmuta\b/i,
      /\bred\s+eye/i,
    ],
  },
  {
    id: 'fever',
    label: 'suspected fever',
    category: 'general',
    patterns: [/\bfever\b/i, /\blagnat\b/i, /\bmainit\s+(?:ang\s+)?katawan\b/i],
  },
  {
    id: 'wound',
    label: 'laceration / wound',
    category: 'msk',
    patterns: [/\bwound\b/i, /\bsugat\b/i, /\bcut\b/i, /\bbite\s+mark\b/i, /\bswelling\b/i, /\bmaga\b/i],
  },
  {
    id: 'seizure',
    label: 'seizure activity',
    category: 'neuro_emergency',
    patterns: [/\bseizure/i, /\bconvulsion/i, /\bnangingisay\b/i, /\bkombulsyon\b/i],
  },
  {
    id: 'toxin',
    label: 'suspected toxin ingestion',
    category: 'neuro_emergency',
    patterns: [/\bchocolate\b/i, /\bxylitol\b/i, /\bpoison\b/i, /\btoxin\b/i, /\blason\b/i],
  },
  {
    id: 'bleeding',
    label: 'active bleeding',
    category: 'neuro_emergency',
    patterns: [/\bbleeding\b/i, /\bdumudugo\b/i, /\bsuka\s+ng\s+dugo\b/i],
  },
];

function extractDurationPhrase(text: string): string | null {
  const lower = text.toLowerCase();

  // "for the last 2 days", "for 2 days", "past 3 days", "2 araw na"
  const daysMatch = lower.match(
    /(?:for\s+(?:the\s+)?(?:last|past)\s+|for\s+|past\s+|last\s+)?(\d+|one|two|three|four|five|six|seven)\s*(?:days?|araw)/i
  );
  if (daysMatch) {
    const wordToNum: Record<string, number> = {
      one: 1,
      two: 2,
      three: 3,
      four: 4,
      five: 5,
      six: 6,
      seven: 7,
    };
    const raw = daysMatch[1].toLowerCase();
    const num = wordToNum[raw] ?? Number(raw);
    if (num === 1) return 'over the past 24 hours';
    if (num === 2) return 'over the past 48 hours';
    if (!Number.isNaN(num) && num > 2) return `over the past ${num} days`;
  }

  const hoursMatch = lower.match(/(?:for\s+(?:the\s+)?(?:last|past)\s+|for\s+)?(\d+)\s*(?:hours?|hrs?|oras)/i);
  if (hoursMatch) {
    return `over the past ${hoursMatch[1]} hours`;
  }

  const weeksMatch = lower.match(/(?:for\s+(?:the\s+)?(?:last|past)\s+|for\s+)?(\d+|a|one|two)\s*(?:weeks?|linggo)/i);
  if (weeksMatch) {
    const w = weeksMatch[1].toLowerCase();
    return w === 'a' || w === 'one' || w === '1'
      ? 'over the past week'
      : `over the past ${w} weeks`;
  }

  if (/\bsince\s+yesterday\b|\bkahapon\s+pa\b/i.test(lower)) {
    return 'since yesterday';
  }
  if (/\bsince\s+last\s+night\b|\bkagabi\s+pa\b/i.test(lower)) {
    return 'since last night';
  }
  if (/\bsince\s+this\s+morning\b|\bkaninang\s+umaga\b/i.test(lower)) {
    return 'since this morning';
  }
  if (/\btoday\b|\bngayong\s+araw\b/i.test(lower) && /\bstarted\b|\bnagsimula\b/i.test(lower)) {
    return 'starting today';
  }

  return null;
}

function getClinicalRecommendation(
  categories: Set<SymptomSpec['category']>,
  urgent: boolean
): string {
  if (urgent || categories.has('neuro_emergency')) {
    return 'urgent emergency triage and immediate veterinary stabilization';
  }
  if (categories.has('respiratory')) {
    return 'clinical auscultation and physical examination';
  }
  if (categories.has('gi')) {
    return 'gastrointestinal evaluation and hydration assessment';
  }
  if (categories.has('derm')) {
    return 'dermatological assessment and physical examination';
  }
  if (categories.has('otic_ocular')) {
    return 'targeted otoscopic/ophthalmic examination';
  }
  if (categories.has('msk')) {
    return 'orthopedic/wound evaluation and physical examination';
  }
  return 'comprehensive clinical physical examination';
}

function getRoutineFallbackNote(serviceType: string, text: string): string {
  const combined = `${serviceType} ${text}`.toLowerCase();
  if (/vaccin|booster|rabies|dhpp|5-in-1|bakuna/i.test(combined)) {
    return 'Routine annual booster renewal & wellness examination.';
  }
  if (/deworm|purga|parasite|heartworm|flea|tick/i.test(combined)) {
    return 'Routine deworming treatment & parasite prevention evaluation.';
  }
  if (/dental|teeth|prophylaxis/i.test(combined)) {
    return 'Routine dental prophylaxis & oral health examination.';
  }
  if (/surg|neuter|spay|kapon/i.test(combined)) {
    return 'Pre-surgical consultation & clinical fitness assessment.';
  }
  if (/groom|bath/i.test(combined)) {
    return 'Routine grooming session & general coat/skin check.';
  }
  return 'Routine wellness checkup & general physical examination.';
}

function formatList(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

export function synthesizeClinicalComplaint(params: {
  userMessages: string[];
  serviceType: string;
  urgent?: boolean;
}): { chiefComplaint: string; symptomsDetected: boolean } {
  const combinedText = params.userMessages.join(' ').trim();
  const extraction = extractClinicalSignals(combinedText);

  const nonNegatedExtracted = extraction.symptoms.filter((s) => s.polarity !== 'negated');
  const confirmedToxicExposures = extraction.exposures.filter(
    (e) =>
      e.isToxicHazard &&
      (e.exposureStatus === 'confirmed_or_suspected_ingestion' || e.exposureStatus === 'unknown')
  );

  // Map extracted non-negated symptoms into clinical intake phrases while also catching
  // non-negated secondary presentation cues (e.g. eye discharge) not covered by negated spans.
  const EXTRACTOR_TO_SPEC_ID: Record<string, string> = {
    dyspnea: 'breathing',
    seizure_collapse: 'seizure',
    trace_blood: 'bleeding',
    severe_bleeding: 'bleeding',
    vomiting: 'vomiting',
    diarrhea: 'diarrhea',
    inappetence: 'inappetence',
    coughing: 'coughing',
    sneezing_nasal: 'sneezing',
    fever: 'fever',
    lethargy: 'lethargy',
    lameness: 'lameness',
    ear_irritation: 'ear_irritation',
    pruritus_ectoparasites: 'pruritus',
    wound: 'wound',
  };

  const negatedSpecIds = new Set<string>();
  for (const s of extraction.symptoms) {
    if (s.polarity === 'negated') {
      const mapped = EXTRACTOR_TO_SPEC_ID[s.symptomId];
      if (mapped) negatedSpecIds.add(mapped);
    }
  }
  for (const e of extraction.exposures) {
    if (e.exposureStatus === 'negated_exposure' || e.exposureStatus === 'proposed_administration_only') {
      if (e.isToxicHazard) negatedSpecIds.add('toxin');
    }
  }

  const matched: Array<{
    id: string;
    label: string;
    category: SymptomSpec['category'];
  }> = [];
  const seenIds = new Set<string>();

  for (const sym of nonNegatedExtracted) {
    const mappedId = EXTRACTOR_TO_SPEC_ID[sym.symptomId] ?? sym.symptomId;
    if (seenIds.has(mappedId)) continue;
    seenIds.add(mappedId);

    const spec = SYMPTOM_SPECS.find((sp) => sp.id === mappedId);
    const category: SymptomSpec['category'] =
      spec?.category ??
      (sym.category === 'neuro_tox_hemo' || sym.category === 'uro'
        ? 'neuro_emergency'
        : (sym.category as SymptomSpec['category']));

    let baseLabel = spec?.label ?? sym.label;
    if (sym.polarity === 'uncertain') {
      baseLabel = `possible ${baseLabel}`;
    } else if (sym.temporalStatus === 'historical_or_resolved') {
      baseLabel = `reported prior ${baseLabel}`;
    }

    matched.push({
      id: mappedId,
      label: baseLabel,
      category,
    });
  }

  for (const tox of confirmedToxicExposures) {
    if (!seenIds.has('toxin')) {
      seenIds.add('toxin');
      matched.push({
        id: 'toxin',
        label: `suspected ${tox.substanceLabel.toLowerCase()} exposure`,
        category: 'neuro_emergency',
      });
    }
  }

  // Fallback check ONLY for unmapped minor specs (e.g. eye_discharge) that were NOT negated
  for (const spec of SYMPTOM_SPECS) {
    if (seenIds.has(spec.id) || negatedSpecIds.has(spec.id)) continue;
    if (['breathing', 'seizure', 'toxin', 'bleeding'].includes(spec.id)) continue;
    if (spec.patterns.some((re) => re.test(combinedText))) {
      seenIds.add(spec.id);
      matched.push({ id: spec.id, label: spec.label, category: spec.category });
    }
  }

  if (matched.length === 0) {
    return {
      chiefComplaint: getRoutineFallbackNote(params.serviceType, combinedText),
      symptomsDetected: false,
    };
  }

  const isNocturnal = /\b(?:at\s+night|nocturnal|nighttime|every\s+night|tuwing\s+gabi|sa\s+gabi)\b/i.test(
    combinedText
  );
  const isPersistent = /\b(?:persistent|constant|continuous|non-?stop|keeps|for\s+(?:the\s+)?(?:last|past)\s+\d+|tuloy-?tuloy|palagi)\b/i.test(
    combinedText
  );
  const isPostprandial = /\bafter\s+eating\b|\bpagkatapos\s+kumain\b/i.test(combinedText);

  const symptomPhrases = matched.map((m, idx) => {
    let phrase = m.label;
    if (idx === 0 && isNocturnal && (m.id === 'coughing' || m.category === 'respiratory')) {
      phrase = `nocturnal ${phrase}`;
    }
    if (idx === 0 && isPersistent && !phrase.startsWith('suspected')) {
      phrase = `persistent ${phrase}`;
    }
    if (m.id === 'vomiting' && isPostprandial) {
      phrase = `postprandial ${phrase}`;
    }
    return phrase;
  });

  const duration = extractDurationPhrase(combinedText);
  const categories = new Set(matched.map((m) => m.category));
  const recommendation = getClinicalRecommendation(categories, Boolean(params.urgent));

  const durationSuffix = duration ? ` ${duration}` : '';
  const nocturnalNote =
    isNocturnal && !symptomPhrases[0].includes('nocturnal') ? ' (worse at night)' : '';

  const sentence1 = `Owner reports ${formatList(symptomPhrases)}${nocturnalNote}${durationSuffix}.`;
  const sentence2 = `Triaged via AI Care Assistant for ${recommendation}.`;

  return {
    chiefComplaint: `${sentence1} ${sentence2}`,
    symptomsDetected: true,
  };
}

function matchPetFromText(text: string, pets: Pet[], selectedPetId: number | null): Pet | null {
  if (pets.length === 0) return null;

  const lower = text.toLowerCase();
  // Match longer pet names first to avoid substring ambiguity
  const sorted = [...pets].sort((a, b) => b.name.length - a.name.length);
  for (const pet of sorted) {
    const escaped = pet.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower)) {
      return pet;
    }
  }

  if (selectedPetId) {
    const selected = pets.find((p) => p.pet_id === selectedPetId);
    if (selected) return selected;
  }

  return pets[0];
}

function matchClinicFromText(text: string, clinics: Clinic[]): Clinic | null {
  if (clinics.length === 0) return null;
  const lower = text.toLowerCase();

  // 1. Exact full name match
  for (const c of clinics) {
    if (lower.includes(c.clinic_name.toLowerCase())) {
      return c;
    }
  }

  // 2. Partial distinctive token match (e.g., "Healthy Paws" -> "Healthy Paws Vet Hospital")
  let bestClinic: Clinic | null = null;
  let bestScore = 0;
  const stopWords = new Set(['vet', 'veterinary', 'clinic', 'hospital', 'animal', 'center', 'care', 'the', 'pet']);

  for (const c of clinics) {
    const tokens = c.clinic_name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !stopWords.has(t));
    let score = 0;
    for (const token of tokens) {
      if (new RegExp(`\\b${token}\\b`, 'i').test(lower)) {
        score += 2;
      }
    }
    if (c.location && lower.includes(c.location.toLowerCase())) {
      score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestClinic = c;
    }
  }

  return bestClinic ?? clinics[0];
}

function matchServiceFromText(text: string, clinic: Clinic, symptomsDetected: boolean): string {
  const services = clinic.services_offered
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (services.length === 0) return 'General Clinical Checkup';

  const lower = text.toLowerCase();
  const findService = (re: RegExp) => services.find((s) => re.test(s));

  if (/\b(?:vaccin|booster|rabies|dhpp|5-in-1|bakuna|shot)\b/i.test(lower)) {
    const match = findService(/vaccin|booster|immun/i);
    if (match) return match;
  }
  if (/\b(?:deworm|purga|parasite)\b/i.test(lower)) {
    const match = findService(/deworm|parasite/i);
    if (match) return match;
  }
  if (/\b(?:surg|neuter|spay|kapon|stitch|laceration)\b/i.test(lower)) {
    const match = findService(/surg/i);
    if (match) return match;
  }
  if (/\b(?:dental|teeth|cleaning|prophylaxis)\b/i.test(lower)) {
    const match = findService(/dental/i);
    if (match) return match;
  }
  if (/\b(?:groom|bath|ligo)\b/i.test(lower) && !symptomsDetected) {
    const match = findService(/groom/i);
    if (match) return match;
  }

  return findService(/checkup|general|consult|wellness/i) ?? services[0];
}

function extractRequestedDate(text: string, now: Date): { dateStr: string; explicit: boolean } {
  const lower = text.toLowerCase();

  // Explicit YYYY-MM-DD
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoMatch) {
    return { dateStr: isoMatch[1], explicit: true };
  }

  if (/\b(?:today|ngayon|mamaya|asap|right\s+now|urgent|immediately)\b/i.test(lower)) {
    return { dateStr: formatLocalDate(now), explicit: true };
  }
  if (/\b(?:day\s+after\s+tomorrow|samakalawa)\b/i.test(lower)) {
    return { dateStr: addDaysFormatted(now, 2), explicit: true };
  }
  if (/\b(?:tomorrow|bukas)\b/i.test(lower)) {
    return { dateStr: addDaysFormatted(now, 1), explicit: true };
  }

  // Day of week (English & Filipino)
  const dayMap: Array<{ re: RegExp; jsDay: number }> = [
    { re: /\b(?:sunday|linggo)\b/i, jsDay: 0 },
    { re: /\b(?:monday|lunes)\b/i, jsDay: 1 },
    { re: /\b(?:tuesday|martes)\b/i, jsDay: 2 },
    { re: /\b(?:wednesday|miyerkules|myerkules)\b/i, jsDay: 3 },
    { re: /\b(?:thursday|huwebes)\b/i, jsDay: 4 },
    { re: /\b(?:friday|biyernes|byernes)\b/i, jsDay: 5 },
    { re: /\b(?:saturday|sabado)\b/i, jsDay: 6 },
  ];

  for (const { re, jsDay } of dayMap) {
    if (re.test(lower)) {
      const currentDay = now.getDay();
      let delta = (jsDay - currentDay + 7) % 7;
      if (delta === 0) delta = 7;
      return { dateStr: addDaysFormatted(now, delta), explicit: true };
    }
  }

  // Default to tomorrow for routine / non-urgent bookings
  return { dateStr: addDaysFormatted(now, 1), explicit: false };
}

function extractTimePreference(text: string): {
  targetMinutes: number | null;
  period: 'morning' | 'afternoon' | null;
} {
  const lower = text.toLowerCase();

  // Explicit 12h time like "9:15 AM", "9am", "2:30 pm"
  const time12Match = lower.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/i);
  if (time12Match) {
    let h = Number(time12Match[1]);
    const m = time12Match[2] ? Number(time12Match[2]) : 0;
    const mer = time12Match[3].toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    return {
      targetMinutes: h * 60 + m,
      period: h < 12 ? 'morning' : 'afternoon',
    };
  }

  // Explicit 24h time like "14:30" or "09:15"
  const time24Match = lower.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (time24Match) {
    const h = Number(time24Match[1]);
    const m = Number(time24Match[2]);
    return {
      targetMinutes: h * 60 + m,
      period: h < 12 ? 'morning' : 'afternoon',
    };
  }

  if (/\b(?:morning|umaga)\b/i.test(lower)) {
    return { targetMinutes: 9 * 60 + 15, period: 'morning' };
  }
  if (/\b(?:afternoon|hapon)\b/i.test(lower)) {
    return { targetMinutes: 14 * 60, period: 'afternoon' };
  }

  return { targetMinutes: null, period: null };
}

function pickBestSlot(
  slots: ClinicSlotAvailability[],
  pref: { targetMinutes: number | null; period: 'morning' | 'afternoon' | null }
): ClinicSlotAvailability | null {
  const openSlots = slots.filter((s) => s.available);
  if (openSlots.length === 0) return null;

  if (pref.targetMinutes !== null) {
    const pool =
      pref.period && openSlots.some((s) => s.period === pref.period)
        ? openSlots.filter((s) => s.period === pref.period)
        : openSlots;
    return pool.reduce((best, cur) =>
      Math.abs(toMinutes(cur.time_slot) - pref.targetMinutes!) <
      Math.abs(toMinutes(best.time_slot) - pref.targetMinutes!)
        ? cur
        : best
    );
  }

  if (pref.period) {
    const inPeriod = openSlots.find((s) => s.period === pref.period);
    if (inPeriod) return inPeriod;
  }

  return openSlots[0];
}

export async function buildAssistantBookingDraft(params: {
  user: User;
  message: string;
  history: AssistantHistoryItem[];
  selectedPetId: number | null;
  urgent?: boolean;
}): Promise<AssistantBookingDraft | null> {
  const db = await getDb();

  // Load owner's pets (or all pets if clinic/admin testing the assistant)
  const pets =
    params.user.role === 'owner'
      ? await db.all<Pet>('SELECT * FROM pets WHERE owner_id = ? ORDER BY pet_id ASC', [
          params.user.user_id,
        ])
      : await db.all<Pet>('SELECT * FROM pets ORDER BY pet_id ASC LIMIT 50');

  if (pets.length === 0) return null;

  const clinics = await db.all<Clinic>(
    'SELECT * FROM clinics WHERE verified = 1 ORDER BY clinic_id ASC'
  );
  if (clinics.length === 0) return null;

  const userHistoryTexts = params.history
    .filter((h) => h.role === 'user')
    .map((h) => h.content);
  const allUserMessages = [...userHistoryTexts, params.message];
  const combinedUserText = allUserMessages.join(' ');

  const pet = matchPetFromText(combinedUserText, pets, params.selectedPetId);
  if (!pet) return null;

  const clinic = matchClinicFromText(combinedUserText, clinics);
  if (!clinic) return null;

  // Preliminary symptom check for service matching
  const prelimSummary = synthesizeClinicalComplaint({
    userMessages: allUserMessages,
    serviceType: 'General Clinical Checkup',
    urgent: params.urgent,
  });

  const serviceType = matchServiceFromText(
    combinedUserText,
    clinic,
    prelimSummary.symptomsDetected
  );

  const finalSummary = synthesizeClinicalComplaint({
    userMessages: allUserMessages,
    serviceType,
    urgent: params.urgent,
  });

  const now = new Date();
  const { dateStr: requestedDate } = extractRequestedDate(
    params.urgent ? 'today' : params.message,
    now
  );
  const timePref = extractTimePreference(params.message);

  // Resolve an open day with at least one available slot (checking up to 7 days ahead)
  let chosenDate = requestedDate;
  let dateAdjustedNote: string | null = null;
  let availableSlots: ClinicSlotAvailability[] = [];
  let chosenSlot: ClinicSlotAvailability | null = null;

  const baseDate = new Date(`${requestedDate}T12:00:00`);
  for (let offset = 0; offset < 7; offset++) {
    const candidateDate = addDaysFormatted(baseDate, offset);
    const slotData = await getClinicSlotsForDate(clinic.clinic_id, candidateDate);
    if (slotData && slotData.is_open) {
      const candidate = pickBestSlot(slotData.slots, timePref);
      if (candidate) {
        chosenDate = candidateDate;
        availableSlots = slotData.slots;
        chosenSlot = candidate;
        if (offset > 0) {
          dateAdjustedNote = `${clinic.clinic_name} had no open slots on ${requestedDate}; moved to next available date (${candidateDate}).`;
        }
        break;
      }
    }
  }

  if (!chosenSlot) {
    return null;
  }

  return {
    pet_id: pet.pet_id,
    pet_name: pet.name,
    pet_species: pet.species,
    pet_breed: pet.breed,
    clinic_id: clinic.clinic_id,
    clinic_name: clinic.clinic_name,
    clinic_location: clinic.location,
    service_type: serviceType,
    schedule_date: chosenDate,
    time_slot: chosenSlot.time_slot,
    time_slot_label: formatTime12h(chosenSlot.time_slot),
    chief_complaint: finalSummary.chiefComplaint,
    symptoms_detected: finalSummary.symptomsDetected,
    date_adjusted_note: dateAdjustedNote,
    available_slots: availableSlots,
  };
}
