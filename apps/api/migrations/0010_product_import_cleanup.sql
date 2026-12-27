-- Runtime can request a bounded cleanup without reading other workspaces.
DO $migration$
BEGIN
  EXECUTE format(
    'CREATE FUNCTION %I.cleanup_product_import_staging() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS %L',
    current_schema(),
    format($body$
      UPDATE %I.product_imports i
      SET state = 'failed', rows = '[]'::jsonb, errors = '[]'::jsonb, baseline = '{}'::jsonb
      WHERE i.state = 'preview' AND i.expires_at < now();
      UPDATE %I.product_imports i
      SET state = 'failed', rows = '[]'::jsonb, baseline = '{}'::jsonb
      WHERE i.state = 'queued' AND EXISTS (
        SELECT 1 FROM %I.operations o
        WHERE o.workspace_id = i.workspace_id AND o.id = i.operation_id
          AND o.state IN ('failed', 'cancelled')
      );
    $body$, current_schema(), current_schema(), current_schema())
  );
  EXECUTE format('REVOKE ALL ON FUNCTION %I.cleanup_product_import_staging() FROM PUBLIC', current_schema());
END
$migration$;
