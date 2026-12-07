-- p8/login-ci (owner decisions Q4 and Q5, "as recommended"):
--   Q4: a login name is one name whatever its letter case ("Tanaka" = "tanaka").
--   Q5: a partner name is one name whatever its full-width / half-width form
--       ("合成顧客Ａ" = "合成顧客A"), compared per role in Unicode NFKC.
-- Both indexes cover every row, soft-deleted ones too, like the existing
-- users_username_unique and accounts_active_role_name_unique they sit beside.
--
-- Existing rows are never renamed here. If rows already overlap, the migration
-- stops with an explicit message (and the whole run rolls back) so a person
-- decides which name to change before applying it again.
DO $$
DECLARE
  overlapping_logins integer;
  overlapping_partners integer;
BEGIN
  SELECT count(*) INTO overlapping_logins
    FROM (SELECT 1 FROM "users" GROUP BY lower("username") HAVING count(*) > 1) AS groups;
  IF overlapping_logins > 0 THEN
    RAISE EXCEPTION '0036 stopped: % login name group(s) in users differ only in letter case', overlapping_logins
      USING ERRCODE = 'unique_violation',
            HINT = 'List them with: SELECT lower(username), array_agg(username) FROM users GROUP BY 1 HAVING count(*) > 1; rename one of each group, then apply 0036 again.';
  END IF;

  SELECT count(*) INTO overlapping_partners
    FROM (SELECT 1 FROM "accounts" GROUP BY "role", normalize("name", NFKC) HAVING count(*) > 1) AS groups;
  IF overlapping_partners > 0 THEN
    RAISE EXCEPTION '0036 stopped: % partner name group(s) in accounts differ only in full-width / half-width form', overlapping_partners
      USING ERRCODE = 'unique_violation',
            HINT = 'List them with: SELECT role, normalize(name, NFKC), array_agg(name) FROM accounts GROUP BY 1, 2 HAVING count(*) > 1; rename one of each group, then apply 0036 again.';
  END IF;
END
$$;
--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_lower_unique" ON "users" (lower("username"));
--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_role_name_nfkc_unique" ON "accounts" ("role", normalize("name", NFKC));
