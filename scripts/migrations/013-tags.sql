-- 013: one optional tag per record and per recurring item (components/tags.js).
-- A tag groups records across categories, e.g. every cost of a car ("รถ"):
-- typed as "@รถ" in the note (bot / web) or picked in the web editor.
-- Nullable columns; no existing row is changed (NULL = no tag).
--   EXPENSE.TAG    up to 20 characters (Thai is 3 bytes each), lower-case
--   RECURRING.TAG  copied to every record the item makes
-- No index: tag queries are per user + wallet (index of 007); an index on
-- (uname, wallet_id, tag) made Oracle pick it over 007's for date ranges.
-- Rollback: ALTER TABLE expense DROP (tag); ALTER TABLE recurring DROP (tag)
ALTER TABLE expense ADD (tag VARCHAR2(60 BYTE));
ALTER TABLE recurring ADD (tag VARCHAR2(60 BYTE))
