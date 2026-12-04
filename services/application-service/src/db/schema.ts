import {
  pgTable,
  text,
  boolean,
  integer,
  timestamp,
  jsonb,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const applications = pgTable('applications', {
  id: text('id').primaryKey(),
  candidateId: text('candidate_id').notNull().unique(),
  name: text('name').notNull(),
  dob: text('dob').notNull(),
  phone: text('phone').notNull(),
  email: text('email').notNull(),
  districtPrefs: jsonb('district_prefs').$type<[string, string, string]>().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  feeWaived: boolean('fee_waived').notNull().default(false),
  feeStatus: text('fee_status').notNull().default('PENDING'), // PENDING | PAID | WAIVED
  photoObjectKey: text('photo_object_key').notNull(),
  photoVersion: integer('photo_version').notNull().default(1),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const paymentOrders = pgTable(
  'payment_orders',
  {
    id: text('id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    purpose: text('purpose').notNull(), // EXAM_FEE | OBJECTION_FEE
    referenceId: text('reference_id').notNull(), // applicationId or objectionId
    amountInr: integer('amount_inr').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    gatewayOrderId: text('gateway_order_id'),
    status: text('status').notNull().default('INITIATED'), // INITIATED | PAID | FAILED | RECONCILING
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('idx_unique_paid_purpose_ref').on(t.purpose, t.referenceId)],
);

export const objections = pgTable(
  'objections',
  {
    id: text('id').primaryKey(),
    candidateId: text('candidate_id').notNull(),
    shiftId: text('shift_id').notNull(),
    questionNumber: integer('question_number').notNull(),
    claimedAnswer: text('claimed_answer').notNull(),
    reason: text('reason').notNull(),
    paymentId: text('payment_id').notNull(),
    paymentStatus: text('payment_status').notNull().default('PAID'),
    resolutionStatus: text('resolution_status').notNull().default('OPEN'), // OPEN | UPHELD | REJECTED
    refundStatus: text('refund_status').notNull().default('NONE'), // NONE | REFUNDED
    refundGatewayId: text('refund_gateway_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('idx_unique_candidate_shift_q').on(t.candidateId, t.shiftId, t.questionNumber),
  ],
);

export const refundLedger = pgTable('refund_ledger', {
  objectionId: text('objection_id').primaryKey(),
  paymentId: text('payment_id').notNull(),
  candidateId: text('candidate_id').notNull(),
  amountInr: integer('amount_inr').notNull(),
  gatewayRefundId: text('gateway_refund_id').notNull(),
  refundedAt: timestamp('refunded_at', { withTimezone: true }).notNull().defaultNow(),
});
