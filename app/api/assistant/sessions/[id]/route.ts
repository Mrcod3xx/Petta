import { NextResponse } from 'next/server';
import { getSessionUser, unauthorizedResponse } from '@/lib/auth';
import {
  cancelAssistantSession,
  getAssistantSession,
  getAssistantSessionLogs,
  markAssistantSessionCompleted,
  redactAndDeleteAssistantSession,
  resumeSuspendedDraft,
  SessionAuthError,
  SessionConflictError,
  SessionNotFoundError,
} from '@/lib/services/assistant-orchestrator';

function handleSessionError(error: unknown) {
  if (error instanceof SessionAuthError) {
    return NextResponse.json({ message: error.message, code: error.code }, { status: 403 });
  }
  if (error instanceof SessionNotFoundError) {
    return NextResponse.json({ message: error.message, code: error.code }, { status: 404 });
  }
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
  throw error;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  try {
    const { id } = await params;
    const session = await getAssistantSession(id, user);
    const logs = await getAssistantSessionLogs(id, user);
    return NextResponse.json({ session, logs });
  } catch (error) {
    return handleSessionError(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  try {
    const { id } = await params;
    const body = (await request.json()) as {
      action?: string;
      state_version?: number;
      appt_id?: number;
    };

    const action = String(body.action || '').trim();
    const stateVersion = Number(body.state_version);
    if (!Number.isInteger(stateVersion) || stateVersion < 1) {
      return NextResponse.json(
        { message: 'Valid integer state_version is required' },
        { status: 400 }
      );
    }

    if (action === 'RESUME_SUSPENDED_DRAFT') {
      const session = await resumeSuspendedDraft({
        sessionId: id,
        expectedStateVersion: stateVersion,
        actor: user,
      });
      return NextResponse.json({ session });
    }

    if (action === 'MARK_COMPLETED') {
      const apptId =
        typeof body.appt_id === 'number' && Number.isInteger(body.appt_id)
          ? body.appt_id
          : null;
      const session = await markAssistantSessionCompleted({
        sessionId: id,
        expectedStateVersion: stateVersion,
        apptId,
        actor: user,
      });
      return NextResponse.json({ session });
    }

    if (action === 'CANCEL_SESSION') {
      const session = await cancelAssistantSession({
        sessionId: id,
        expectedStateVersion: stateVersion,
        actor: user,
      });
      return NextResponse.json({ session });
    }

    return NextResponse.json({ message: 'Unsupported session action' }, { status: 400 });
  } catch (error) {
    return handleSessionError(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  try {
    const { id } = await params;
    const result = await redactAndDeleteAssistantSession({
      sessionId: id,
      actor: user,
    });
    return NextResponse.json({
      redacted: result.redacted,
      session_id: result.sessionId,
      redacted_log_count: result.redactedLogCount,
      redacted_at: result.redactedAt,
    });
  } catch (error) {
    return handleSessionError(error);
  }
}
