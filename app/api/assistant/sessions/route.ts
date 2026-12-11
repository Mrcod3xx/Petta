import { NextResponse } from 'next/server';
import { getSessionUser, unauthorizedResponse } from '@/lib/auth';
import { listUserAssistantSessions } from '@/lib/services/assistant-orchestrator';

export async function GET(request: Request) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  const sessions = await listUserAssistantSessions(user);
  return NextResponse.json({ sessions });
}
