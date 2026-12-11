import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getSessionUser, unauthorizedResponse } from '@/lib/auth';
import {
  buildAssistantBookingDraft,
  hasBookingIntent,
  type AssistantHistoryItem,
} from '@/lib/services/assistant-booking';
import { hasActiveCareRelationship } from '@/lib/services/pet-identifiers';
import {
  buildPatientClinicalSnapshot,
  serializeSnapshotForUntrustedPrompt,
} from '@/lib/services/temporal-ehr';
import type { AssistantBookingDraft, PatientClinicalSnapshot } from '@/types';

const EMERGENCY_PATTERNS = [
  /seizure/i,
  /convulsion/i,
  /nangingisay/i,
  /kombulsyon/i,
  /bumubula.*bibig/i,
  /hirap\s*huminga/i,
  /difficulty\s*breathing/i,
  /not\s*breathing/i,
  /nakabuka.*bibig/i,
  /chocolate/i,
  /xylitol/i,
  /rat\s*poison/i,
  /\blason\b/i,
  /toxin/i,
  /poison/i,
  /permethrin/i,
  /bleeding/i,
  /dumudugo/i,
  /suka\s*ng\s*dugo/i,
  /collapse/i,
  /unconscious/i,
  /walang\s*malay/i,
];

function isEmergencyQuery(text: string): boolean {
  return EMERGENCY_PATTERNS.some((re) => re.test(text));
}

function buildBookingIntroReply(draft: AssistantBookingDraft): string {
  const symptomNote = draft.symptoms_detected
    ? `I've summarized the symptoms you described into clinical intake notes for the attending veterinarian.`
    : `I've drafted a standard visit note based on your request.`;

  return (
    `I've prepared an appointment draft for **${draft.pet_name}** at **${draft.clinic_name}** ` +
    `(${draft.schedule_date} at ${draft.time_slot_label}). ${symptomNote}\n\n` +
    `Please review or edit the Visit Notes below, then click **Confirm Appointment** to book the slot.`
  );
}

export async function POST(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  try {
    const body = await request.json();
    const message = String(body.message || '').trim();
    const petId = body.pet_id ? Number(body.pet_id) : null;
    const rawHistory = Array.isArray(body.history) ? body.history.slice(-8) : [];
    const history: AssistantHistoryItem[] = rawHistory
      .filter(
        (h: unknown): h is AssistantHistoryItem =>
          Boolean(h) &&
          typeof h === 'object' &&
          ((h as AssistantHistoryItem).role === 'user' ||
            (h as AssistantHistoryItem).role === 'assistant') &&
          typeof (h as AssistantHistoryItem).content === 'string'
      );

    if (!message) {
      return NextResponse.json({ message: 'Message is required' }, { status: 400 });
    }

    let petContext = '';
    let clinicalSnapshot: PatientClinicalSnapshot | null = null;
    if (petId && Number.isInteger(petId) && petId > 0) {
      const db = await getDb();
      const canReadPet = await hasActiveCareRelationship(db, {
        petId,
        actor: user,
      });
      if (canReadPet) {
        clinicalSnapshot = await buildPatientClinicalSnapshot(petId, undefined, db);
        if (clinicalSnapshot) {
          petContext = serializeSnapshotForUntrustedPrompt(clinicalSnapshot);
        }
      }
    }

    // 1. Deterministic Safety Guardrail (runs before any LLM call)
    if (isEmergencyQuery(message)) {
      const urgentDraft = await buildAssistantBookingDraft({
        user,
        message,
        history,
        selectedPetId: petId,
        urgent: true,
      }).catch(() => null);

      return NextResponse.json({
        urgent: true,
        source: 'petta_safety_guardrail',
        reply:
          `⚠️ URGENT VETERINARY EMERGENCY\n\n` +
          `Your message describes critical red-flag symptoms that require immediate in-person veterinary care.\n\n` +
          `Immediate safe steps:\n` +
          `1. Keep your pet calm, warm, and away from hazards—do NOT force food, water, or home remedies into their mouth.\n` +
          `2. Bring any suspected toxin/chocolate packaging with you for the veterinarian.\n` +
          `3. Proceed directly to the nearest emergency veterinary hospital or confirm the urgent clinic slot below.\n\n` +
          `Note: Petta AI cannot diagnose or manage medical emergencies.`,
        booking_draft: urgentDraft,
        clinical_snapshot: clinicalSnapshot,
      });
    }

    // 2. Agentic Booking Intent Detection & Clinical Summarization
    const wantsBooking = hasBookingIntent(message);
    let bookingDraft: AssistantBookingDraft | null = null;
    if (wantsBooking) {
      bookingDraft = await buildAssistantBookingDraft({
        user,
        message,
        history,
        selectedPetId: petId,
        urgent: false,
      });
    }

    // 3. Call hosted Qwen2.5-3B + MinamiYuki1/petta-qwen2.5-3b-lora inference server
    const aiUrl = process.env.PETTA_AI_URL?.trim();
    if (!aiUrl) {
      if (bookingDraft) {
        return NextResponse.json({
          urgent: false,
          source: 'petta_booking_engine',
          reply: buildBookingIntroReply(bookingDraft),
          booking_draft: bookingDraft,
          clinical_snapshot: clinicalSnapshot,
        });
      }

      return NextResponse.json({
        urgent: false,
        source: 'unconfigured',
        reply:
          `Your trained model (MinamiYuki1/petta-qwen2.5-3b-lora) is ready on Hugging Face, ` +
          `but PETTA_AI_URL is not configured yet.\n\n` +
          `Tip: You can still ask me to book a clinic appointment (e.g., "Milo has been coughing for 2 days at night, can we book a visit at Healthy Paws tomorrow morning?") to generate an editable clinical booking card.`,
        clinical_snapshot: clinicalSnapshot,
      });
    }

    const endpoint = aiUrl.endsWith('/chat') ? aiUrl : `${aiUrl.replace(/\/$/, '')}/chat`;

    try {
      const llmRes = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.PETTA_AI_SECRET
            ? { 'x-petta-secret': process.env.PETTA_AI_SECRET }
            : {}),
        },
        body: JSON.stringify({
          message,
          pet_context: petContext,
          history,
        }),
        signal: AbortSignal.timeout(45_000),
      });

      if (!llmRes.ok) {
        const errText = await llmRes.text().catch(() => '');
        throw new Error(`Inference server returned ${llmRes.status}: ${errText}`);
      }

      const data = (await llmRes.json()) as { reply?: string };
      const reply = (data.reply || '').trim();

      if (!reply) {
        throw new Error('Empty response from inference server');
      }

      return NextResponse.json({
        urgent: false,
        source: bookingDraft ? 'petta_qwen2.5_3b_lora+booking' : 'petta_qwen2.5_3b_lora',
        reply,
        booking_draft: bookingDraft,
        clinical_snapshot: clinicalSnapshot,
      });
    } catch (llmError) {
      console.error('Assistant LLM error:', llmError);
      if (bookingDraft) {
        return NextResponse.json({
          urgent: false,
          source: 'petta_booking_engine',
          reply: buildBookingIntroReply(bookingDraft),
          booking_draft: bookingDraft,
          clinical_snapshot: clinicalSnapshot,
        });
      }
      throw llmError;
    }
  } catch (error) {
    console.error('Assistant error:', error);
    return NextResponse.json(
      {
        urgent: false,
        source: 'offline',
        reply:
          'The Petta AI inference server is currently offline or timed out. ' +
          'Make sure your Colab inference cell (ai/serve_petta_colab.ipynb) is running and PETTA_AI_URL is up to date.',
      },
      { status: 200 }
    );
  }
}
