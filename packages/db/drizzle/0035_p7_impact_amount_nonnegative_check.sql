-- p7/impact-check (owner decision): newly written impact amounts must be zero
-- or more. The constraint stays NOT VALID so historical rows are not scanned
-- now; validation remains a separate owner-approved production decision.

ALTER TABLE "artwork_revisions"
  ADD CONSTRAINT "artwork_revisions_impact_amount_nonnegative" CHECK ("impact_amount" is null or "impact_amount" >= 0) NOT VALID;
