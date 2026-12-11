import { NextResponse } from 'next/server';
import { forbiddenResponse, getSessionUser, unauthorizedResponse } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { hasActiveCareRelationship } from '@/lib/services/pet-identifiers';
import { buildPatientClinicalSnapshot } from '@/lib/services/temporal-ehr';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await getSessionUser(request);
  if (!user) return unauthorizedResponse();

  const { id } = await context.params;
  const petId = Number(id);
  if (!Number.isInteger(petId) || petId <= 0) {
    return NextResponse.json({ message: 'Invalid pet ID' }, { status: 400 });
  }

  const db = await getDb();
  const petExists = await db.get<{ pet_id: number }>(
    `SELECT pet_id FROM pets WHERE pet_id = ?`,
    [petId]
  );
  if (!petExists) {
    return NextResponse.json({ message: 'Pet not found' }, { status: 404 });
  }

  const authorized = await hasActiveCareRelationship(db, {
    petId,
    actor: user,
  });
  if (!authorized) {
    return forbiddenResponse(
      'Clinical snapshot access requires pet ownership or an active clinical care relationship'
    );
  }

  const snapshot = await buildPatientClinicalSnapshot(petId, undefined, db);
  if (!snapshot) {
    return NextResponse.json({ message: 'Pet not found' }, { status: 404 });
  }

  return NextResponse.json(snapshot);
}
