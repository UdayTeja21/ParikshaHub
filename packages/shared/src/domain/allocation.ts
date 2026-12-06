export interface CentreShiftSlot {
  centreId: string;
  centreName: string;
  districtId: string;
  shiftId: string;
  totalCapacity: number;
  groundFloorCapacity: number;
  scribeCapacity: number;
  isCancelled?: boolean;
}

export interface ApplicantForAllocation {
  applicationId: string;
  candidateId: string;
  districtPrefs: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  submittedAt: string; // ISO string
}

export interface SeatAssignment {
  candidateId: string;
  applicationId: string;
  centreId: string;
  centreName: string;
  districtId: string;
  shiftId: string;
  groundFloor: boolean;
  scribeAssigned: boolean;
  seatNumber: number;
}

export interface AllocationResult {
  assignments: SeatAssignment[];
  unallocated: string[]; // candidateIds that could not fit
}

interface MutableSlot extends CentreShiftSlot {
  usedTotal: number;
  usedGroundFloor: number;
  usedScribe: number;
  nextSeatNumber: number;
}

function compareApplicants(a: ApplicantForAllocation, b: ApplicantForAllocation): number {
  // Accessibility-first prevents general applicants from exhausting ground-floor/scribe seats,
  // while remaining 100% deterministic across repeated runs.
  const aAccess = a.needsGroundFloor || a.needsScribe ? 0 : 1;
  const bAccess = b.needsGroundFloor || b.needsScribe ? 0 : 1;
  if (aAccess !== bAccess) return aAccess - bAccess;

  const tA = new Date(a.submittedAt).getTime();
  const tB = new Date(b.submittedAt).getTime();
  if (tA !== tB) return tA - tB;
  return a.applicationId.localeCompare(b.applicationId);
}

function canFit(slot: MutableSlot, app: ApplicantForAllocation): boolean {
  if (slot.isCancelled) return false;
  if (slot.usedTotal >= slot.totalCapacity) return false;
  if (app.needsGroundFloor && slot.usedGroundFloor >= slot.groundFloorCapacity) return false;
  if (app.needsScribe && slot.usedScribe >= slot.scribeCapacity) return false;
  return true;
}

function assignToSlot(slot: MutableSlot, app: ApplicantForAllocation): SeatAssignment {
  slot.usedTotal += 1;
  if (app.needsGroundFloor) slot.usedGroundFloor += 1;
  if (app.needsScribe) slot.usedScribe += 1;
  const seatNumber = slot.nextSeatNumber;
  slot.nextSeatNumber += 1;
  return {
    candidateId: app.candidateId,
    applicationId: app.applicationId,
    centreId: slot.centreId,
    centreName: slot.centreName,
    districtId: slot.districtId,
    shiftId: slot.shiftId,
    groundFloor: app.needsGroundFloor,
    scribeAssigned: app.needsScribe,
    seatNumber,
  };
}

/**
 * Deterministic seat allocation:
 * - Never exceeds centre/shift capacity, groundFloorCapacity, or scribeCapacity.
 * - Each candidate holds at most 1 seat.
 * - Re-running on identical inputs yields byte-for-byte identical assignments.
 */
export function allocateSeats(
  applicants: ApplicantForAllocation[],
  slots: CentreShiftSlot[],
): AllocationResult {
  // Deduplicate applicants by candidateId deterministically
  const seen = new Set<string>();
  const uniqueApplicants = [...applicants]
    .sort(compareApplicants)
    .filter((a) => {
      if (seen.has(a.candidateId)) return false;
      seen.add(a.candidateId);
      return true;
    });

  const sortedSlots: MutableSlot[] = [...slots]
    .sort((a, b) => a.centreId.localeCompare(b.centreId) || a.shiftId.localeCompare(b.shiftId))
    .map((s) => ({
      ...s,
      usedTotal: 0,
      usedGroundFloor: 0,
      usedScribe: 0,
      nextSeatNumber: 1,
    }));

  const byDistrict = new Map<string, MutableSlot[]>();
  for (const s of sortedSlots) {
    const arr = byDistrict.get(s.districtId) ?? [];
    arr.push(s);
    byDistrict.set(s.districtId, arr);
  }

  const assignments: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const app of uniqueApplicants) {
    let placed: SeatAssignment | null = null;
    // Try preferences 1, 2, 3 in order
    for (const prefDistrict of app.districtPrefs) {
      const candidates = byDistrict.get(prefDistrict) ?? [];
      for (const slot of candidates) {
        if (canFit(slot, app)) {
          placed = assignToSlot(slot, app);
          break;
        }
      }
      if (placed) break;
    }

    // Fallback to any active slot with capacity if all 3 preferred districts are full
    if (!placed) {
      for (const slot of sortedSlots) {
        if (canFit(slot, app)) {
          placed = assignToSlot(slot, app);
          break;
        }
      }
    }

    if (placed) {
      assignments.push(placed);
    } else {
      unallocated.push(app.candidateId);
    }
  }

  return { assignments, unallocated };
}

function findMatchingSlot(
  app: ApplicantForAllocation,
  mutableSlots: MutableSlot[],
  byDistrict: Map<string, MutableSlot[]>,
): SeatAssignment | null {
  for (const prefDistrict of app.districtPrefs) {
    for (const slot of byDistrict.get(prefDistrict) ?? []) {
      if (canFit(slot, app)) {
        return assignToSlot(slot, app);
      }
    }
  }
  for (const slot of mutableSlots) {
    if (canFit(slot, app)) {
      return assignToSlot(slot, app);
    }
  }
  return null;
}

function buildDistrictIndex(mutableSlots: MutableSlot[]): Map<string, MutableSlot[]> {
  const byDistrict = new Map<string, MutableSlot[]>();
  for (const s of mutableSlots) {
    if (s.isCancelled) continue;
    const arr = byDistrict.get(s.districtId) ?? [];
    arr.push(s);
    byDistrict.set(s.districtId, arr);
  }
  return byDistrict;
}

/**
 * Allocates a single new fee-settled applicant into remaining capacity
 * without disturbing any existing seat assignments.
 */
export function allocateSingleApplicant(
  app: ApplicantForAllocation,
  existingAssignments: SeatAssignment[],
  slots: CentreShiftSlot[],
): SeatAssignment | null {
  const mutableSlots: MutableSlot[] = [...slots]
    .sort((a, b) => a.centreId.localeCompare(b.centreId) || a.shiftId.localeCompare(b.shiftId))
    .map((s) => ({
      ...s,
      usedTotal: 0,
      usedGroundFloor: 0,
      usedScribe: 0,
      nextSeatNumber: 1,
    }));

  const slotIndex = new Map<string, MutableSlot>();
  for (const s of mutableSlots) {
    slotIndex.set(`${s.centreId}::${s.shiftId}`, s);
  }
  for (const a of existingAssignments) {
    const slot = slotIndex.get(`${a.centreId}::${a.shiftId}`);
    if (slot) {
      slot.usedTotal += 1;
      if (a.groundFloor) slot.usedGroundFloor += 1;
      if (a.scribeAssigned) slot.usedScribe += 1;
      slot.nextSeatNumber = Math.max(slot.nextSeatNumber, a.seatNumber + 1);
    }
  }

  return findMatchingSlot(app, mutableSlots, buildDistrictIndex(mutableSlots));
}

/**
 * Minimal-disruption reallocation when a centre is cancelled:
 * - Unaffected candidates keep their exact existing centre, shift, and seatNumber.
 * - Only candidates from `cancelledCentreId` are placed into remaining spare seats.
 */
export function reallocateCancelledCentre(
  cancelledCentreId: string,
  existingAssignments: SeatAssignment[],
  applicantsByCandidateId: Map<string, ApplicantForAllocation>,
  slots: CentreShiftSlot[],
): {
  kept: SeatAssignment[];
  reallocated: SeatAssignment[];
  unallocated: string[];
} {
  const kept: SeatAssignment[] = [];
  const displaced: ApplicantForAllocation[] = [];

  const mutableSlots: MutableSlot[] = [...slots]
    .sort((a, b) => a.centreId.localeCompare(b.centreId) || a.shiftId.localeCompare(b.shiftId))
    .map((s) => ({
      ...s,
      isCancelled: s.isCancelled || s.centreId === cancelledCentreId,
      usedTotal: 0,
      usedGroundFloor: 0,
      usedScribe: 0,
      nextSeatNumber: 1,
    }));

  const slotIndex = new Map<string, MutableSlot>();
  for (const s of mutableSlots) {
    slotIndex.set(`${s.centreId}::${s.shiftId}`, s);
  }

  for (const a of existingAssignments) {
    if (a.centreId === cancelledCentreId) {
      const app = applicantsByCandidateId.get(a.candidateId);
      if (app) displaced.push(app);
    } else {
      kept.push(a);
      const slot = slotIndex.get(`${a.centreId}::${a.shiftId}`);
      if (slot) {
        slot.usedTotal += 1;
        if (a.groundFloor) slot.usedGroundFloor += 1;
        if (a.scribeAssigned) slot.usedScribe += 1;
        slot.nextSeatNumber = Math.max(slot.nextSeatNumber, a.seatNumber + 1);
      }
    }
  }

  displaced.sort(compareApplicants);
  const byDistrict = buildDistrictIndex(mutableSlots);

  const reallocated: SeatAssignment[] = [];
  const unallocated: string[] = [];

  for (const app of displaced) {
    const placed = findMatchingSlot(app, mutableSlots, byDistrict);
    if (placed) reallocated.push(placed);
    else unallocated.push(app.candidateId);
  }

  return { kept, reallocated, unallocated };
}
