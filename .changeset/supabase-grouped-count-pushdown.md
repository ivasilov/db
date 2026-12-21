---
'@tanstack/supabase-db-collection': minor
---

`experimental_queryOnce` now counts a child column per parent for grouped left joins with PostgREST embedded aggregates instead of downloading the relationship rows. It sends one request when all parents fit the provider response cap and pages the aggregate results otherwise. The caller configures the database foreign key to match the query equality; a missing or ambiguous relationship rejects with the PostgREST error. Other grouped shapes keep using the Collection fallback.
