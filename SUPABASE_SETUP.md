# Supabase setup

The app is currently in **mock mode**. It starts with an empty board and stores letters and votes in this browser's local storage. This works without a Supabase project.

To switch to a shared Supabase database:

1. In the Supabase SQL Editor, run `supabase/schema.sql`.
2. Replace the project URL and publishable key in `supabase-config.js`.
3. Change `dataMode` from `"mock"` to `"supabase"`.
4. Serve the folder from a static web host or local HTTP server. Do not open `index.html` with `file://`.

The app maps `balance_cases.title`, `body`, `case_type`, `choice_a`, and `choice_b`. Choose `subjective` for an open-ended concern; it has no A/B choices. Anonymous answers are stored in `balance_replies`. Votes are written through `cast_balance_vote` and totals are read from `get_balance_vote_totals`.

If you already set up Supabase before adding subjective concerns and replies, run the updated `supabase/schema.sql` again. It adds the case type and reply table and can be rerun safely.

Only put the publishable key in the browser config. Never put a `service_role` or secret key there. The SQL policies allow anonymous reads and inserts; the vote table itself is not readable from the client, and the RPC returns aggregate counts.
