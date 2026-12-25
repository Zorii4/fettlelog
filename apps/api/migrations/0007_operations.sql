ALTER TABLE workspaces ADD COLUMN generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0);

CREATE TABLE operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  queue_job_id uuid NOT NULL UNIQUE,
  generation integer NOT NULL CHECK (generation >= 0),
  kind text NOT NULL CHECK (length(kind) > 0),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'partial', 'failed', 'cancelling', 'cancelled')),
  total integer NOT NULL CHECK (total >= 0),
  succeeded integer NOT NULL DEFAULT 0 CHECK (succeeded >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  delivery_attempt integer NOT NULL DEFAULT -1 CHECK (delivery_attempt >= -1),
  recovery_deadline timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CHECK (succeeded + failed <= total)
);
CREATE UNIQUE INDEX operations_one_active_per_workspace ON operations(workspace_id)
  WHERE state IN ('queued', 'running', 'cancelling');

CREATE TABLE operation_units (
  workspace_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  unit_key text NOT NULL CHECK (length(unit_key) > 0),
  outcome text NOT NULL CHECK (outcome IN ('pending', 'succeeded', 'failed', 'unknown')),
  PRIMARY KEY (workspace_id, operation_id, unit_key),
  FOREIGN KEY (workspace_id, operation_id) REFERENCES operations(workspace_id, id) ON DELETE CASCADE
);
CREATE TABLE operation_unit_attempts (
  workspace_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  unit_key text NOT NULL,
  delivery_attempt integer NOT NULL CHECK (delivery_attempt >= 0),
  state text NOT NULL CHECK (state IN ('reserved', 'started', 'succeeded', 'failed', 'unknown')),
  PRIMARY KEY (workspace_id, operation_id, unit_key, delivery_attempt),
  FOREIGN KEY (workspace_id, operation_id, unit_key)
    REFERENCES operation_units(workspace_id, operation_id, unit_key) ON DELETE CASCADE
);
ALTER TABLE operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_unit_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON operations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY workspace_isolation ON operation_units
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY workspace_isolation ON operation_unit_attempts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- The worker must find operations whose queue rows no longer exist. This
-- narrow, read-only function exposes only queue references, not tenant data.
-- Its owner is the migration role; runtime gets EXECUTE explicitly.
DO $migration$
BEGIN
  EXECUTE format(
    'CREATE FUNCTION %I.active_operation_refs() RETURNS TABLE (workspace_id uuid, operation_id uuid, generation integer, queue_job_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS %L',
    current_schema(),
    format('SELECT workspace_id, id, generation, queue_job_id FROM %I.operations WHERE state IN (''queued'', ''running'', ''cancelling'')', current_schema())
  );
  EXECUTE format('REVOKE ALL ON FUNCTION %I.active_operation_refs() FROM PUBLIC', current_schema());
END
$migration$;
