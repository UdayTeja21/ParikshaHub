import React, { useEffect, useState } from 'react';
import { MapPin } from 'lucide-react';

export interface DistrictOption {
  /** Active database centre district_id code (DIST-01 .. DIST-30) */
  code: string;
  label: string;
}

export interface StateLocationGroup {
  state: string;
  districts: DistrictOption[];
}

export const STATES_AND_DISTRICTS: StateLocationGroup[] = [
  {
    state: 'Andhra Pradesh',
    districts: [
      { code: 'DIST-01', label: 'Amaravati / Guntur Capital (DIST-01)' },
      { code: 'DIST-02', label: 'Visakhapatnam Metro (DIST-02)' },
      { code: 'DIST-03', label: 'Vijayawada / NTR Urban (DIST-03)' },
      { code: 'DIST-04', label: 'Tirupati (DIST-04)' },
      { code: 'DIST-05', label: 'Guntur East (DIST-05)' },
      { code: 'DIST-06', label: 'Rajahmundry / East Godavari (DIST-06)' },
      { code: 'DIST-07', label: 'Kakinada (DIST-07)' },
      { code: 'DIST-08', label: 'Nellore (DIST-08)' },
      { code: 'DIST-09', label: 'Kurnool (DIST-09)' },
      { code: 'DIST-10', label: 'Anantapur (DIST-10)' },
      { code: 'DIST-11', label: 'Kadapa / YSR (DIST-11)' },
      { code: 'DIST-12', label: 'Ongole / Prakasam (DIST-12)' },
      { code: 'DIST-13', label: 'Eluru (DIST-13)' },
      { code: 'DIST-14', label: 'Vizianagaram (DIST-14)' },
      { code: 'DIST-15', label: 'Srikakulam (DIST-15)' },
      { code: 'DIST-16', label: 'Chittoor (DIST-16)' },
      { code: 'DIST-17', label: 'Machilipatnam / Krishna (DIST-17)' },
      { code: 'DIST-18', label: 'Bhimavaram / West Godavari (DIST-18)' },
      { code: 'DIST-19', label: 'Tenali (DIST-19)' },
      { code: 'DIST-20', label: 'Nandyal (DIST-20)' },
      { code: 'DIST-21', label: 'Proddatur (DIST-21)' },
      { code: 'DIST-22', label: 'Adoni (DIST-22)' },
      { code: 'DIST-23', label: 'Madanapalle / Annamayya (DIST-23)' },
      { code: 'DIST-24', label: 'Srikalahasti (DIST-24)' },
      { code: 'DIST-25', label: 'Tadepalligudem (DIST-25)' },
      { code: 'DIST-26', label: 'Narasaraopet / Palnadu (DIST-26)' },
      { code: 'DIST-27', label: 'Gudivada (DIST-27)' },
      { code: 'DIST-28', label: 'Kavali (DIST-28)' },
      { code: 'DIST-29', label: 'Hindupur / Sri Sathya Sai (DIST-29)' },
      { code: 'DIST-30', label: 'Markapur (DIST-30)' },
    ],
  },
  {
    state: 'Telangana',
    districts: [
      { code: 'DIST-03', label: 'Hyderabad / Khammam -> Vijayawada Nodal (DIST-03)' },
      { code: 'DIST-09', label: 'Mahabubnagar / Gadwal -> Kurnool Nodal (DIST-09)' },
      { code: 'DIST-06', label: 'Warangal / Bhadrachalam -> Rajahmundry Nodal (DIST-06)' },
    ],
  },
  {
    state: 'Tamil Nadu',
    districts: [
      { code: 'DIST-04', label: 'Chennai / Tiruvallur -> Tirupati Nodal (DIST-04)' },
      { code: 'DIST-16', label: 'Vellore / Ranipet -> Chittoor Nodal (DIST-16)' },
    ],
  },
  {
    state: 'Karnataka',
    districts: [
      { code: 'DIST-29', label: 'Bengaluru / Chikkaballapur -> Hindupur Nodal (DIST-29)' },
      { code: 'DIST-10', label: 'Ballari / Raichur -> Anantapur Nodal (DIST-10)' },
    ],
  },
  {
    state: 'Odisha',
    districts: [
      { code: 'DIST-15', label: 'Berhampur / Gajapati -> Srikakulam Nodal (DIST-15)' },
      { code: 'DIST-14', label: 'Koraput / Rayagada -> Vizianagaram Nodal (DIST-14)' },
    ],
  },
];

function findStateForCode(code: string): string {
  for (const group of STATES_AND_DISTRICTS) {
    if (group.districts.some((d) => d.code === code)) {
      return group.state;
    }
  }
  return STATES_AND_DISTRICTS[0].state;
}

interface StateDistrictPairProps {
  index: 1 | 2 | 3;
  value: string;
  onChange: (code: string) => void;
}

function StateDistrictPair({ index, value, onChange }: StateDistrictPairProps) {
  const [selectedState, setSelectedState] = useState<string>(() => findStateForCode(value));

  useEffect(() => {
    setSelectedState((prev) => {
      const group = STATES_AND_DISTRICTS.find((g) => g.state === prev);
      if (group && group.districts.some((d) => d.code === value)) return prev;
      return findStateForCode(value);
    });
  }, [value]);

  const activeGroup =
    STATES_AND_DISTRICTS.find((g) => g.state === selectedState) ?? STATES_AND_DISTRICTS[0];

  return (
    <div className="p-2.5 rounded-xl border border-slate-200 bg-slate-50/70">
      <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-2">
        <MapPin className="w-3.5 h-3.5 text-indigo-600" />
        Location Preference {index} {index === 3 ? '(Fallback)' : ''}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="field">
          <label>State {index}</label>
          <select
            aria-label={`Location Preference ${index} State`}
            value={activeGroup.state}
            onChange={(e) => {
              const nextState = e.target.value;
              setSelectedState(nextState);
              const nextGroup = STATES_AND_DISTRICTS.find((g) => g.state === nextState);
              if (nextGroup && !nextGroup.districts.some((d) => d.code === value)) {
                onChange(nextGroup.districts[0].code);
              }
            }}
          >
            {STATES_AND_DISTRICTS.map((g) => (
              <option key={g.state} value={g.state}>
                {g.state}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label>District {index}</label>
          <select
            aria-label={`Location Preference ${index} District`}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            {activeGroup.districts.map((d) => (
              <option key={`${activeGroup.state}-${d.code}`} value={d.code}>
                {d.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

interface LocationPreferencesGridProps {
  pref1: string;
  pref2: string;
  pref3: string;
  onChangePref1: (code: string) => void;
  onChangePref2: (code: string) => void;
  onChangePref3: (code: string) => void;
}

/**
 * Shared cascading State + District selector grid for Location Preferences 1-3.
 * Submits backend DIST-01..DIST-30 centre codes transparently.
 */
export function LocationPreferencesGrid({
  pref1,
  pref2,
  pref3,
  onChangePref1,
  onChangePref2,
  onChangePref3,
}: LocationPreferencesGridProps) {
  return (
    <div className="space-y-2.5">
      <StateDistrictPair index={1} value={pref1} onChange={onChangePref1} />
      <StateDistrictPair index={2} value={pref2} onChange={onChangePref2} />
      <StateDistrictPair index={3} value={pref3} onChange={onChangePref3} />
    </div>
  );
}
