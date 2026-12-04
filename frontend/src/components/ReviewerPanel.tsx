import React, { useState } from 'react';
import { apiFetch, StatusBadge, type AuthState } from '../types';

interface ReviewerPanelProps {
  auth: AuthState | null;
  reviewQueue: Array<Record<string, any>>;
  reviewAlerts: Array<Record<string, any>>;
  objections: Array<Record<string, any>>;
  onRefresh: () => Promise<void>;
  showSuccess: (title: string, msg: string, detail?: string) => void;
  showError: (title: string, err: unknown) => void;
}

export function ReviewerPanel({
  auth,
  reviewQueue,
  reviewAlerts,
  objections,
  onRefresh,
  showSuccess,
  showError,
}: ReviewerPanelProps) {
  // Per-sheet dynamic OMR editor state
  const [sheetEdits, setSheetEdits] = useState<Record<string, Record<string, string>>>({});

  function getSheetAnswers(sheetId: string): Record<string, string> {
    return (
      sheetEdits[sheetId] ?? {
        '1': 'A',
        '2': 'A',
        '3': 'A',
        '4': 'A',
        '5': 'A',
        '6': 'B',
        '7': 'C',
        '8': 'D',
        '9': 'A',
        '10': 'B',
      }
    );
  }

  function setSheetAnswer(sheetId: string, qNum: string, val: string) {
    setSheetEdits((prev) => ({
      ...prev,
      [sheetId]: { ...getSheetAnswers(sheetId), [qNum]: val },
    }));
  }

  return (
    <section className="stack">
      <div className="card">
        <div className="card-title">
          <span>Unreadable / Flagged Answer Sheets ({reviewQueue.length})</span>
          <button className="btn" onClick={() => void onRefresh()}>
            Refresh Queue
          </button>
        </div>

        <div className="stack">
          {reviewQueue.map((s) => {
            const answers = getSheetAnswers(s.sheet_id);
            return (
              <div key={String(s.sheet_id)} className="kpi-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                  <div>
                    <strong>{s.sheet_id}</strong> · Candidate: <strong>{s.candidate_id}</strong> · {s.shift_id} · Centre {s.centre_id}{' '}
                    <StatusBadge value={s.status} />
                    <div style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>
                      {s.error_reason} · S3 Key: <code>{s.sheet_object_key}</code>
                    </div>
                  </div>
                </div>

                {s.status === 'NEEDS_REVIEW' && (
                  <>
                    <div className="table-wrap" style={{ marginBottom: 10 }}>
                      <table>
                        <thead>
                          <tr>
                            {Array.from({ length: 10 }, (_, i) => (
                              <th key={i + 1}>Q{i + 1}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            {Array.from({ length: 10 }, (_, i) => {
                              const q = String(i + 1);
                              return (
                                <td key={q}>
                                  <select
                                    value={answers[q] ?? ''}
                                    onChange={(e) => setSheetAnswer(s.sheet_id, q, e.target.value)}
                                    style={{ minHeight: 32, padding: '2px 6px', minWidth: 58 }}
                                  >
                                    <option value="">Blank</option>
                                    <option value="A">A</option>
                                    <option value="B">B</option>
                                    <option value="C">C</option>
                                    <option value="D">D</option>
                                  </select>
                                </td>
                              );
                            })}
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <button
                      className="btn btn-primary"
                      onClick={async () => {
                        try {
                          const res = await apiFetch<{ autoEnqueuedKeyVersion?: number | null }>(
                            `/api/reviews/${s.sheet_id}/resolve`,
                            {
                              method: 'POST',
                              body: JSON.stringify({ responses: answers }),
                            },
                            auth?.token,
                          );
                          await onRefresh();
                          showSuccess(
                            'Sheet Verified & Resolved',
                            `Sheet ${s.sheet_id} saved with verified OMR answers.`,
                            res.autoEnqueuedKeyVersion
                              ? `Automatically queued for scoring against key v${res.autoEnqueuedKeyVersion}.`
                              : 'Ready for next scoring run.',
                          );
                        } catch (e) {
                          showError('Sheet Resolution Failed', e);
                        }
                      }}
                    >
                      Verify & Submit OMR Answers
                    </button>
                  </>
                )}
              </div>
            );
          })}
          {reviewQueue.length === 0 && (
            <div style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>
              No unreadable, corrupt, or absent-flagged sheets in the queue.
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <h3 className="card-title">Answer Key Objections ({objections.length})</h3>
        <div className="stack">
          {objections.map((o) => (
            <div key={String(o.id)} className="list-item">
              <div>
                <strong>{o.id}</strong> · {o.candidate_id} · {o.shift_id} · Q{o.question_number} (Claimed: <strong>{o.claimed_answer}</strong>){' '}
                <StatusBadge value={o.resolution_status} /> <StatusBadge value={o.refund_status} />
                <div style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>Reason: {o.reason}</div>
              </div>
              {o.resolution_status === 'OPEN' && (
                <div className="btn-row">
                  <button
                    className="btn btn-success"
                    onClick={async () => {
                      try {
                        await apiFetch(
                          `/api/objections/${o.id}/resolve`,
                          {
                            method: 'POST',
                            body: JSON.stringify({
                              candidateId: o.candidate_id,
                              shiftId: o.shift_id,
                              questionNumber: Number(o.question_number),
                              status: 'UPHELD',
                              paymentId: o.payment_id,
                              amountInr: 100,
                            }),
                          },
                          auth?.token,
                        );
                        await onRefresh();
                        showSuccess('Objection Upheld & ₹100 Refunded', `Objection ${o.id} upheld; single ₹100 refund triggered.`);
                      } catch (e) {
                        showError('Resolve Failed', e);
                      }
                    }}
                  >
                    Uphold (Refund ₹100)
                  </button>
                  <button
                    className="btn btn-danger"
                    onClick={async () => {
                      try {
                        await apiFetch(
                          `/api/objections/${o.id}/resolve`,
                          {
                            method: 'POST',
                            body: JSON.stringify({
                              candidateId: o.candidate_id,
                              shiftId: o.shift_id,
                              questionNumber: Number(o.question_number),
                              status: 'REJECTED',
                              paymentId: o.payment_id,
                              amountInr: 100,
                            }),
                          },
                          auth?.token,
                        );
                        await onRefresh();
                        showSuccess('Objection Rejected', `Objection ${o.id} marked REJECTED (no refund).`);
                      } catch (e) {
                        showError('Reject Failed', e);
                      }
                    }}
                  >
                    Reject
                  </button>
                </div>
              )}
            </div>
          ))}
          {objections.length === 0 && (
            <div style={{ color: 'var(--muted)', fontSize: '0.9rem' }}>No objections filed yet.</div>
          )}
        </div>
      </div>

      {reviewAlerts.length > 0 && (
        <div className="card">
          <h3 className="card-title">Corrupt Sheet Operator Alerts ({reviewAlerts.length})</h3>
          <div className="stack">
            {reviewAlerts.map((a) => (
              <div key={a.id} className="list-item">
                <span>
                  <StatusBadge value={a.alert_type} /> <strong>{a.sheet_id}</strong> — {a.message}
                </span>
                <span style={{ fontSize: '0.78rem', color: 'var(--muted)' }}>{a.created_at}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
