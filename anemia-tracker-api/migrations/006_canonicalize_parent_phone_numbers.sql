BEGIN;

-- Abort before changing any row if two stored values represent one logical
-- phone number. This includes placeholder values and catches formatted/raw
-- collisions before the existing unique constraint is affected.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM parents
    GROUP BY regexp_replace(phone_number, '[^0-9+]', '', 'g')
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Parent phone canonicalization aborted: duplicate logical phone numbers exist';
  END IF;
END
$$;

-- Canonicalize valid Indian mobile numbers only. The intentionally invalid
-- +91-00000-xxxxx missing-contact placeholders remain unchanged.
UPDATE parents
SET phone_number = regexp_replace(phone_number, '[^0-9+]', '', 'g')
WHERE regexp_replace(phone_number, '[^0-9+]', '', 'g') ~ '^[+]91[6-9][0-9]{9}$'
  AND phone_number <> regexp_replace(phone_number, '[^0-9+]', '', 'g');

-- Any other existing value is unexpected and must stop the transaction rather
-- than silently changing or weakening the data contract.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM parents
    WHERE phone_number !~ '^[+]91[6-9][0-9]{9}$'
      AND phone_number !~ '^[+]91-00000-[0-9]{5}$'
  ) THEN
    RAISE EXCEPTION 'Parent phone canonicalization aborted: unexpected phone format exists';
  END IF;
END
$$;

ALTER TABLE parents
  ADD CONSTRAINT parents_phone_number_format_check
  CHECK (
    phone_number ~ '^[+]91[6-9][0-9]{9}$'
    OR phone_number ~ '^[+]91-00000-[0-9]{5}$'
  );

-- Keep the existing unique constraint for canonical values and add a logical
-- uniqueness guard so future direct writes cannot reintroduce formatted/raw
-- duplicates. Placeholder values are included in this guard and remain unique.
CREATE UNIQUE INDEX parents_phone_number_canonical_key
  ON parents ((regexp_replace(phone_number, '[^0-9+]', '', 'g')));

COMMIT;
