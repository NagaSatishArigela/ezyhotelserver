# Database migrations on deploy

Pending Prisma migrations are applied automatically every time the API
container starts. Nobody needs to run `prisma migrate deploy` by hand.

## How it works

The Docker image starts with `scripts/start-prod.sh`:

1. `prisma migrate deploy` applies any migration in `prisma/migrations` that
   the database has not recorded yet. It never resets data and never creates
   new migrations.
2. The API starts (`node dist/main`).

If step 1 fails, the container exits and the API does not start, so the
platform keeps the previous deployment serving traffic. Fix the migration
and deploy again.

Prisma holds a Postgres advisory lock while it migrates, so several replicas
starting together apply each migration once. This was checked locally: two
containers started at the same moment on an empty database; one applied all
26 migrations, the other waited, found nothing pending and started.

The same entrypoint is used for staging and production, whichever way the
image is deployed (Railway's GitHub integration or `railway up` in
`.github/workflows/deploy.yml`).

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `DATABASE_URL` | required | Database that is migrated and then served |
| `SKIP_DB_MIGRATIONS` | `false` | `true` starts the API without migrating |

A Railway pre-deploy command of `npm run migrate:deploy` (the older README
setup) can stay: it runs first, and the start script then finds nothing
pending. Set `SKIP_DB_MIGRATIONS=true` only if you want the pre-deploy step to
be the one place migrations run.

## Railway check

On the Railway service, **Settings > Deploy > Custom Start Command** must be
empty (or `npm run start:prod`). A custom start command of `node dist/main`
would replace the image's entrypoint and skip the migrations.

## Writing migrations that are safe to apply on start

Because migrations now run before the new code starts, while the old code may
still be serving:

- Add columns as nullable or with a default; backfill in a later release.
- Rename or drop a column in two releases: stop using it first, then drop it.
- Keep each migration small enough to finish well inside the platform's
  health-check window.

## Commands

- `npm run start:prod`: migrate, then start (what the image runs).
- `npm run migrate:deploy`: apply pending migrations only.
- `npm run prisma:migrate`: create a new migration in development.
