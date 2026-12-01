import { productionComposition } from "./production.js";

/**
 * EventBridge retention handler. It deliberately invokes only the bounded
 * completed-practice cleanup operation; expired exams remain lazy-finalized by
 * authenticated owner API requests.
 */
export async function practiceRetentionHandler(): Promise<{ deleted: number }> {
  const composition = await productionComposition();
  return { deleted: await composition.cleanupExpiredPracticeResults() };
}
