import { appendOnly, defineTable } from '../tables.js';

/** Versioned E2E test-case definitions. */
const scenarios = defineTable({
  name: 'scenarios', orderBy: 'id,revision',
  ddl: `CREATE TABLE IF NOT EXISTS scenarios (id text NOT NULL, revision int NOT NULL, document jsonb NOT NULL, PRIMARY KEY(id,revision));
${appendOnly('scenarios')}`,
});

/**
 * Each trusted run of a test case (GY-162), bound to its commit and its lane's run identity.
 * `run_key` makes a retried publish of the same run the same row; see src/model/test-cases.ts.
 */
const scenarioRuns = defineTable({
  name: 'scenario_runs', orderBy: 'seq', serial: 'seq',
  ddl: `CREATE TABLE IF NOT EXISTS scenario_runs (seq bigserial PRIMARY KEY, scenario text NOT NULL, run_key text NOT NULL UNIQUE, document jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS scenario_runs_scenario ON scenario_runs(scenario, seq DESC);
${appendOnly('scenario_runs')}`,
});

/**
 * GY-4732: PNG screenshots captured during completed E2E test runs, served at
 * GET /api/tests/runs/:runId/screenshots/:name and kept for the screenshot retention window.
 */
const testRunScreenshots = defineTable({
  name: 'test_run_screenshots', orderBy: 'run_id,name',
  ddl: `CREATE TABLE IF NOT EXISTS test_run_screenshots (
  run_id text NOT NULL, name text NOT NULL, bytes bytea NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, name)
);`,
});

export const scenarioTables = [scenarios, scenarioRuns, testRunScreenshots];
