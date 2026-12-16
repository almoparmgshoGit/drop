-- The cashier books from the team app too (user decision 2026-12-16): the ready cashier rank gets booking and collecting
-- in the team program, at the same level («فرعه» or «مدينته») it holds them in the cashier program. Management edits it
-- like any rank afterwards.
UPDATE "Rank" r SET "permissions" = (
  SELECT array_agg(DISTINCT k ORDER BY k)
  FROM unnest(
    r."permissions" ||
    ARRAY(
      SELECT 'team:' || substring(p FROM length('cashier:') + 1)
      FROM unnest(r."permissions") AS p
      WHERE p IN ('cashier:bookings.create', 'cashier:bookings.create@city', 'cashier:collections.collect', 'cashier:collections.collect@city')
    )
  ) AS k
)
WHERE r."id" = 'rank-cashier';
