# Hosting handoff

Deploy the `backend/` directory of this repository. It is a single NestJS/Node.js
service. The Angular website and the Expo/Android build tools are not needed to
run the API for the mobile app.

## What the owner provides

- Repository access and the branch/commit containing the mobile authentication
  update. Uncommitted local files are not included when someone clones GitHub.
- The existing `STEAM_API_KEY` and, for retro features, `RETROACHIEVEMENTS_API_KEY`.
- The four existing R2 settings below if media uploads/viewing are enabled.
- The current web frontend origin for `FRONTEND_URL` and `CORS_ORIGIN` if the web
  app is also used. Native Android requests do not require browser CORS permission.

Pass actual secrets privately or enter them in the host's environment settings.
Do not commit a populated `.env` or put server secrets in the mobile app.

## What the host provides

- Node.js 22 with npm, at least 22.23.4 (October 2026 security release). The
  included `Dockerfile` pins that version; prefer it over host-provided Node.
  [Node release status](https://nodejs.org/en/about/previous-releases).
- One shared vCPU, 512 MiB available to the app (1 GiB gives more headroom), and
  1–2 GiB application disk space, excluding the OS and container images.
- A public HTTPS origin, for example `https://api.example.com`, with a valid
  certificate. Proxy requests to the backend's internal port 3000, preserving
  `/api`, query strings, authorization headers, cookies, and redirects.
- One running backend process, supervised by the host's existing systemd,
  container, or process manager setup, with automatic restart and log rotation.
- Outbound HTTPS access to Steam, RetroAchievements, and Cloudflare R2.

Do not cache `/api/auth/*` responses. Current native sessions and in-progress
logins live in memory: restarting or redeploying the process signs users out.
Run one process/replica until the session store is made shared and durable.

## Backend environment

Set these as service environment variables, or create `backend/.env`. Replace
every example value. Keep `AUTH_COOKIE_SECRET` stable across deployments.

```dotenv
NODE_ENV=production
PORT=3000

# Required: the new API origin, without /api or a trailing slash.
BACKEND_URL=https://api.example.com
STEAM_API_KEY=replace_with_existing_steam_api_key
AUTH_COOKIE_SECRET=replace_with_a_long_random_secret

# Existing web frontend origin, not the native app's callback scheme.
# These are used for web login redirects and browser CORS.
FRONTEND_URL=https://app.example.com
CORS_ORIGIN=https://app.example.com

# Optional: required when using RetroAchievements features.
RETROACHIEVEMENTS_API_KEY=replace_with_existing_retroachievements_key

# Optional: all four are required when using achievement media.
R2_ACCOUNT_ID=replace_with_existing_account_id
R2_ACCESS_KEY_ID=replace_with_existing_access_key_id
R2_SECRET_ACCESS_KEY=replace_with_existing_secret_access_key
R2_BUCKET=replace_with_existing_bucket_name
```

If the deployment is mobile-only, the web frontend settings can be omitted; they
are not used by native login. Set real values before enabling the web login flow.

The host can generate a new cookie secret with:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Build and start

From a checkout containing the updated backend:

```bash
cd backend
npm ci --include=dev
npm run build
npm run start:prod
```

The build needs the development dependencies (Nest CLI and TypeScript), even
when the runtime environment is production. The start command runs the compiled
`dist/main.js`; use it as the supervised service command with `backend/` as its
working directory. It needs `NODE_ENV=production` and the configuration above.
See the [Nest production deployment guide](https://docs.nestjs.com/deployment).

No local database, Redis, GPU, media transcoder, Android SDK, or Metro server is
required by the current backend. Native media uploads and playback go directly
between the phone and R2 using signed URLs.

## Compatible video copies

Deploy the backend first, then release the web and Android clients and the
updated Steam Achievement Notifier (SAN). Verify the public endpoint with
`GET /api/media/san/playback-config`. It returns version `h264-1080p-v1`
and a storage fingerprint. The deployment uses the existing R2 settings and
needs no FFmpeg installation, migration or additional service.

For a pre-merge deployment, build the backend from the chosen feature branch
or commit using the commands above or the included Dockerfile. Pushing a
feature branch does not publish the production image. The Backend image
workflow tags its output as `master` even on manual runs.

For new recordings, SAN uploads the original first. Its signed original video
upload allows up to 1 GiB. SAN runs FFmpeg on the recording PC and attaches a
second MP4 up to 1920 × 1080 at 60 fps with H.264 SDR video and stereo AAC
when audio is present. Linux reuses the local playback copy. Both uploads
go directly to R2. The API signs the exact file size for each PUT. Playback
copies, manual video uploads and multipart form uploads retain the 100 MiB
video limit. Image uploads retain the 50 MiB limit. An oversized original
cannot receive a playback copy.
The original upload ticket includes a private token that binds the second PUT
to that upload. Keep the token and signed URLs out of logs.

The API continues to return the signed original in `url`. It also signs
`compatibleUrl` when a matching copy exists and returns `originalVideo` when
SAN identified the original AV1 stream. Clients select the quality locally.
Copies live under the achievement's `playback/` prefix, keyed by original
filename and ETag. Replacing the original invalidates its old copy immediately.
Deleting the original through the viewer removes its playback copies too.

### Existing recordings

Existing recordings are unchanged on deployment. Backfill is optional.

Run these commands **on the recording PC** from `backend/`, with Node 22,
the R2 settings in the environment or `backend/.env`, and the compiled SAN
fork in a sibling checkout. Build SAN with `npx tsc` inside its project.
The encoder uses FFmpeg with zscale, tonemap, libx264 and optionally NVENC.
Install FFmpeg and ffprobe on PATH or set `SAV_FFMPEG_PATH` and
`SAV_FFPROBE_PATH`. Use a recent ffprobe that reports AV1
`mime_codec_string` for Auto to identify compatible original streams.

```powershell
npm run build
$owner = 'YOUR_17_DIGIT_STEAM_ID'
$folder = Join-Path $HOME 'Videos/trophies-videos'
$api = 'https://your-deployed-host.example/api'
npm run backfill:playback -- --owner $owner --folder $folder
npm run backfill:playback -- --owner $owner --folder $folder --api $api --upload
```

The first invocation only lists and matches files. The second verifies that
the HTTPS API supports this playback version and points at the same storage.
It then encodes matching videos one at a time, rechecks each original and
uploads only new copies. Rerunning skips verified existing keys. For a
different SAN checkout, pass `--encoder PATH_TO_DIST/app/savvideo.js`.
Matching requires the same file size and a single-part R2 ETag equal to the
local MD5. Multipart, edited and missing recordings are skipped. Supply the
exact original file to include a previously unmatched video. No original
is uploaded or replaced by this command.

## Verify and reconnect the app

```bash
curl --fail https://api.example.com/api/auth/mobile/config
```

Expected HTTP 200:

```json
{"enabled":true,"version":1,"redirectUri":"steamachievements://auth/callback","codeChallengeMethod":"S256"}
```

The Steam browser callback must be reachable at
`https://api.example.com/api/auth/steam/callback`. The readiness endpoint verifies
the deployed route, not the validity of the Steam/R2 credentials; finish by signing
in from the installed app and checking a small media upload if R2 is enabled.

Send the final API origin back to the owner. In the existing APK's Server settings,
enter `https://api.example.com/api` and test the connection. This permits testing
the new host without rebuilding. To make it the default in future APKs, set
`EXPO_PUBLIC_API_URL=https://api.example.com/api` in `mobile/.env` and rebuild.

If the Angular website is also used, update its production API URL in
`src/environments/environment.ts`, then rebuild/redeploy that website. Hosting
that frontend is a separate step from this backend handoff.
