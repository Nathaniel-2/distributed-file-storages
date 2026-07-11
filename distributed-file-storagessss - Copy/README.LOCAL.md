Local development instructions
============================

1) Install the Supabase CLI (https://supabase.com/docs/guides/cli)

2) Copy `.env.example` to `.env` and fill in keys. If you run `supabase start`
   the CLI will print the local `anon` and `service_role` keys — paste them.

3) Start the local Supabase stack:

```bash
supabase start
```

4) In a separate terminal, serve the frontend static files:

```bash
npm run serve
# or
npx http-server frontend -p 5173 -c-1
```

5) Open `http://localhost:5173` in your browser. The frontend will prefer
   `http://localhost:54321` for the Supabase URL and the functions base when
   it detects `localhost` — if you deploy a different local port, set
   `window.__ENV = { FUNCTIONS_BASE: 'http://localhost:54321/functions/v1' }`
   before loading `supabase-js` in `index.html`.

6) Deploy the Edge Functions if you prefer to run them through the Supabase
   runtime (recommended for parity with production):

```bash
supabase functions deploy coordinator
supabase functions deploy health-check
```

Notes
- The backend functions in `backend/functions` are authored for Deno /
  Supabase Edge Functions. For local testing you can either deploy them to
  your local Supabase (via `supabase functions deploy`) or run the Supabase
  stack which exposes the same function endpoints.
- Add your `SUPABASE_SERVICE_ROLE_KEY` to `.env` when deploying functions.

GitHub & Vercel deployment
---------------------------

1. Create a GitHub repo and push this project.

2. In GitHub Repository Settings → Secrets, add:
   - `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` (for Vercel Action)
   - `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`

3. The repository includes two workflow templates:
   - `.github/workflows/deploy-frontend.yml` — deploys the static frontend to Vercel.
   - `.github/workflows/deploy-functions.yml` — deploys Supabase Edge Functions using the Supabase CLI.

4. On Vercel, set the project environment variables (or map them in the Vercel dashboard):
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `FUNCTIONS_BASE` (point `FUNCTIONS_BASE` to your Supabase functions base, e.g. `https://<ref>.supabase.co/functions/v1`)

5. When these secrets are present, pushing to `main` will trigger CI to deploy the frontend and functions.

If you want, I can:
- Add a simple `env.js` injection script so the frontend reads Vercel env variables at runtime, or
- Create a preconfigured GitHub repo and open a pull request with these files.

