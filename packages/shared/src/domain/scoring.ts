export interface QuestionKey {
  questionNumber: number;
  correctOptions: string[]; // supports single or multiple valid answers
  dropped: boolean;
}

export interface SheetScoreResult {
  rawScore: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
}

/**
 * Scores a 150-question (or N-question) OMR response map against a versioned answer key.
 * - Dropped question: +1 for every candidate
 * - Blank response: 0
 * - Response in correctOptions: +1
 * - Wrong response: -0.25
 */
export function scoreSheet(
  responses: Record<string, string>,
  key: QuestionKey[],
): SheetScoreResult {
  let rawScore = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;

  for (const q of key) {
    const ans = (responses[String(q.questionNumber)] ?? '').trim().toUpperCase();
    if (q.dropped) {
      rawScore += 1;
      correctCount += 1;
      continue;
    }
    if (!ans) {
      blankCount += 1;
      continue;
    }
    const validSet = new Set(q.correctOptions.map((o) => o.trim().toUpperCase()));
    if (validSet.has(ans)) {
      rawScore += 1;
      correctCount += 1;
    } else {
      rawScore -= 0.25;
      wrongCount += 1;
    }
  }

  return {
    rawScore: Math.round(rawScore * 100) / 100,
    correctCount,
    wrongCount,
    blankCount,
  };
}

/**
 * Generates human-readable explanations for why a candidate's marks changed
 * between a provisional key and a revised key (Scenario 10 & Helpdesk requirement).
 */
export function explainScoreDiff(
  responses: Record<string, string>,
  prevKey: QuestionKey[],
  nextKey: QuestionKey[],
): string[] {
  const prevMap = new Map(prevKey.map((q) => [q.questionNumber, q]));
  const diffs: string[] = [];

  for (const nextQ of nextKey) {
    const prevQ = prevMap.get(nextQ.questionNumber);
    if (!prevQ) continue;
    const ans = (responses[String(nextQ.questionNumber)] ?? '').trim().toUpperCase();
    const prevScore = scoreOne(ans, prevQ);
    const nextScore = scoreOne(ans, nextQ);
    if (prevScore !== nextScore) {
      const delta = nextScore - prevScore;
      const sign = delta > 0 ? `+${delta}` : `${delta}`;
      if (nextQ.dropped && !prevQ.dropped) {
        diffs.push(`Q${nextQ.questionNumber}: Question dropped (+1 to all, change ${sign})`);
      } else {
        diffs.push(
          `Q${nextQ.questionNumber}: Key revised from [${prevQ.correctOptions.join(',')}] to [${nextQ.correctOptions.join(',')}]; your answer '${ans || 'BLANK'}' changed by ${sign}`,
        );
      }
    }
  }
  return diffs;
}

function scoreOne(ans: string, q: QuestionKey): number {
  if (q.dropped) return 1;
  if (!ans) return 0;
  return q.correctOptions.map((o) => o.trim().toUpperCase()).includes(ans) ? 1 : -0.25;
}

export interface RawScoreEntry {
  candidateId: string;
  shiftId: string;
  rawScore: number;
  wrongCount: number;
  dob: string;
}

export interface NormalisedOutput {
  overallMean: number;
  overallStdDev: number;
  shiftStats: Record<string, { mean: number; stdDev: number; count: number }>;
  results: Array<RawScoreEntry & { normalisedScore: number }>;
}

function mean(vals: number[]): number {
  if (vals.length === 0) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function stdDev(vals: number[], avg: number): number {
  if (vals.length === 0) return 0;
  const variance = vals.reduce((sum, v) => sum + Math.pow(v - avg, 2), 0) / vals.length;
  return Math.sqrt(variance);
}

/**
 * Normalises marks across shifts using:
 * normalised = (raw - shiftMean) / shiftStdDev * overallStdDev + overallMean
 * rounded to 2 decimal places.
 */
export function normaliseScores(entries: RawScoreEntry[]): NormalisedOutput {
  if (entries.length === 0) {
    return { overallMean: 0, overallStdDev: 0, shiftStats: {}, results: [] };
  }

  const allRaw = entries.map((e) => e.rawScore);
  const overallMean = mean(allRaw);
  const overallStdDev = stdDev(allRaw, overallMean);

  const byShift = new Map<string, number[]>();
  for (const e of entries) {
    const arr = byShift.get(e.shiftId) ?? [];
    arr.push(e.rawScore);
    byShift.set(e.shiftId, arr);
  }

  const shiftStats: Record<string, { mean: number; stdDev: number; count: number }> = {};
  for (const [shiftId, vals] of byShift.entries()) {
    const m = mean(vals);
    const sd = stdDev(vals, m);
    shiftStats[shiftId] = { mean: m, stdDev: sd, count: vals.length };
  }

  const results = entries.map((e) => {
    const st = shiftStats[e.shiftId];
    let norm = overallMean;
    if (st && st.stdDev > 1e-9 && overallStdDev > 1e-9) {
      norm = ((e.rawScore - st.mean) / st.stdDev) * overallStdDev + overallMean;
    } else if (st && st.stdDev <= 1e-9) {
      norm = overallMean;
    } else {
      norm = e.rawScore;
    }
    return {
      ...e,
      normalisedScore: Math.round(norm * 100) / 100,
    };
  });

  return {
    overallMean: Math.round(overallMean * 10000) / 10000,
    overallStdDev: Math.round(overallStdDev * 10000) / 10000,
    shiftStats,
    results,
  };
}

/**
 * Ranks merit list by:
 * 1. Normalised marks DESC
 * 2. Fewer wrong answers ASC
 * 3. Earlier date of birth ASC
 * 4. candidateId ASC (deterministic final tiebreaker)
 */
export function rankMeritList<
  T extends { candidateId: string; normalisedScore: number; wrongCount: number; dob: string },
>(candidates: T[]): Array<T & { rank: number }> {
  const sorted = [...candidates].sort((a, b) => {
    if (b.normalisedScore !== a.normalisedScore) {
      return b.normalisedScore - a.normalisedScore;
    }
    if (a.wrongCount !== b.wrongCount) {
      return a.wrongCount - b.wrongCount;
    }
    const dobCmp = a.dob.localeCompare(b.dob);
    if (dobCmp !== 0) return dobCmp;
    return a.candidateId.localeCompare(b.candidateId);
  });

  return sorted.map((c, idx) => ({ ...c, rank: idx + 1 }));
}
