// Concern: GY-5267 — `POST /api/work/:id/qa-walk`: the loop's coordinator records on the item of a defect
// that the QA walk saw it on the live dashboard after a deploy: the deploy's sha, and the screenshot,
// kept with the item (the screenshot route serves it; the item's page shows it under Live check).
import type pg from 'pg';
import { z } from 'zod';
import { once } from '../store/mutations.js';
import { save } from '../store.js';
import { decisionWork } from '../store/decision-read.js';
import { demand, type Principal } from '../model.js';
import { qaFaultKey, qaSighting, qaSymptoms } from '../model/qa-walk.js';
import { productScreenshotBytesMax, productScreenshotBodyLimit, screenshotUpload } from './review-verdict.js';
import type { Services } from './routes.js';

/** One screenshot at its largest, base64, with room for the rest of the body. */
export const qaWalkBodyLimit = productScreenshotBodyLimit;
const qaWalkBodySchema = z.object({
  route: z.string().regex(/^[a-z-]+$/), symptom: z.enum(qaSymptoms), sha: z.string().regex(/^[0-9a-f]{40}$/),
  screenshot: screenshotUpload.extend({ name: z.string().regex(/^qa-[a-z-]+-\d+\.png$/) }),
}).strict();

export async function recordQaWalk(services: Services, actor: Principal, id: string, body: unknown, key: string) {
  demand(actor.role === 'coordinator', 'Only the loop\'s coordinator records a QA walk sighting', 403);
  const data = qaWalkBodySchema.parse(body);
  demand(key && key.length <= 200, 'An Idempotency-Key is required', 400);
  return services.engine.store.transaction(async (db: pg.PoolClient, now: Date) => once(db, actor, key, { id, data: { ...data, screenshot: data.screenshot.name } }, async () => {
    const work = (await decisionWork(db, [id])).find(item => item.id === id || item.key === id);
    demand(work, 'Work item not found', 404);
    demand(work!.faultKey === qaFaultKey(data), `${work!.key} is not the live-dashboard item of the ${data.route} ${data.symptom} defect`, 409);
    const bytes = Buffer.from(data.screenshot.bytes, 'base64');
    demand(bytes.length > 0 && bytes.length <= productScreenshotBytesMax, `Screenshot ${data.screenshot.name} must be at most ${productScreenshotBytesMax} bytes`, 400);
    await db.query('INSERT INTO product_review_screenshots(work_id,name,media_type,bytes) VALUES($1,$2,$3,$4) ON CONFLICT (work_id,name) DO UPDATE SET media_type=EXCLUDED.media_type, bytes=EXCLUDED.bytes', [work!.id, data.screenshot.name, data.screenshot.mediaType, bytes]);
    work!.qaWalk = qaSighting(data, data.sha, now.toISOString(), data.screenshot.name, work!.qaWalk);
    await save(db, work!, actor.id, 'qa-walk.recorded', now, { route: data.route, symptom: data.symptom, sha: data.sha });
    return { recorded: true, key: work!.key, shas: work!.qaWalk.shas };
  }), { itemLock: id });
}
