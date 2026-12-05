import { z } from 'zod';
import { demand } from '../../model.js';
import { defineRoutes, parseJson } from '../routes.js';

const overlaySchema = z.object({
  work: z.string().min(1).max(80), key: z.string().min(1).max(80), host: z.string().min(1).max(200),
  paths: z.array(z.string().max(1000)).max(500), components: z.array(z.object({ id: z.string().min(1).max(200), name: z.string().min(1).max(300) }).strict()).max(200),
}).strict();
const postSchema = z.object({ repository: z.string().min(1).max(200), host: z.string().min(1).max(200), overlays: z.array(overlaySchema).max(500) }).strict();
type Overlay = z.infer<typeof overlaySchema> & { at: string };

/**
 * GY-4976: where each in-flight item stands on the architecture map. The loop posts the paths the
 * live attempt worktrees on its host changed, with the components they fall in; an item whose
 * worktree no loop reads, or that changed nothing yet, waits in the lobby with the reason.
 */
export const architectureOverlayRoutes = defineRoutes('architecture-overlays', [
  {
    method: 'POST', path: '/api/architecture/overlays',
    async handle(context) {
      const { actor, services } = context;
      demand(actor.role === 'coordinator' || actor.role === 'admin', 'Overlays are posted by the loop (a coordinator identity)', 403);
      const body = postSchema.parse(await parseJson(context, 4_000_000));
      const at = new Date().toISOString();
      await services.engine.store.transaction(async db => {
        await db.query(`DELETE FROM loop_state WHERE scope='architecture' AND kind='overlay' AND data->>'host' = $1`, [body.host]);
        for (const overlay of body.overlays) await db.query(`INSERT INTO loop_state(scope,kind,id,data) VALUES('architecture','overlay',$1,$2)
          ON CONFLICT(scope,kind,id) DO UPDATE SET data=EXCLUDED.data`, [overlay.work, JSON.stringify({ ...overlay, at })]);
      }, { coordinationLock: false });
      return { recorded: body.overlays.length };
    },
  },
  {
    method: 'GET', path: '/api/architecture/overlays',
    async handle({ services, operatorVisible }) {
      const now = Date.now();
      const rows = (await services.engine.store.pool.query(`SELECT data FROM loop_state WHERE scope='architecture' AND kind='overlay'`)).rows.map(row => row.data as Overlay);
      const byWork = new Map(rows.map(row => [row.work, row]));
      const live = operatorVisible(await services.engine.store.fleet()).filter(item => item.stage !== 'done' && item.lease && Date.parse(item.lease.expiresAt) > now);
      return {
        repository: services.repository,
        items: live.map(item => {
          const overlay = byWork.get(item.id), space = item.workspaces?.find(entry => entry.epoch === item.lease!.epoch);
          const lobby = overlay?.components.length ? null
            : overlay?.paths.length ? 'Its changes touch no mapped component yet'
            : overlay ? 'Its worktree has no changes yet'
            : space ? `No files observed: its worktree is on ${space.host}, which no loop reads`
            : 'No files observed: it has not registered a worktree yet';
          return { key: item.key, title: item.title, host: overlay?.host ?? space?.host ?? null, components: overlay?.components ?? [], paths: overlay?.paths ?? [], observedAt: overlay?.at ?? null, lobby };
        }),
      };
    },
  },
]);
