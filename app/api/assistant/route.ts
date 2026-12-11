import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getSessionUser, unauthorizedResponse } from '@/lib/auth';
import { recordAssistantDecisionLog } from '@/lib/services/ai-audit-log';
import {
  buildAssistantBookingDraft,
  hasBookingIntent,
  type AssistantHistoryItem,
} from '@/lib/services/assistant-booking';
import { extractClinicalSignals } from '@/lib/services/clinical-extractor';
import { hasActiveCareRelationship } from '@/lib/services/pet-identifiers';
import {
  buildDeterministicGovernorReply,
  evaluateClinicalSafetyGovernor,
} from '@/lib/services/safety-governor';
import {
  buildPatientClinicalSnapshot,
  serializeSnapshotForUntrustedPrompt,
} from '@/lib/services/temporal-ehr';
import type { AssistantBookingDraft, GovernorDecision, PatientClinicalSnapshot } from '@/types';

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

/**
 * Ensures deterministic contraindication warnings and mandatory clarification prompts
 * can NEVER be omitted, buried, or erased by untrusted 3B SLM prose.
 */
function enforceGovernorNoticesOnSlmReply(
  slmReply: string,
  decision: GovernorDecision
): string {
  const mandatoryPrefixBlocks: string[] = [];

  if (decision.contraindicationAlerts.length > 0) {
    mandatoryPrefixBlocks.push(
      decision.contraindicationAlerts
        .map(
          (a) =>
            `⚠️ [${a.ruleId}] ${a.warningMessage} (Source: ${a.sourceOrganization} — ${a.sourceTitle})`
        )
        .join('\n\n')
    );
  }

  if (decision.requiresClarificationFirst && decision.clarificationQuestions.length > 0) {
    mandatoryPrefixBlocks.push(
      `Before proceeding as routine, please clarify:\n` +
        decision.clarificationQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')
    );
  }

  if (mandatoryPrefixBlocks.length === 0) {
    return slmReply;
  }

  return `${mandatoryPrefixBlocks.join('\n\n')}\n\n---\n\n${slmReply}`;
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  try {
    const body = await request.json();
    const message = String(body.message || '').trim();
    const petId = body.pet_id ? Number(body.pet_id) : null;
    const rawHistory = Array.isArray(body.history) ? body.history.slice(-8) : [];
    const history: AssistantHistoryItem[] = rawHistory.filter(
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

    const db = await getDb();
    let petContext = '';
    let clinicalSnapshot: PatientClinicalSnapshot | null = null;
    let authorizedPetId: number | null = null;

    if (petId && Number.isInteger(petId) && petId > 0) {
      const canReadPet = await hasActiveCareRelationship(db, {
        petId,
        actor: user,
      });
      if (canReadPet) {
        authorizedPetId = petId;
        clinicalSnapshot = await buildPatientClinicalSnapshot(petId, undefined, db);
        if (clinicalSnapshot) {
          petContext = serializeSnapshotForUntrustedPrompt(clinicalSnapshot);
        }
      }
    }

    // 1. Asymmetric Clause-Level Extraction & Stateless Clinical Safety Governor
    // Runs deterministically before any LLM invocation; untrusted EHR text in `clinicalSnapshot`
    // is never interpreted as control instructions, only structured allergies/weights/vaccines.
    const extraction = extractClinicalSignals(message, {
      species: clinicalSnapshot?.demographics.species ?? null,
    });
    const decision = evaluateClinicalSafetyGovernor({
      message,
      extraction,
      snapshot: clinicalSnapshot,
    });

    // Gate 1: Deterministic Emergency Override (cannot be down-scored or bypassed by SLM)
    if (decision.emergencyOverride) {
      const urgentDraft = await buildAssistantBookingDraft({
        user,
        message,
        history,
        selectedPetId: authorizedPetId,
        urgent: true,
      }).catch(() => null);

      const emergencyReply = buildDeterministicGovernorReply({
        decision,
        snapshot: clinicalSnapshot,
      });

      await recordAssistantDecisionLog(
        {
          userId: user.user_id,
          petId: authorizedPetId,
          userPrompt: message,
          aiResponse: emergencyReply,
          extraction,
          snapshot: clinicalSnapshot,
          decision,
          llmAvailable: false,
          latencyMs: Date.now() - startedAt,
        },
        db
      );

      return NextResponse.json({
        urgent: true,
        source: 'petta_safety_governor',
        reply: emergencyReply,
        booking_draft: urgentDraft,
        clinical_snapshot: clinicalSnapshot,
        governor_decision: decision,
        extraction,
      });
    }

    // Gate 2: Booking Draft Synthesis (with polarity-aware complaint summarization)
    const isUrgentSameDay = decision.clinicalUrgency === 'URGENT_SAMEDAY';
    const wantsBooking = hasBookingIntent(message);
    let bookingDraft: AssistantBookingDraft | null = null;

    if (wantsBooking && !decision.requiresClarificationFirst) {
      bookingDraft = await buildAssistantBookingDraft({
        user,
        message,
        history,
        selectedPetId: authorizedPetId,
        urgent: isUrgentSameDay,
      });
    }

    const bookingIntro = bookingDraft ? buildBookingIntroReply(bookingDraft) : null;
    const hasDeterministicGovernanceNotice =
      decision.contraindicationAlerts.length > 0 ||
      decision.requiresClarificationFirst ||
      isUrgentSameDay;

    // 3. Optional Untrusted 3B SLM Inference (`PETTA_AI_URL`)
    const aiUrl = process.env.PETTA_AI_URL?.trim();
    if (!aiUrl) {
      const source = bookingDraft
        ? 'petta_booking_engine'
        : hasDeterministicGovernanceNotice
        ? 'petta_safety_governor'
        : 'unconfigured';

      const offlineReply =
        bookingDraft && !hasDeterministicGovernanceNotice
          ? bookingIntro!
          : hasDeterministicGovernanceNotice
          ? buildDeterministicGovernorReply({
              decision,
              snapshot: clinicalSnapshot,
              bookingIntroReply: bookingIntro,
            })
          : `${buildDeterministicGovernorReply({
              decision,
              snapshot: clinicalSnapshot,
            })}\n\n` +
            `Note: Your fine-tuned language model (MinamiYuki1/petta-qwen2.5-3b-lora) is currently offline (PETTA_AI_URL unset), ` +
            `so Petta's deterministic Clinical Safety Governor & Temporal EHR engine evaluated your request directly.`;

      await recordAssistantDecisionLog(
        {
          userId: user.user_id,
          petId: authorizedPetId,
          userPrompt: message,
          aiResponse: offlineReply,
          extraction,
          snapshot: clinicalSnapshot,
          decision,
          llmAvailable: false,
          latencyMs: Date.now() - startedAt,
        },
        db
      );

      return NextResponse.json({
        urgent: isUrgentSameDay,
        source,
        reply: offlineReply,
        booking_draft: bookingDraft,
        clinical_snapshot: clinicalSnapshot,
        governor_decision: decision,
        extraction,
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
      const rawReply = (data.reply || '').trim();

      if (!rawReply) {
        throw new Error('Empty response from inference server');
      }

      const governedReply = enforceGovernorNoticesOnSlmReply(rawReply, decision);

      await recordAssistantDecisionLog(
        {
          userId: user.user_id,
          petId: authorizedPetId,
          userPrompt: message,
          aiResponse: governedReply,
          extraction,
          snapshot: clinicalSnapshot,
          decision,
          llmAvailable: true,
          latencyMs: Date.now() - startedAt,
        },
        db
      );

      return NextResponse.json({
        urgent: isUrgentSameDay,
        source: bookingDraft ? 'petta_qwen2.5_3b_lora+booking' : 'petta_qwen2.5_3b_lora',
        reply: governedReply,
        booking_draft: bookingDraft,
        clinical_snapshot: clinicalSnapshot,
        governor_decision: decision,
        extraction,
      });
    } catch (llmError) {
      console.error('Assistant LLM error (falling back to deterministic governor):', llmError);
      const fallbackReply = buildDeterministicGovernorReply({
        decision,
        snapshot: clinicalSnapshot,
        bookingIntroReply: bookingIntro,
      });
      const fallbackSource = bookingDraft
        ? 'petta_booking_engine'
        : hasDeterministicGovernanceNotice
        ? 'petta_safety_governor'
        : 'offline';

      await recordAssistantDecisionLog(
        {
          userId: user.user_id,
          petId: authorizedPetId,
          userPrompt: message,
          aiResponse: fallbackReply,
          extraction,
          snapshot: clinicalSnapshot,
          decision,
          llmAvailable: false,
          latencyMs: Date.now() - startedAt,
        },
        db
      );

      return NextResponse.json({
        urgent: isUrgentSameDay,
        source: fallbackSource,
        reply: fallbackReply,
        booking_draft: bookingDraft,
        clinical_snapshot: clinicalSnapshot,
        governor_decision: decision,
        extraction,
      });
    }
  } catch (error) {
    console.error('Assistant error:', error);
    return NextResponse.json(
      {
        urgent: false,
        source: 'offline',
        reply:
          'The Petta AI assistant encountered an unexpected request error. Please verify your message payload and try again.',
      },
      { status: 200 }
    );
  }
}
