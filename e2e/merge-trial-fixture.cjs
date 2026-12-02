const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict');
assert.match(fs.readFileSync('tests/helpers/merge-writer-cycle.ts', 'utf8'), /export (?:const|function) mergeTrialRunFixture/);
const pending = [];
for (const file of fs.readdirSync('tests', { recursive: true }).filter(f => f.endsWith('.ts'))) {
 const source = ts.createSourceFile(file, fs.readFileSync('tests/' + file, 'utf8'), 99, true);
 function visit(node) { if (ts.isObjectLiteralExpression(node) && node.getText(source).includes('\n')) { const keys = node.properties.map(p => p.name?.getText(source)); if (['build', 'tests', 'durationMs'].every(k => keys.includes(k)) && !keys.includes('kind')) pending.push(file); } ts.forEachChild(node, visit); }
 visit(source);
}
assert.deepEqual(pending, []);

const files = fs.readdirSync('tests').filter(f => f.endsWith('.test.ts') && fs.readFileSync('tests/' + f, 'utf8').includes('mergeTrialRunFixture')).map(f => 'tests/' + f);
const { status } = require('node:child_process').spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/run-tests.ts', ...files], { stdio: 'inherit' });
process.exitCode = status ?? 1;
