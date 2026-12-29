-- Plans staged by older code may already contain rounded numbers or null.
-- Retire them before allowing either old or new workers to pick them up.
ALTER TABLE product_imports ADD COLUMN attributes_number_contract smallint;
UPDATE product_imports SET state='failed',rows='[]'::jsonb,baseline='{}'::jsonb,attributes_number_contract=0
  WHERE kind='products' AND state IN ('preview','queued');
ALTER TABLE product_imports ADD CONSTRAINT product_import_number_contract_check
  CHECK (kind <> 'products' OR state NOT IN ('preview','queued') OR attributes_number_contract IS NOT DISTINCT FROM 1);
