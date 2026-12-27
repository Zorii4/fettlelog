ALTER TABLE products ADD COLUMN sku text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN category text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN brand text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN description text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN image_url text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN attributes jsonb;
ALTER TABLE data_sources ADD COLUMN kind text;
CREATE UNIQUE INDEX data_sources_workspace_kind_key ON data_sources(workspace_id, kind) WHERE kind IS NOT NULL;
CREATE TABLE product_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 filename text NOT NULL, state text NOT NULL CHECK (state IN ('preview','queued','completed','partial','failed')),
 rows jsonb NOT NULL, errors jsonb NOT NULL, counts jsonb NOT NULL, baseline jsonb NOT NULL,
 operation_id uuid, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
 UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,operation_id) REFERENCES operations(workspace_id,id));
ALTER TABLE product_imports ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON product_imports USING (workspace_id = nullif(current_setting('app.workspace_id', true),'')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true),'')::uuid);
