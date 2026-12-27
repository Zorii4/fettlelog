ALTER TABLE product_imports DROP CONSTRAINT product_imports_workspace_id_operation_id_fkey;
ALTER TABLE product_imports ADD CONSTRAINT product_imports_workspace_id_operation_id_fkey FOREIGN KEY (workspace_id, operation_id) REFERENCES operations(workspace_id, id) ON DELETE SET NULL (operation_id);
