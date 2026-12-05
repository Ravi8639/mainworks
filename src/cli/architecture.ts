import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineCommands } from './registry.js';

export const architectureCommands = defineCommands([{
  name: 'architecture',
  help: [
    '  architecture [--repo DIR] [--rev REV] [--previous FILE] [--cache DIR] [--out FILE]',
    '                                Map a revision into components and evidence-backed links (JSON)',
  ],
  readsConnection: () => false,
  async run(context) {
    const { values } = parseArgs({
      args: context.rest,
      options: { repo: { type: 'string' }, rev: { type: 'string' }, previous: { type: 'string' }, cache: { type: 'string' }, out: { type: 'string' } },
      allowPositionals: false,
    });
    const { extractArchitecture } = await import('../architecture/extract.js');
    const document = await extractArchitecture({
      repo: resolve(values.repo ?? '.'), revision: values.rev ?? 'HEAD',
      previous: values.previous ? JSON.parse(await readFile(values.previous, 'utf8')) : null,
      ...(values.cache ? { cacheDir: resolve(values.cache) } : {}),
    });
    const json = `${JSON.stringify(document, null, 2)}\n`;
    if (!values.out) { process.stdout.write(json); return; }
    await writeFile(values.out, json);
    console.log(`${document.components.length} components, ${document.edges.length} edges at ${document.revision.slice(0, 12)}${document.warnings.length ? `; ${document.warnings.length} warnings` : ''}: ${values.out}`);
  },
}]);
