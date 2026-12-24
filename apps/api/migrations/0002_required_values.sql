ALTER TABLE owners ADD CONSTRAINT owners_password_hash_nonempty CHECK (length(password_hash) > 0);
ALTER TABLE products ADD CONSTRAINT products_name_nonempty CHECK (length(trim(name)) > 0);
ALTER TABLE data_sources ADD CONSTRAINT data_sources_name_nonempty CHECK (length(trim(name)) > 0);
ALTER TABLE product_listings ADD CONSTRAINT product_listings_external_id_nonempty CHECK (length(trim(external_id)) > 0);
