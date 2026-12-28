ALTER TABLE product_imports ADD COLUMN kind text NOT NULL DEFAULT 'products' CHECK (kind IN ('products', 'reviews'));
CREATE TABLE reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 workspace_id uuid NOT NULL REFERENCES workspaces(id),
 source_id uuid NOT NULL,
 product_id uuid NOT NULL,
 external_id text NOT NULL CHECK (length(trim(external_id)) > 0),
 current_revision integer NOT NULL CHECK (current_revision > 0),
 UNIQUE(workspace_id,id),
 UNIQUE(workspace_id,source_id,external_id),
 FOREIGN KEY(workspace_id,source_id) REFERENCES data_sources(workspace_id,id),
 FOREIGN KEY(workspace_id,product_id) REFERENCES products(workspace_id,id)
);
CREATE TABLE review_revisions (
 workspace_id uuid NOT NULL,
 review_id uuid NOT NULL,
 revision integer NOT NULL CHECK (revision > 0),
 published_at timestamptz NOT NULL,
 rating integer CHECK (rating BETWEEN 1 AND 5),
 body text NOT NULL DEFAULT '',
 pros text NOT NULL DEFAULT '',
 cons text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(workspace_id,review_id,revision),
 FOREIGN KEY(workspace_id,review_id) REFERENCES reviews(workspace_id,id) ON DELETE CASCADE,
 CHECK (rating IS NOT NULL OR length(trim(body)) > 0 OR length(trim(pros)) > 0 OR length(trim(cons)) > 0)
);
ALTER TABLE reviews ADD CONSTRAINT reviews_current_revision_fk FOREIGN KEY(workspace_id,id,current_revision) REFERENCES review_revisions(workspace_id,review_id,revision) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX reviews_workspace_product_idx ON reviews(workspace_id,product_id);
CREATE INDEX review_revisions_workspace_published_idx ON review_revisions(workspace_id,published_at DESC);
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_revisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON reviews USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);
CREATE POLICY workspace_isolation ON review_revisions USING (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id',true),'')::uuid);
