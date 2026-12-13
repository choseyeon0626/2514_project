// Copy your Supabase project URL and publishable key from Project Settings > API.
// The publishable key is safe to use in a browser only when the SQL policies in
// supabase/schema.sql are installed. Never put a secret/service_role key here.
window.APP_CONFIG = {
  // Keep "mock" until a real Supabase project is ready.
  dataMode: "mock",
  supabase: {
    url: "https://YOUR_PROJECT.supabase.co",
    publishableKey: "YOUR_SUPABASE_PUBLISHABLE_KEY",
  },
};
