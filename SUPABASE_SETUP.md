# Supabase setup

The app is currently in **mock mode**. It shows 10 sample letters and stores new letters and votes in this browser's local storage. This works without a Supabase project.

To switch to a shared Supabase database:

1. In the Supabase SQL Editor, run `supabase/schema.sql`.
2. Run `supabase/seed.sql` to add the 10 sample balance-game letters. It is safe to rerun; fixed IDs prevent duplicates.
3. Replace the project URL and publishable key in `supabase-config.js`.
4. Change `dataMode` from `"mock"` to `"supabase"`.
5. Serve the folder from a static web host or local HTTP server. Do not open `index.html` with `file://`.

The app maps `balance_cases.title`, `body`, `choice_a`, and `choice_b`. Votes are written through `cast_balance_vote` and totals are read from `get_balance_vote_totals`.

Only put the publishable key in the browser config. Never put a `service_role` or secret key there. The SQL policies allow anonymous reads and inserts; the vote table itself is not readable from the client, and the RPC returns aggregate counts.