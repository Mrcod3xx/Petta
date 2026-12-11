'use client';

import type {
  ClinicalUrgencyLevel,
  GovernorDecision,
  PreventiveHealthStatus,
} from '@/types';
import {
  AlertOctagon,
  BookOpen,
  HelpCircle,
  ShieldAlert,
  Stethoscope,
} from 'lucide-react';

interface GovernorDecisionCardProps {
  decision: GovernorDecision;
}

function getUrgencyStyle(urgency: ClinicalUrgencyLevel): {
  label: string;
  className: string;
} {
  switch (urgency) {
    case 'EMERGENCY_IMMEDIATE':
      return {
        label: 'Emergency — Immediate Care',
        className: 'bg-red-100 text-red-800 border-red-300',
      };
    case 'URGENT_SAMEDAY':
      return {
        label: 'Urgent — Same-Day Evaluation',
        className: 'bg-amber-100 text-amber-900 border-amber-300',
      };
    case 'SOON_24_48H':
      return {
        label: 'Soon — Within 24–48h',
        className: 'bg-yellow-50 text-yellow-900 border-yellow-300',
      };
    case 'ROUTINE_CONSULT':
      return {
        label: 'Routine Consultation',
        className: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'PREVENTIVE_ONLY':
      return {
        label: 'Preventive / Informational',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'INSUFFICIENT_DATA':
      return {
        label: 'Insufficient Data — Clarify First',
        className: 'bg-purple-50 text-purple-800 border-purple-200',
      };
  }
}

function getPreventiveStyle(status: PreventiveHealthStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'OVERDUE':
      return {
        label: 'Preventive: Overdue',
        className: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'DUE_SOON':
      return {
        label: 'Preventive: Due Soon',
        className: 'bg-yellow-50 text-yellow-800 border-yellow-200',
      };
    case 'UP_TO_DATE':
      return {
        label: 'Preventive: Up to Date',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'NO_RECORDS':
      return {
        label: 'Preventive: No Ledger Records',
        className: 'bg-slate-100 text-slate-600 border-slate-200',
      };
  }
}

function formatExposureStatusLabel(status: string): string {
  switch (status) {
    case 'confirmed_or_suspected_ingestion':
      return 'Confirmed / Suspected Exposure';
    case 'proposed_administration_only':
      return 'Proposed Action (Not Yet Administered)';
    case 'negated_exposure':
      return 'Negated Exposure';
    default:
      return 'Unspecified Exposure Status';
  }
}

export function GovernorDecisionCard({ decision }: GovernorDecisionCardProps) {
  const urgencyStyle = getUrgencyStyle(decision.clinicalUrgency);
  const preventiveStyle = getPreventiveStyle(decision.preventiveStatus);

  return (
    <div className="mt-2.5 rounded-lg border border-slate-200 bg-white/95 p-3 text-[11px] text-slate-800 space-y-2.5 shadow-xs">
      {/* Provisional Pre-Vet-Review Notice */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-100 pb-2">
        <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
          <Stethoscope className="h-3.5 w-3.5 text-emerald-600" />
          Clinical Safety Governor
        </span>
        <span className="rounded px-1.5 py-0.5 text-[10px] font-mono font-semibold bg-slate-100 text-slate-700 border border-slate-200">
          PROVISIONAL / NON-DIAGNOSTIC PROTOTYPE • v{decision.rulesetVersion}
        </span>
      </div>

      {/* 3-Axis Clinical Assessment Pills (Never Collapsed Into One Score) */}
      <div className="flex flex-wrap gap-1.5">
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 font-semibold ${urgencyStyle.className}`}
        >
          Urgency: {urgencyStyle.label}
        </span>
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${preventiveStyle.className}`}
        >
          {preventiveStyle.label}
        </span>
        {decision.provisionalRiskAssessment.score !== null && (
          <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-slate-600">
            Experimental Stratification: {decision.provisionalRiskAssessment.score}/100 (Unvalidated)
          </span>
        )}
      </div>

      {/* Cited Contraindication & Toxicity Alerts */}
      {decision.contraindicationAlerts.length > 0 && (
        <div className="space-y-2">
          {decision.contraindicationAlerts.map((alert) => (
            <div
              key={`${alert.ruleId}-${alert.substance}`}
              className="rounded-md border border-red-200 bg-red-50/90 p-2.5 text-red-950 space-y-1"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="inline-flex items-center gap-1 font-bold text-red-800">
                  <AlertOctagon className="h-3.5 w-3.5 shrink-0" />
                  {alert.substance} — Contraindication Hold
                </span>
                <span className="rounded bg-white/80 border border-red-200 px-1.5 py-0.5 font-mono text-[10px] text-red-800">
                  {alert.ruleId} • {formatExposureStatusLabel(alert.exposureStatus)}
                </span>
              </div>
              <p className="leading-snug text-red-900">{alert.warningMessage}</p>
              <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5 text-[10px] text-red-700">
                <span>Provenance: {alert.provenanceCitation}</span>
                <a
                  href={alert.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 underline hover:text-red-900"
                >
                  <BookOpen className="h-3 w-3" />
                  {alert.sourceOrganization} Reference
                </a>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Clarification-First Prompts (Uncertain Red Flags or Insufficient Data) */}
      {decision.requiresClarificationFirst && decision.clarificationQuestions.length > 0 && (
        <div className="rounded-md border border-purple-200 bg-purple-50/80 p-2.5 text-purple-950 space-y-1">
          <div className="flex items-center gap-1 font-semibold text-purple-800">
            <HelpCircle className="h-3.5 w-3.5 shrink-0" />
            Clarification Required Before Routine Classification
          </div>
          <ul className="list-disc pl-4 space-y-0.5 text-purple-900">
            {decision.clarificationQuestions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Triggered Rule Audit Trace */}
      {decision.triggeredRules.length > 0 && (
        <div className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-500 flex flex-wrap items-center gap-1.5">
          <ShieldAlert className="h-3 w-3 text-slate-400 shrink-0" />
          <span>Triggered Rules (Pending Vet Review):</span>
          {decision.triggeredRules.map((r) => (
            <a
              key={r.ruleId}
              href={r.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`${r.sourceOrganization}: ${r.sourceTitle}`}
              className="rounded bg-slate-100 hover:bg-slate-200 px-1.5 py-0.5 font-mono text-slate-700 transition-colors"
            >
              {r.ruleId}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
