import { posix } from 'node:path';
import type { Extractor, Unit } from '../units.js';

// railway.json and railway-NAME.json: deploy.startCommand, build.dockerfilePath, deploy.healthcheckPath.
export const railway: Extractor = {
  name: 'railway',
  files: path => /^railway(-[\w.-]+)?\.json$/.test(posix.basename(path)),
  units: ({ files }) => files.flatMap(({ path, text }): Unit[] => {
    let config: { build?: { dockerfilePath?: unknown }; deploy?: { startCommand?: unknown; healthcheckPath?: unknown } };
    try { config = JSON.parse(text); } catch { return []; }
    if (!config || typeof config !== 'object' || (!config.build && !config.deploy)) return [];
    const base = posix.basename(path, '.json');
    const name = base === 'railway' ? (posix.dirname(path) === '.' ? 'app' : posix.basename(posix.dirname(path))) : base.slice('railway-'.length);
    const command = typeof config.deploy?.startCommand === 'string' ? config.deploy.startCommand : null;
    const dockerfilePath = typeof config.build?.dockerfilePath === 'string' ? posix.normalize(config.build.dockerfilePath) : null;
    const lines = text.split('\n');
    const line = lines.findIndex(entry => command ? entry.includes('"startCommand"') : dockerfilePath ? entry.includes('"dockerfilePath"') : false) + 1 || 1;
    return [{
      name, rule: 'railway', command, serves: Boolean(config.deploy?.healthcheckPath),
      ...(dockerfilePath ? { dockerfile: { path: dockerfilePath, target: null, context: '.' } } : { cwd: posix.dirname(path) }),
      evidence: [{ path, line, text: lines[line - 1]!.trim() }],
    }];
  }),
};
