import { defineTable } from '../tables.js';

/**
 * GY-4975: architecture graphs keyed by repository and immutable revision. A row holds the extracted
 * document, or names (same_as) the revision whose document it shares when nothing it maps changed.
 */
export const architectureGraphs = defineTable({
  name: 'architecture_graphs', orderBy: 'repository, revision',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_graphs (
    repository text NOT NULL, revision text NOT NULL, document jsonb, same_as text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, revision), CHECK ((document IS NULL) <> (same_as IS NULL))
  );`,
});

/** Each component id a repository's graphs have used, with its path roots and the layout anchor it keeps across revisions. */
export const architectureComponents = defineTable({
  name: 'architecture_components', orderBy: 'repository, id',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_components (
    repository text NOT NULL, id text NOT NULL, name text NOT NULL, roots jsonb NOT NULL, anchor jsonb,
    first_revision text NOT NULL, last_revision text NOT NULL,
    PRIMARY KEY (repository, id)
  );`,
});

/** A ruling on an inferred link: confirmed or denied, by whom, with the reason. */
export const architectureRulings = defineTable({
  name: 'architecture_rulings', orderBy: 'repository, from_id, to_id, kind',
  ddl: `CREATE TABLE IF NOT EXISTS architecture_rulings (
    repository text NOT NULL, from_id text NOT NULL, to_id text NOT NULL, kind text NOT NULL,
    ruling text NOT NULL CHECK (ruling IN ('confirmed', 'denied')), reason text, by_principal text NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository, from_id, to_id, kind)
  );`,
});

export const architectureTables = [architectureGraphs, architectureComponents, architectureRulings];
