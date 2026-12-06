import { z } from 'zod';

export interface EventEnvelope<TPayload = unknown> {
  eventId: string;
  eventType: string;
  version: number;
  occurredAt: string;
  correlationId: string;
  producer: string;
  payload: TPayload;
}

export const EventEnvelopeSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.string().min(1),
  correlationId: z.string().min(1),
  producer: z.string().min(1),
  payload: z.unknown(),
});

// --- Event Payloads ---

export interface ApplicationSubmittedPayload {
  applicationId: string;
  candidateId: string;
  name: string;
  dob: string; // YYYY-MM-DD
  phone?: string;
  email?: string;
  districtPrefs: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  feeWaived: boolean;
  photoObjectKey: string;
  submittedAt: string;
}

export interface PhotoUpdatedPayload {
  applicationId: string;
  candidateId: string;
  photoObjectKey: string;
  photoVersion: number;
  updatedAt: string;
}

export interface FeePaidPayload {
  applicationId: string;
  candidateId: string;
  paymentId: string;
  amountInr: number;
  paidAt: string;
}

export interface ObjectionFiledPayload {
  objectionId: string;
  candidateId: string;
  shiftId: string;
  questionNumber: number;
  claimedAnswer: string;
  reason: string;
  paymentId: string;
  amountInr: number;
}

export interface ObjectionResolvedPayload {
  objectionId: string;
  candidateId: string;
  shiftId: string;
  questionNumber: number;
  status: 'UPHELD' | 'REJECTED';
  paymentId: string;
  amountInr: number;
  resolvedAt: string;
}

export interface SeatAssignedPayload {
  allocationRunId: string;
  candidateId: string;
  applicationId: string;
  rollNumber: string;
  centreId: string;
  centreName: string;
  districtId: string;
  shiftId: string;
  groundFloor: boolean;
  scribeAssigned: boolean;
  seatNumber: number;
  allocationVersion: number;
  isReallocation: boolean;
  previousCardVersion?: number;
}

export interface AdmitCardGeneratedPayload {
  candidateId: string;
  rollNumber: string;
  cardVersion: number;
  centreId: string;
  centreName: string;
  shiftId: string;
  pdfObjectKey: string;
  qrToken: string;
  status: 'VALID';
  generatedAt: string;
}

export interface AdmitCardInvalidatedPayload {
  candidateId: string;
  rollNumber: string;
  cardVersion: number;
  reason: string;
  invalidatedAt: string;
}

// Scenario 17: Event shape evolution (v1 vs v2)
export const ScoringCompletedV1Schema = z.object({
  sheetId: z.string(),
  candidateId: z.string(),
  shiftId: z.string(),
  sheetObjectKey: z.string(),
  keyVersion: z.number().int(),
  rawScore: z.number(),
  correctCount: z.number().int(),
  wrongCount: z.number().int(),
  blankCount: z.number().int(),
});

export const ScoringCompletedV2Schema = ScoringCompletedV1Schema.extend({
  scoringRunId: z.string(),
  answerBreakdownHash: z.string().optional(),
  schemaTag: z.literal('v2').optional(),
});

export type ScoringCompletedV1 = z.infer<typeof ScoringCompletedV1Schema>;
export type ScoringCompletedV2 = z.infer<typeof ScoringCompletedV2Schema>;

/**
 * Upcasts v1 or v2 `scoring.completed` events to a unified v2 representation
 * so consumers on old and new event versions coexist seamlessly (Scenario 17).
 */
export function upcastScoringCompleted(envelope: EventEnvelope<unknown>): ScoringCompletedV2 {
  if (envelope.version >= 2) {
    return ScoringCompletedV2Schema.parse(envelope.payload);
  }
  const v1 = ScoringCompletedV1Schema.parse(envelope.payload);
  return {
    ...v1,
    scoringRunId: `legacy-v1-${v1.keyVersion}`,
    schemaTag: 'v2',
  };
}

export interface NormalisationComputedPayload {
  normalisationVersion: number;
  keyVersion: number;
  revisionNumber: number;
  reason: string;
  overallMean: number;
  overallStdDev: number;
  shiftStats: Record<string, { mean: number; stdDev: number; count: number }>;
  batchIndex?: number;
  totalBatches?: number;
  totalCandidates?: number;
  scores: Array<{
    candidateId: string;
    shiftId: string;
    sheetId: string;
    sheetObjectKey: string;
    keyVersion: number;
    rawScore: number;
    normalisedScore: number;
    correctCount: number;
    wrongCount: number;
    blankCount: number;
    dob: string;
    marksDiff?: string[];
  }>;
}

export interface ResultPublishedPayload {
  publicationId: string;
  revisionNumber: number;
  reason: string;
  keyVersion: number;
  normalisationVersion: number;
  publishedAt: string;
}

export type NotificationChannel = 'SMS' | 'WHATSAPP' | 'EMAIL';

export interface NotificationRequestedPayload {
  candidateId: string;
  eventType:
    | 'FEE_PAID'
    | 'ADMIT_CARD_READY'
    | 'ADMIT_CARD_REISSUED'
    | 'RESULT_PUBLISHED'
    | 'RESULT_REVISED'
    | 'CUSTOM_SMS';
  revision: number;
  title: string;
  message: string;
  phone?: string;
  whatsapp?: string;
  email?: string;
  channels?: NotificationChannel[];
  pdfObjectKey?: string;
  meta?: Record<string, unknown>;
}

export const EXCHANGE_EVENTS = 'pariksha.events';
export const EXCHANGE_DLX = 'pariksha.dlx';
export const EXCHANGE_RETRY = 'pariksha.retry';

export const QUEUES = {
  ALLOCATION_JOBS: 'q.allocation.jobs',
  ADMIT_CARD_GEN: 'q.admit_card.generation', // priority queue (x-max-priority: 10)
  SCAN_INGESTION: 'q.scan.ingestion',
  SCORING_JOBS: 'q.scoring.jobs',
  RESULTS_PROJECTION: 'q.results.projection',
  NOTIFICATION_DISPATCH: 'q.notification.dispatch',
  ADMIT_REISSUE_TRIGGER: 'q.allocation.triggers',
  PAYMENT_EVENTS: 'q.payment.events',
  DLQ_PARKING: 'q.dlq.parking',
} as const;
