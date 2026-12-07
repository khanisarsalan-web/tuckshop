# Tuck Shop

Phone-friendly sales tracking for a small tuck shop: barcode scanning at the counter, stock in, day closing, spot checks and an owner dashboard.

- `index.html`, `app.js`, `style.css`: the app (no build step, served by GitHub Pages)
- `config.js`: Supabase project URL and public anon key
- `supabase/schema.sql`: database tables, permissions and actions. Run once in the Supabase SQL editor.

Shop data lives in Supabase and is protected by row-level security; nothing private is stored in this repository.
