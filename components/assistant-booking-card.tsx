'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getApiErrorMessage } from '@/lib/api';
import { formatDateDisplay, formatTimeDisplay } from '@/lib/format';
import type {
  Appointment,
  AssistantBookingDraft,
  Clinic,
  ClinicSlotAvailability,
  Pet,
} from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertCircle,
  CalendarCheck2,
  CheckCircle2,
  ClipboardList,
  RotateCcw,
  Sparkles,
} from 'lucide-react';

interface AssistantBookingCardProps {
  draft: AssistantBookingDraft;
  pets: Pet[];
  clinics: Clinic[];
  urgent?: boolean;
  sessionId?: string | null;
  stateVersion?: number | null;
  onBookingConfirmed?: (appt: Appointment) => void;
}

export function AssistantBookingCard({
  draft,
  pets,
  clinics,
  urgent = false,
  sessionId = null,
  stateVersion = null,
  onBookingConfirmed,
}: AssistantBookingCardProps) {
  const queryClient = useQueryClient();

  const [petId, setPetId] = useState<string>(String(draft.pet_id));
  const [clinicId, setClinicId] = useState<string>(String(draft.clinic_id));
  const [serviceType, setServiceType] = useState<string>(draft.service_type);
  const [scheduleDate, setScheduleDate] = useState<string>(draft.schedule_date);
  const [timeSlot, setTimeSlot] = useState<string>(draft.time_slot);
  const [chiefComplaint, setChiefComplaint] = useState<string>(draft.chief_complaint);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmedAppt, setConfirmedAppt] = useState<Appointment | null>(null);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const getStableIdempotencyKey = (signature: string) => {
    if (idempotencyRef.current && idempotencyRef.current.signature === signature) {
      return idempotencyRef.current.key;
    }
    const nextKey =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `petta-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    idempotencyRef.current = { signature, key: nextKey };
    return nextKey;
  };

  const isOriginalClinicAndDate =
    Number(clinicId) === draft.clinic_id && scheduleDate === draft.schedule_date;

  const { data: liveSlotPayload, isLoading: slotsLoading } = useQuery<{
    is_open: boolean;
    day_of_week: string;
    slots: ClinicSlotAvailability[];
  }>({
    queryKey: ['assistant-card-slots', clinicId, scheduleDate],
    queryFn: async () => {
      const res = await api.get(`/clinics/${clinicId}/available-slots`, {
        params: { date: scheduleDate },
      });
      return res.data;
    },
    enabled: !isOriginalClinicAndDate && Boolean(clinicId) && Boolean(scheduleDate),
  });

  const matchingAlternative = draft.ranked_alternatives?.find(
    (alt) => String(alt.clinicId) === clinicId && alt.scheduleDate === scheduleDate
  );
  const slots: ClinicSlotAvailability[] = isOriginalClinicAndDate
    ? draft.available_slots
    : matchingAlternative
    ? matchingAlternative.availableSlots
    : liveSlotPayload?.slots ?? [];
  const openSlots = slots.filter((s) => s.available);

  const selectedClinic = clinics.find((c) => String(c.clinic_id) === clinicId) || null;
  const clinicServices = selectedClinic
    ? selectedClinic.services_offered
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [draft.service_type];

  const handleClinicChange = (nextClinicId: string) => {
    setClinicId(nextClinicId);
    setTimeSlot('');
    setErrorMsg(null);
    const nextClinic = clinics.find((c) => String(c.clinic_id) === nextClinicId);
    if (nextClinic) {
      const services = nextClinic.services_offered
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (services.length > 0 && !services.includes(serviceType)) {
        setServiceType(services[0]);
      }
    }
  };

  const confirmMutation = useMutation({
    mutationFn: async () => {
      const signature = `${petId}|${clinicId}|${serviceType.trim()}|${scheduleDate}|${timeSlot}`;
      const idempotencyKey = getStableIdempotencyKey(signature);
      const res = await api.post<Appointment>(
        '/appointments',
        {
          pet_id: Number(petId),
          clinic_id: Number(clinicId),
          service_type: serviceType,
          schedule_date: scheduleDate,
          time_slot: timeSlot,
          chief_complaint: chiefComplaint.trim() || undefined,
          idempotency_key: idempotencyKey,
        },
        {
          headers: { 'Idempotency-Key': idempotencyKey },
        }
      );
      return res.data;
    },
    onSuccess: (created) => {
      setErrorMsg(null);
      setConfirmedAppt(created);
      if (sessionId && stateVersion) {
        void api
          .patch(`/assistant/sessions/${sessionId}`, {
            action: 'MARK_COMPLETED',
            state_version: stateVersion,
            appt_id: created.appt_id,
          })
          .catch(() => {});
      }
      onBookingConfirmed?.(created);
      queryClient.invalidateQueries({ queryKey: ['my-appointments'] });
      queryClient.invalidateQueries({ queryKey: ['clinic-appointments'] });
      queryClient.invalidateQueries({ queryKey: ['clinic-slots'] });
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
    onError: (err) => {
      setErrorMsg(getApiErrorMessage(err, 'Could not confirm appointment slot'));
    },
  });

  if (confirmedAppt) {
    return (
      <div className="mt-3 rounded-xl border border-emerald-300 bg-emerald-50/90 p-3.5 text-xs text-slate-800 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 font-bold text-emerald-800">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
            <span>Appointment Submitted (#{confirmedAppt.appt_id})</span>
          </div>
          <Badge variant="default" className="bg-emerald-600 text-white text-[10px]">
            {confirmedAppt.status}
          </Badge>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-white/80 border border-emerald-200 rounded-lg p-2.5">
          <div>
            <span className="text-[10px] uppercase text-slate-400 block">Patient</span>
            <strong className="text-slate-900">
              {confirmedAppt.pet_name || draft.pet_name}
            </strong>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-400 block">Clinic</span>
            <strong className="text-slate-900">
              {confirmedAppt.clinic_name || draft.clinic_name}
            </strong>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-400 block">Service</span>
            <strong className="text-slate-900">{confirmedAppt.service_type}</strong>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-400 block">Slot</span>
            <strong className="text-slate-900">
              {formatDateDisplay(confirmedAppt.schedule_date)} •{' '}
              {formatTimeDisplay(confirmedAppt.time_slot)}
            </strong>
          </div>
        </div>

        {confirmedAppt.chief_complaint && (
          <div className="bg-white/80 border border-emerald-200 rounded-lg p-2.5">
            <span className="text-[10px] uppercase font-semibold text-emerald-700 block mb-0.5">
              Sent to Clinic Queue (Chief Complaint)
            </span>
            <p className="text-slate-700 leading-relaxed">{confirmedAppt.chief_complaint}</p>
          </div>
        )}

        <div className="flex justify-end">
          <Link href="/appointments">
            <Button size="sm" variant="outline" className="h-7 text-[11px] bg-white">
              View My Appointments →
            </Button>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        urgent
          ? 'mt-3 rounded-xl border border-red-300 bg-white p-3.5 text-xs text-slate-800 space-y-3 shadow-sm'
          : 'mt-3 rounded-xl border border-emerald-200 bg-white p-3.5 text-xs text-slate-800 space-y-3 shadow-sm'
      }
    >
      <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-100 pb-2">
        <div className="flex items-center gap-1.5 font-bold text-slate-900">
          <CalendarCheck2
            className={urgent ? 'h-4 w-4 text-red-600' : 'h-4 w-4 text-emerald-600'}
          />
          <span>{urgent ? 'Urgent Appointment Draft' : 'In-Chat Appointment Draft'}</span>
        </div>
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
          <Sparkles className="h-3 w-3" />
          {draft.symptoms_detected ? 'AI-Synthesized Triage Note' : 'Standard Visit Note'}
        </span>
      </div>

      {draft.date_adjusted_note && isOriginalClinicAndDate && (
        <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
          {draft.date_adjusted_note}
        </p>
      )}

      {draft.ranking_rationale && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[10px] text-slate-600 space-y-1.5">
          <div>
            <span className="font-semibold text-slate-700">Clinic Ranking Match:</span>{' '}
            {draft.ranking_rationale}
          </div>
          {draft.ranked_alternatives && draft.ranked_alternatives.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-slate-500">Verified Alternatives:</span>
              {draft.ranked_alternatives.map((alt) => (
                <button
                  key={`${alt.clinicId}-${alt.scheduleDate}-${alt.timeSlot}`}
                  type="button"
                  onClick={() => {
                    setClinicId(String(alt.clinicId));
                    setServiceType(alt.serviceType);
                    setScheduleDate(alt.scheduleDate);
                    setTimeSlot(alt.timeSlot);
                    setErrorMsg(null);
                  }}
                  className={
                    String(alt.clinicId) === clinicId
                      ? 'rounded-full border border-emerald-400 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800 cursor-pointer'
                      : 'rounded-full border border-slate-200 bg-white hover:bg-emerald-50 px-2 py-0.5 text-[10px] text-slate-700 cursor-pointer'
                  }
                >
                  {alt.clinicName} ({alt.scheduleDate} • {alt.timeSlotLabel})
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-[11px] text-red-700 flex items-center gap-1.5">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="space-y-1">
          <Label className="text-[11px] font-semibold text-slate-600">Patient</Label>
          {pets.length > 1 ? (
            <Select value={petId} onValueChange={setPetId}>
              <SelectTrigger className="h-8 text-xs bg-slate-50">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pets.map((p) => (
                  <SelectItem key={p.pet_id} value={String(p.pet_id)}>
                    {p.name} ({p.species} • #{p.pet_id})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <div className="h-8 px-2.5 rounded-md border border-slate-200 bg-slate-50 flex items-center font-medium text-slate-800">
              {draft.pet_name} ({draft.pet_species} • #{draft.pet_id})
            </div>
          )}
        </div>

        <div className="space-y-1">
          <Label className="text-[11px] font-semibold text-slate-600">Clinic</Label>
          {clinics.length > 0 ? (
            <Select value={clinicId} onValueChange={handleClinicChange}>
              <SelectTrigger className="h-8 text-xs bg-slate-50">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {clinics.map((c) => (
                  <SelectItem key={c.clinic_id} value={String(c.clinic_id)}>
                    {c.clinic_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <div className="h-8 px-2.5 rounded-md border border-slate-200 bg-slate-50 flex items-center font-medium text-slate-800">
              {draft.clinic_name}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <Label className="text-[11px] font-semibold text-slate-600">Service Category</Label>
          <Select value={serviceType} onValueChange={setServiceType}>
            <SelectTrigger className="h-8 text-xs bg-slate-50">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {clinicServices.map((srv) => (
                <SelectItem key={srv} value={srv}>
                  {srv}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <div className="space-y-1">
            <Label className="text-[11px] font-semibold text-slate-600">Date</Label>
            <Input
              type="date"
              value={scheduleDate}
              onChange={(e) => {
                setScheduleDate(e.target.value);
                setTimeSlot('');
                setErrorMsg(null);
              }}
              className="h-8 text-xs bg-slate-50 px-2"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[11px] font-semibold text-slate-600">Time Slot</Label>
            <Select
              value={timeSlot}
              onValueChange={(v) => {
                setTimeSlot(v);
                setErrorMsg(null);
              }}
              disabled={slotsLoading || openSlots.length === 0}
            >
              <SelectTrigger className="h-8 text-xs bg-slate-50 px-2">
                <SelectValue
                  placeholder={
                    slotsLoading
                      ? 'Loading...'
                      : openSlots.length === 0
                      ? 'No slots'
                      : 'Select slot'
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {openSlots.map((slot) => (
                  <SelectItem key={slot.time_slot} value={slot.time_slot}>
                    {slot.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      {/* Editable AI-Drafted Visit Notes / Chief Complaint */}
      <div className="space-y-1.5 pt-1">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-[11px] font-semibold text-slate-700 flex items-center gap-1">
            <ClipboardList className="h-3.5 w-3.5 text-emerald-600" />
            Pre-filled Visit Notes (Chief Complaint)
          </Label>
          {chiefComplaint !== draft.chief_complaint && (
            <button
              type="button"
              onClick={() => setChiefComplaint(draft.chief_complaint)}
              className="text-[10px] text-slate-500 hover:text-emerald-700 inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="h-2.5 w-2.5" /> Reset AI draft
            </button>
          )}
        </div>
        <Textarea
          rows={3}
          value={chiefComplaint}
          onChange={(e) => setChiefComplaint(e.target.value)}
          className="text-xs leading-relaxed bg-emerald-50/30 border-emerald-200 focus-visible:ring-emerald-500"
          placeholder="Describe symptoms, duration, or reason for visit..."
        />
        <p className="text-[10px] text-slate-400">
          Review, edit, or append details before confirming. Saved directly to the clinic queue for
          the attending veterinarian.
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
        <span className="text-[10px] text-slate-400">
          {scheduleDate && timeSlot
            ? `${formatDateDisplay(scheduleDate)} • ${formatTimeDisplay(timeSlot)}`
            : 'Choose an available slot'}
        </span>
        <Button
          type="button"
          size="sm"
          variant={urgent ? 'destructive' : 'default'}
          disabled={
            !petId ||
            !clinicId ||
            !serviceType ||
            !scheduleDate ||
            !timeSlot ||
            confirmMutation.isPending
          }
          onClick={() => confirmMutation.mutate()}
        >
          {confirmMutation.isPending
            ? 'Confirming...'
            : urgent
            ? 'Confirm Urgent Appointment'
            : 'Confirm Appointment'}
        </Button>
      </div>
    </div>
  );
}
