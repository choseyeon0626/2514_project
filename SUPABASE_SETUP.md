# Supabase and GitHub Pages

The app is configured to use Supabase (`dataMode: "supabase"` in `supabase-config.js`). This lets visitors on GitHub Pages read and submit concerns in one shared database. A concern submitted in another browser appears on the board after its next refresh check (every 15 seconds), or after reloading the page.

## Setup

1. Run `supabase/schema.sql` in the Supabase SQL Editor.
2. Set the project URL and **publishable** key in `supabase-config.js`.
3. Publish the app files, including `supabase-config.js`, to the GitHub Pages branch/folder.
4. Open the published site over HTTPS and submit a concern from a second browser to confirm sharing.

The app reads `balance_cases.title`, `body`, `case_type`, `choice_a`, `choice_b`, and `created_at`. Choose `subjective` for an open-ended concern; it has no A/B choices. Anonymous answers are stored in `balance_replies`. Votes are written through `cast_balance_vote` and totals are read from `get_balance_vote_totals`.

If the database was set up before subjective concerns and replies were added, run the updated `supabase/schema.sql` again. It can be rerun safely.

Only put the publishable key in browser config. Never put a `service_role` or secret key there. The SQL policies allow anonymous reads and inserts; the vote table itself is not readable from the client, and the RPC returns aggregate counts.

## Browser-only fallback

If Supabase cannot connect or a required table is unavailable, the app switches to browser storage automatically. Concerns, replies, and votes saved this way are only available in that browser and are not shared with other visitors. Once switched to browser-only mode, reload the page to try Supabase again.
