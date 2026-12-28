-- Existing rows have lost whether the source had a time component. Do not guess.
ALTER TABLE review_revisions ADD COLUMN publication_kind text NOT NULL DEFAULT 'unknown'
  CHECK (publication_kind IN ('unknown', 'date', 'datetime'));
ALTER TABLE review_revisions ADD COLUMN publication_date date;
ALTER TABLE review_revisions ADD CONSTRAINT review_publication_date_kind_check
  CHECK ((publication_kind = 'date') = (publication_date IS NOT NULL));

-- ECMAScript String.trim whitespace, used only to decide whether text is meaningful.
CREATE FUNCTION review_has_text(body text, pros text, cons text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
 SELECT length(translate(body || pros || cons,
   chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||
   chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||
   chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||chr(8239)||
   chr(8287)||chr(12288)||chr(65279), '')) > 0
$$;
-- Existing data is retained; all subsequent writes must use the same criterion.
ALTER TABLE review_revisions ADD CONSTRAINT review_content_present_check
  CHECK (rating IS NOT NULL OR review_has_text(body, pros, cons)) NOT VALID;
