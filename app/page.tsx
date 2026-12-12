'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useAuth, getHomeRouteForRole } from '@/lib/hooks/use-auth';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  CalendarCheck,
  ShieldCheck,
  Stethoscope,
  Users,
  Bot,
  ArrowRight,
  Building2,
  ClipboardList,
} from 'lucide-react';

const PORTAL_ROLES = [
  {
    role: 'Pet Owner',
    title: 'Owner Care Portal',
    desc: 'View digital vaccine ledgers, book real-time clinic slots, track reminders, and consult the Care Assistant.',
    icon: Users,
    accent: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  {
    role: 'Attending Veterinarian',
    title: 'Clinical EMR Workspace',
    desc: 'Consult checked-in patients, review allergy alerts, and commit immutable vaccine batch records.',
    icon: Stethoscope,
    accent: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  {
    role: 'Clinic Staff',
    title: 'Queue & Schedule Desk',
    desc: 'Triage pending requests, manage check-ins & walk-ins, and configure clinic slot capacities.',
    icon: ClipboardList,
    accent: 'bg-amber-50 text-amber-700 border-amber-200',
  },
  {
    role: 'System Admin',
    title: 'Platform Governance',
    desc: 'Verify partner veterinary clinics and onboard new facilities into the booking network.',
    icon: Building2,
    accent: 'bg-slate-100 text-slate-700 border-slate-200',
  },
];

export default function LandingPage() {
  const { data: user } = useAuth();
  const [showRolePortals, setShowRolePortals] = useState(false);

  return (
    <div className="min-h-[100dvh] w-full max-w-[100vw] overflow-x-hidden bg-slate-50 text-slate-900">
      <header className="bg-white/95 backdrop-blur-md border-b border-slate-200 px-[clamp(0.75rem,3vw,1.5rem)] py-[clamp(0.5rem,1.5vh,0.875rem)] flex items-center justify-between sticky top-0 z-20 w-full max-w-[100vw]">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowRolePortals((prev) => !prev)}
            className="text-xl font-bold text-emerald-600 tracking-tight flex items-center gap-1.5 cursor-pointer"
          >
            🐾 Petta
          </button>
          <Badge variant="default" className="hidden sm:inline-flex">
            CS318 Working Prototype
          </Badge>
        </div>

        <div className="flex items-center gap-2">
          {user ? (
            <Link href={getHomeRouteForRole(user.role)}>
              <Button size="sm">
                Open {user.role.toUpperCase()} Portal <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </Link>
          ) : (
            <>
              <Link href="/login">
                <Button size="sm" variant="outline">
                  Sign In
                </Button>
              </Link>
              <Link href="/register">
                <Button size="sm">Create Account</Button>
              </Link>
            </>
          )}
        </div>
      </header>

      <main className="w-full max-w-6xl mx-auto px-[clamp(1rem,3vw,2rem)] py-[clamp(1.5rem,4vh,2.5rem)] space-y-[clamp(1.5rem,4vh,3rem)] overflow-x-hidden">
        <section className="bg-white border border-slate-200 rounded-2xl p-[clamp(1rem,3vw,2.5rem)] shadow-sm grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
          <div className="lg:col-span-7 space-y-4">
            <Badge variant="default">Centralized Pet Health &amp; Clinic Operations</Badge>
            <h1 className="text-[clamp(1.75rem,5vw,2.5rem)] font-extrabold tracking-tight text-slate-900 leading-tight">
              Digital Vaccine Ledgers &amp; Capacity-Controlled Veterinary Booking
            </h1>
            <p className="text-sm md:text-base text-slate-600 leading-relaxed">
              Petta replaces fragmented paper booklets and walk-in queues with an immutable
              vaccination batch ledger, real-time clinic slot quotas, and role-based clinical
              workflows for owners, veterinarians, and reception staff.
            </p>
            <div className="flex flex-wrap gap-3 pt-2">
              {user ? (
                <Link href={getHomeRouteForRole(user.role)}>
                  <Button size="lg">
                    Continue to Portal <ArrowRight className="h-4 w-4" />
                  </Button>
                </Link>
              ) : (
                <>
                  <Link href="/login">
                    <Button size="lg">
                      Sign In to Petta <ArrowRight className="h-4 w-4" />
                    </Button>
                  </Link>
                  <Link href="/register">
                    <Button size="lg" variant="outline">
                      Create Account
                    </Button>
                  </Link>
                </>
              )}
            </div>
          </div>

          <div className="lg:col-span-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-3">
              <ShieldCheck className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-bold text-slate-900">Immutable Vaccination Ledger</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Batch/Lot traceability, manufacturer metadata, and printable pet health cards.
                </p>
              </div>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-3">
              <CalendarCheck className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-bold text-slate-900">ACID Slot Capacity Engine</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Real-time hourly quotas prevent overbooking; cancellations immediately free slots.
                </p>
              </div>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-3">
              <Bot className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-bold text-slate-900">
                  Clinical Safety Governor &amp; AI Assistant
                </p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Temporal EHR provenance, EN/Taglish clause triage &amp; provisional cited rules with offline parity.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Role-Based Portals Directory (requires real login) */}
        <section className={showRolePortals ? 'space-y-4' : 'hidden'}>
          <div>
            <h2 className="text-xl font-bold text-slate-900">Role-Based Portals</h2>
            <p className="text-xs text-slate-500">
              Authentication is required before viewing pet records or clinic queues. Sign in with
              your assigned account or register a new account.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {PORTAL_ROLES.map((item) => {
              const Icon = item.icon;
              return (
                <Card key={item.role} className="flex flex-col justify-between">
                  <CardHeader className="pb-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span
                        className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded border ${item.accent}`}
                      >
                        {item.role}
                      </span>
                      <Icon className="h-4 w-4 text-slate-500" />
                    </div>
                    <CardTitle className="text-base">{item.title}</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-4 flex-1 flex flex-col justify-between">
                    <p className="text-xs text-slate-600 leading-relaxed">{item.desc}</p>
                    <Link href="/login" className="block">
                      <Button size="sm" variant="outline" className="w-full">
                        Sign In
                      </Button>
                    </Link>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </section>
      </main>
    </div>
  );
}
