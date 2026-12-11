'use client';

import { useState } from 'react';
import type {
  AllergyStatus,
  PatientClinicalSnapshot,
  ProvenanceRef,
} from '@/types';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Activity,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Database,
  Fingerprint,
  Scale,
  Syringe,
} from 'lucide-react';

const ALLERGY_STATUS_META: Record<
  AllergyStatus,
  { label: string; className: string; helper: string }
> = {
  vet_confirmed: {
    label: 'Allergy: Vet-Confirmed',
    className: 'bg-red-100 text-red-800 border-red-200',
    helper: 'Documented in veterinarian-authored clinical records.',
  },
  owner_reported_unverified: {
    label: 'Allergy: Owner-Reported (Unverified)',
    className: 'bg-amber-100 text-amber-900 border-amber-200',
    helper: 'Reported on pet profile; pending veterinary confirmation.',
  },
  no_known_allergies: {
    label: 'Allergy: Vet-Confirmed NKDA',
    className: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    helper: 'Explicit "No Known Allergies" documented in an authorized veterinary record.',
  },
  owner_reported_none: {
    label: 'Allergy: Owner-Reported None (Unverified)',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
    helper: 'Owner profile states "None", not yet confirmed by a veterinarian.',
  },
  unrecorded: {
    label: 'Allergy: Unrecorded ≠ Allergy-Free',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
    helper: 'No allergy declaration recorded — system will not assume allergy-free.',
  },
  conflicting: {
    label: 'Allergy: Conflicting Records',
    className: 'bg-red-100 text-red-900 border-red-300',
    helper: 'Contradictory declarations detected; precautionary warning retained.',
  },
};

function formatProvenanceBadge(ref: ProvenanceRef): string {
  const tableShort =
    ref.sourceTable === 'medical_records'
      ? 'record'
      : ref.sourceTable === 'vaccination_ledger'
      ? 'vax'
      : ref.sourceTable === 'pet_identifiers'
      ? 'id'
      : ref.sourceTable;
  const auth = ref.authority === 'vet_verified' ? 'vet' : 'owner';
  return `${tableShort}#${ref.sourceRecordId} (${auth})`;
}

export function ClinicalContextInspector({
  snapshot,
  isLoading,
}: {
  snapshot: PatientClinicalSnapshot | null | undefined;
  isLoading?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  if (isLoading && !snapshot) {
    return (
      <Card className="border-slate-200 bg-slate-50/60">
        <CardContent className="py-3 px-4 text-xs text-slate-500">
          Loading temporal patient clinical snapshot...
        </CardContent>
      </Card>
    );
  }

  if (!snapshot) return null;

  const allergyMeta = ALLERGY_STATUS_META[snapshot.allergyStatus];
  const weight = snapshot.weightTrajectory.value;
  const conflictCount = snapshot.dataQuality.conflicts.length;
  const weightConflict = snapshot.dataQuality.conflicts.find((c) => c.field === 'weight_kg');
  const weightStale = snapshot.dataQuality.staleFields.find((s) => s.field === 'weight_kg');
  const ownerWeightCandidate = weightConflict?.candidates.find(
    (c) => c.authority === 'owner_reported'
  );
  const activeOrFlaggedIds = snapshot.identifiers.filter(
    (i) => i.value.status === 'active' || i.value.status === 'conflict_flagged'
  );

  return (
    <Card className="border-slate-200 bg-white shadow-xs">
      <CardHeader className="py-2.5 px-4 border-b border-slate-100">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <CardTitle className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
              <Database className="h-3.5 w-3.5 text-emerald-600" />
              Temporal Clinical Context &amp; Provenance
            </CardTitle>
            <span
              className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${allergyMeta.className}`}
            >
              {allergyMeta.label}
            </span>
            {weight.latestKg !== null && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                {weightConflict && ownerWeightCandidate
                  ? `Vet: ${weight.latestKg} kg${weightStale ? ' (stale)' : ''} vs Profile: ${ownerWeightCandidate.value} kg`
                  : `${weight.latestKg} kg${weightStale ? ' (stale)' : ''}${
                      weight.percentageChange !== null
                        ? ` (${weight.percentageChange > 0 ? '+' : ''}${weight.percentageChange}%)`
                        : ''
                    }`}
              </span>
            )}
            {conflictCount > 0 && (
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300 flex items-center gap-1">
                <AlertCircle className="h-3 w-3" />
                {conflictCount} Data Conflict{conflictCount > 1 ? 's' : ''}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-[11px] font-medium text-emerald-700 hover:text-emerald-800 flex items-center gap-1 cursor-pointer"
          >
            {expanded ? (
              <>
                Hide Provenance <ChevronUp className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                Inspect Provenance <ChevronDown className="h-3.5 w-3.5" />
              </>
            )}
          </button>
        </div>
      </CardHeader>

      {expanded && (
        <CardContent className="p-3.5 space-y-3 text-xs bg-slate-50/50">
          {/* 1. Allergies & Provenance */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
              <div className="font-semibold text-slate-800 flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-emerald-600" />
                  Allergy Provenance (5-State Model)
                </span>
                <Badge variant="outline" className="text-[10px]">
                  {snapshot.allergyStatus}
                </Badge>
              </div>
              <p className="text-[11px] text-slate-500">{allergyMeta.helper}</p>
              {snapshot.allergies.length > 0 && (
                <div className="space-y-1 pt-1">
                  {snapshot.allergies.map((alg) => (
                    <div
                      key={alg.value}
                      className="flex flex-wrap items-center justify-between gap-1 text-[11px] bg-slate-50 px-2 py-1 rounded border border-slate-100"
                    >
                      <span className="font-medium text-slate-800">{alg.value}</span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {alg.provenance.map(formatProvenanceBadge).join(', ')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 2. Temporal Weight Trajectory */}
            <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
              <div className="font-semibold text-slate-800 flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Scale className="h-3.5 w-3.5 text-emerald-600" />
                  Weight Trajectory ({weight.trend})
                </span>
                {snapshot.weightTrajectory.derivation && (
                  <span className="font-mono text-[10px] text-slate-400">
                    {snapshot.weightTrajectory.derivation.method}
                  </span>
                )}
              </div>
              {weight.points.length > 0 ? (
                <>
                  <p className="text-[11px] text-slate-700">
                    {weight.points.map((pt) => `${pt.weightKg} kg (${pt.date})`).join(' → ')}
                  </p>
                  {weight.absoluteChangeKg !== null && weight.percentageChange !== null && (
                    <p className="text-[11px] text-slate-500">
                      Derived vet delta: {weight.absoluteChangeKg > 0 ? '+' : ''}
                      {weight.absoluteChangeKg} kg ({weight.percentageChange > 0 ? '+' : ''}
                      {weight.percentageChange}%) across{' '}
                      {snapshot.weightTrajectory.provenance
                        .map(formatProvenanceBadge)
                        .join(', ')}
                    </p>
                  )}
                  {weightConflict && ownerWeightCandidate && (
                    <p className="text-[11px] text-amber-800 font-medium">
                      Discrepancy: Latest vet measurement is {weight.latestKg} kg
                      {weightStale ? ` (${weightStale.daysOld}d old, stale)` : ''} vs. undated owner
                      profile entry of {ownerWeightCandidate.value} kg.
                    </p>
                  )}
                </>
              ) : (
                <p className="text-[11px] text-slate-500">
                  {weight.latestKg !== null
                    ? `${weight.latestKg} kg (owner profile estimate only; 0 vet weight measurements)`
                    : 'No weight measurements recorded.'}
                </p>
              )}
            </div>
          </div>

          {/* 3. Preventive Ledger & Patient Identifiers */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
              <div className="font-semibold text-slate-800 flex items-center gap-1.5">
                <Syringe className="h-3.5 w-3.5 text-emerald-600" />
                Preventive Immunization &amp; Deworming Ledger
              </div>
              {snapshot.vaccinationStatus.length === 0 &&
              snapshot.dewormingStatus.length === 0 ? (
                <p className="text-[11px] text-slate-500">
                  No verified vaccination or deworming rows recorded.
                </p>
              ) : (
                <div className="space-y-1">
                  {snapshot.vaccinationStatus.map((v, idx) => (
                    <div
                      key={`vax-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-1 text-[11px]"
                    >
                      <span className="text-slate-700">
                        {v.value.vaccineName} ({v.value.batchLotNumber})
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {v.value.status} • {v.provenance.map(formatProvenanceBadge).join(', ')}
                      </span>
                    </div>
                  ))}
                  {snapshot.dewormingStatus.map((d, idx) => (
                    <div
                      key={`dwm-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-1 text-[11px]"
                    >
                      <span className="text-slate-700">{d.value.productName}</span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {d.value.status} • {d.provenance.map(formatProvenanceBadge).join(', ')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="p-2.5 rounded-lg bg-white border border-slate-200 space-y-1.5">
              <div className="font-semibold text-slate-800 flex items-center gap-1.5">
                <Fingerprint className="h-3.5 w-3.5 text-emerald-600" />
                Patient Identifiers (Extensible Registry)
              </div>
              {activeOrFlaggedIds.length === 0 ? (
                <p className="text-[11px] text-slate-500">
                  No active microchip, municipal tag, or eHealth card bound.
                </p>
              ) : (
                <div className="space-y-1">
                  {activeOrFlaggedIds.map((idFact) => (
                    <div
                      key={idFact.value.identifierId}
                      className="flex flex-wrap items-center justify-between gap-1 text-[11px] bg-slate-50 px-2 py-1 rounded border border-slate-100"
                    >
                      <span className="font-mono text-slate-800">
                        {idFact.value.identifierType}: {idFact.value.identifierValue}
                      </span>
                      <span className="text-[10px] text-slate-500">
                        {idFact.value.status} •{' '}
                        {idFact.value.verificationState === 'vet_verified_physical'
                          ? 'vet-verified'
                          : 'unverified-reported'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 4. Data Quality & Conflict Alerts */}
          {(conflictCount > 0 ||
            snapshot.dataQuality.missingCriticalFields.length > 0 ||
            snapshot.dataQuality.staleFields.length > 0) && (
            <div className="p-2.5 rounded-lg bg-amber-50/80 border border-amber-200 space-y-1 text-[11px] text-amber-950">
              <div className="font-semibold flex items-center justify-between">
                <span>Data Quality &amp; Provenance Notices</span>
                <span className="font-mono text-[10px] text-amber-800">
                  field coverage: {Math.round(snapshot.dataQuality.completenessRatio * 100)}%
                  (informational only, not clinical confidence)
                </span>
              </div>
              {snapshot.dataQuality.conflicts.map((c, idx) => (
                <p key={`conf-${idx}`}>• Conflict ({c.field}): {c.summary}</p>
              ))}
              {snapshot.dataQuality.staleFields.map((s) => (
                <p key={s.field}>
                  • Stale {s.field}: last recorded {s.daysOld} days ago (threshold{' '}
                  {s.thresholdDays}d).
                </p>
              ))}
              {snapshot.dataQuality.missingCriticalFields.length > 0 && (
                <p>
                  • Missing fields: {snapshot.dataQuality.missingCriticalFields.join(', ')}.
                </p>
              )}
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
