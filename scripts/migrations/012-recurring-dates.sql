-- 012: start and end dates of a recurring item (components/recurring.js).
-- Two nullable columns; no existing row is changed (NULL = as before: no
-- chosen start, no end).
--   start_date  YYYY-MM-DD the user chose; the first record is the first due
--               day on or after it (START_MONTH is still the first month the
--               daily run may record)
--   end_date    YYYY-MM-DD; no record is made for a due day after it
-- Rollback: ALTER TABLE recurring DROP (start_date, end_date)
ALTER TABLE recurring ADD (start_date VARCHAR2(10), end_date VARCHAR2(10))
