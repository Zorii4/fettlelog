ALTER TABLE owners ADD CONSTRAINT owners_id_workspace_id_key UNIQUE (id, workspace_id);
ALTER TABLE sessions ADD CONSTRAINT sessions_owner_workspace_fk
  FOREIGN KEY (owner_id, workspace_id) REFERENCES owners (id, workspace_id);
