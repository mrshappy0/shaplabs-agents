/**
 * The default Predictor and Ledger: both are the HomeData learner, for one use case.
 */
import { learner as defaultLearner, LearnerNotReady, type Learner } from '../integrations/homedata/learner';
import { isoInZone } from './time';
import type { Ledger, Predictor } from './types';

export function learnerPredictor(useCase: string, client: Learner = defaultLearner): Predictor {
  return {
    async predict(date) {
      try {
        const res = await client.windows(useCase, date);
        return {
          model: res.model,
          windows: res.windows.map((w) => ({ start: new Date(w.start), end: new Date(w.end), probability: w.probability })),
        };
      } catch (err) {
        if (err instanceof LearnerNotReady) return null;
        throw err;
      }
    },
  };
}

/** `timeZone`: plans are sent in local time with the zone's offset, as the learner expects. */
export function learnerLedger(useCase: string, timeZone: string, client: Learner = defaultLearner): Ledger {
  return {
    async savePlan(date, plan) {
      await client.savePlan(useCase, date, {
        mode: plan.mode,
        model: plan.model,
        windows: plan.windows.map((w) => ({ start: isoInZone(timeZone, w.start), end: isoInZone(timeZone, w.end), probability: w.probability })),
      });
    },
    async score(date) {
      try {
        return await client.score(useCase, date);
      } catch (err) {
        if (err instanceof LearnerNotReady) return null;
        throw err;
      }
    },
    scores: (from, to) => client.scores(useCase, from, to),
  };
}
