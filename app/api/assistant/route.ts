import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { getSessionUser, unauthorizedResponse } from '@/lib/auth';
import { recordAssistantDecisionLog } from '@/lib/services/ai-audit-log';
import {
  buildAssistantBookingDraft,
  hasBookingIntent,
  resolveTargetPetForBooking,
  type AssistantHistoryItem,
  type TargetPetResolution,
} from '@/lib/services/assistant-booking';
import {
  authorizePettaAction,
  createOrLoadAssistantSession,
  SessionAuthError,
  SessionConflictError,
  SessionNotFoundError,
  transitionAssistantSession,
} from '@/lib/services/assistant-orchestrator';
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
import type {
  AssistantBookingDraft,
  ConversationStage,
  DisambiguationPetOption,
  GovernorDecision,
  PatientClinicalSnapshot,
  Pet,
} from '@/types';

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
    const explicitPetId = body.pet_id ? Number(body.pet_id) : null;
    const requestedSessionId =
      typeof body.session_id === 'string' && body.session_id.trim()
        ? body.session_id.trim()
        : null;
    const expectedStateVersion =
      typeof body.state_version === 'number' && Number.isInteger(body.state_version)
        ? body.state_version
        : null;
    const enableMultiClinicRanking =
      typeof body.enable_multi_clinic === 'boolean' ? body.enable_multi_clinic : true;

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

    // 1. Load or create persistent versioned assistant session (409 on stale version / expired / cancelled)
    const session = await createOrLoadAssistantSession(
      {
        sessionId: requestedSessionId,
        expectedStateVersion,
        actor: user,
        petId: explicitPetId,
      },
      db
    );

    const isResumingPetDisambiguation =
      session.stage === 'CONTEXT_VALIDATION' &&
      Boolean(session.collectedEntities.pendingBookingMessage);
    const wantsBooking = hasBookingIntent(message) || isResumingPetDisambiguation;
    const combinedBookingText = isResumingPetDisambiguation
      ? `${session.collectedEntities.pendingBookingMessage} ${message}`
      : message;

    // 2. Load actor pets & enforce capability-gated booking authorization (HS-26 & HS-27)
    const actorPets =
      user.role === 'owner'
        ? await db.all<Pet>('SELECT * FROM pets WHERE owner_id = ? ORDER BY pet_id ASC', [
            user.user_id,
          ])
        : await db.all<Pet>('SELECT * FROM pets ORDER BY pet_id ASC LIMIT 50');

    let petResolution: TargetPetResolution | null = null;
    let candidatePetId: number | null = explicitPetId ?? session.petId;

    if (wantsBooking) {
      petResolution = resolveTargetPetForBooking({
        text: combinedBookingText,
        pets: actorPets,
        selectedPetId: explicitPetId ?? session.petId,
        actorRole: user.role,
      });

      if (petResolution.status === 'unauthorized_pet_reference') {
        await authorizePettaAction(
          {
            action: 'CREATE_BOOKING_DRAFT',
            actor: user,
            sessionOwnerUserId: session.userId,
            targetPetId: petResolution.referencedPetId,
          },
          db
        );
      }

      if (petResolution.status === 'resolved') {
        candidatePetId = petResolution.pet.pet_id;
        await authorizePettaAction(
          {
            action: 'CREATE_BOOKING_DRAFT',
            actor: user,
            sessionOwnerUserId: session.userId,
            targetPetId: candidatePetId,
          },
          db
        );
      } else if (petResolution.status === 'ambiguous') {
        candidatePetId = null;
      }
    }

    // 3. Load Tier 2 Temporal Clinical Snapshot only if active care relationship holds (zero cross-owner leak)
    let petContext = '';
    let clinicalSnapshot: PatientClinicalSnapshot | null = null;
    let authorizedPetId: number | null = null;

    if (candidatePetId && Number.isInteger(candidatePetId) && candidatePetId > 0) {
      const canReadPet = await hasActiveCareRelationship(db, {
        petId: candidatePetId,
        actor: user,
      });
      if (canReadPet) {
        authorizedPetId = candidatePetId;
        clinicalSnapshot = await buildPatientClinicalSnapshot(candidatePetId, undefined, db);
        if (clinicalSnapshot) {
          petContext = serializeSnapshotForUntrustedPrompt(clinicalSnapshot);
        }
      }
    }

    // 4. Stateless Asymmetric Extraction & Clinical Safety Governor (runs before any SLM / FSM routing)
    const extraction = extractClinicalSignals(message, {
      species: clinicalSnapshot?.demographics.species ?? null,
    });
    const decision = evaluateClinicalSafetyGovernor({
      message,
      extraction,
      snapshot: clinicalSnapshot,
    });

    // Gate 1: Deterministic Emergency Override (interrupts & suspends any routine draft in flight — HS-24)
    if (decision.emergencyOverride) {
      const existingDraft =
        ['NORMAL_WORKFLOW', 'OWNER_REVIEW', 'TRANSACTIONAL_BOOKING'].includes(session.stage)
          ? session.collectedEntities.lastBookingDraft ?? null
          : null;
      const suspendedDraft = session.suspendedDraft ?? existingDraft;

      const urgentDraft = await buildAssistantBookingDraft({
        user,
        message: combinedBookingText,
        history,
        selectedPetId: authorizedPetId,
        urgent: true,
        clinicalSnapshot,
        enableMultiClinicRanking,
      }).catch(() => null);

      const emergencyReply = buildDeterministicGovernorReply({
        decision,
        snapshot: clinicalSnapshot,
      });

      const updatedSession = await transitionAssistantSession(
        {
          sessionId: session.sessionId,
          expectedStateVersion: session.stateVersion,
          nextStage: 'URGENT_ESCALATION',
          petId: authorizedPetId,
          collectedEntities: {
            ...session.collectedEntities,
            reportedSymptoms: extraction.symptoms,
            clinicId: urgentDraft?.clinic_id ?? session.collectedEntities.clinicId,
            serviceType: urgentDraft?.service_type ?? session.collectedEntities.serviceType,
            preferredDate: urgentDraft?.schedule_date ?? session.collectedEntities.preferredDate,
            preferredTime: urgentDraft?.time_slot ?? session.collectedEntities.preferredTime,
            lastBookingDraft: urgentDraft,
          },
          suspendedDraft,
        },
        db
      );

      if (urgentDraft) {
        urgentDraft.session_id = updatedSession.sessionId;
        urgentDraft.state_version = updatedSession.stateVersion;
      }

      await recordAssistantDecisionLog(
        {
          sessionId: updatedSession.sessionId,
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
        session: updatedSession,
      });
    }

    // Gate 2A: Ambiguous Multi-Pet Booking Disambiguation (HS-26)
    if (wantsBooking && petResolution?.status === 'ambiguous') {
      const candidateOptions: DisambiguationPetOption[] = petResolution.candidates.map((p) => ({
        pet_id: p.pet_id,
        name: p.name,
        species: p.species,
        breed: p.breed,
      }));
      const petListText = candidateOptions
        .map((p) => `• **${p.name}** (${p.species} • ${p.breed})`)
        .join('\n');
      const disambiguationReply =
        `Before I prepare your appointment draft, please confirm which pet this booking is for:\n\n` +
        `${petListText}\n\n` +
        `Reply with your pet's name (or select one below) and I will continue preparing the visit notes and clinic slot.`;

      const updatedSession = await transitionAssistantSession(
        {
          sessionId: session.sessionId,
          expectedStateVersion: session.stateVersion,
          nextStage: 'CONTEXT_VALIDATION',
          petId: null,
          collectedEntities: {
            ...session.collectedEntities,
            candidatePetIds: candidateOptions.map((c) => c.pet_id),
            pendingBookingMessage: combinedBookingText,
            reportedSymptoms: extraction.symptoms,
          },
          suspendedDraft: session.suspendedDraft,
        },
        db
      );

      await recordAssistantDecisionLog(
        {
          sessionId: updatedSession.sessionId,
          userId: user.user_id,
          petId: null,
          userPrompt: message,
          aiResponse: disambiguationReply,
          extraction,
          snapshot: null,
          decision,
          llmAvailable: false,
          latencyMs: Date.now() - startedAt,
        },
        db
      );

      return NextResponse.json({
        urgent: decision.clinicalUrgency === 'URGENT_SAMEDAY',
        source: 'petta_session_orchestrator',
        reply: disambiguationReply,
        booking_draft: null,
        disambiguation_pets: candidateOptions,
        clinical_snapshot: null,
        governor_decision: decision,
        extraction,
        session: updatedSession,
      });
    }

    // Gate 2B: Multi-Clinic Booking Draft Synthesis (with polarity-aware & provenance-tagged intake)
    const isUrgentSameDay = decision.clinicalUrgency === 'URGENT_SAMEDAY';
    let bookingDraft: AssistantBookingDraft | null = null;

    if (wantsBooking && !decision.requiresClarificationFirst) {
      bookingDraft = await buildAssistantBookingDraft({
        user,
        message: combinedBookingText,
        history,
        selectedPetId: authorizedPetId,
        urgent: isUrgentSameDay,
        clinicalSnapshot,
        enableMultiClinicRanking,
      });
    }

    const nextStage: ConversationStage = bookingDraft
      ? 'OWNER_REVIEW'
      : decision.requiresClarificationFirst
      ? 'CONTEXT_VALIDATION'
      : 'NORMAL_WORKFLOW';

    const nextEntities = {
      ...session.collectedEntities,
      reportedSymptoms: extraction.symptoms,
      candidatePetIds: bookingDraft ? undefined : session.collectedEntities.candidatePetIds,
      pendingBookingMessage: bookingDraft
        ? undefined
        : session.collectedEntities.pendingBookingMessage,
      clinicId: bookingDraft?.clinic_id ?? session.collectedEntities.clinicId,
      serviceType: bookingDraft?.service_type ?? session.collectedEntities.serviceType,
      preferredDate: bookingDraft?.schedule_date ?? session.collectedEntities.preferredDate,
      preferredTime: bookingDraft?.time_slot ?? session.collectedEntities.preferredTime,
      lastBookingDraft: bookingDraft ?? session.collectedEntities.lastBookingDraft ?? null,
    };

    const updatedSession = await transitionAssistantSession(
      {
        sessionId: session.sessionId,
        expectedStateVersion: session.stateVersion,
        nextStage,
        petId: authorizedPetId ?? session.petId,
        collectedEntities: nextEntities,
        suspendedDraft: session.suspendedDraft,
      },
      db
    );

    if (bookingDraft) {
      bookingDraft.session_id = updatedSession.sessionId;
      bookingDraft.state_version = updatedSession.stateVersion;
    }

    const bookingIntro = bookingDraft ? buildBookingIntroReply(bookingDraft) : null;
    const hasDeterministicGovernanceNotice =
      decision.contraindicationAlerts.length > 0 ||
      decision.requiresClarificationFirst ||
      isUrgentSameDay;

    // 5. Optional Untrusted 3B SLM Inference (`PETTA_AI_URL`)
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
          sessionId: updatedSession.sessionId,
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
        session: updatedSession,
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
          sessionId: updatedSession.sessionId,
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
        session: updatedSession,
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
          sessionId: updatedSession.sessionId,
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
        session: updatedSession,
      });
    }
  } catch (error) {
    if (error instanceof SessionConflictError) {
      return NextResponse.json(
        {
          message: error.message,
          code: error.code,
          expectedVersion: error.expectedVersion,
          actualVersion: error.actualVersion,
        },
        { status: 409 }
      );
    }
    if (error instanceof SessionAuthError) {
      return NextResponse.json(
        { message: error.message, code: error.code },
        { status: 403 }
      );
    }
    if (error instanceof SessionNotFoundError) {
      return NextResponse.json(
        { message: error.message, code: error.code },
        { status: 404 }
      );
    }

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
