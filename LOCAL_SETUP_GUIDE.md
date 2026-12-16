# Anemia Tracker — Local Setup Guide

This guide runs the complete project locally: PostgreSQL, the Express API, and the Expo frontend. It is written for a developer who does not have access to the project owner's production accounts.

The repository has two applications:

- `anemia-tracker-api/` — Node.js/Express API on port `3000`.
- `anemia-tracker/` — Expo Router app for browser, Expo Go, or native emulators.

The root `anemia_tracker_schema.sql` is the base PostgreSQL schema. The five files in `anemia-tracker-api/migrations/` add the current application changes and must be applied after the base schema. The base dump contains schema only; it does not contain production records.

## PART 1: What I (the project owner) must do

### 1. Prepare and review the repository

Confirm these files are committed:

```
anemia_tracker_schema.sql
anemia-tracker-api/migrations/001_add_teacher_active_status.sql
anemia-tracker-api/migrations/002_school_parent_associations.sql
anemia-tracker-api/migrations/003_school_password_reset.sql
anemia-tracker-api/migrations/004_student_parent_contact_availability.sql
anemia-tracker-api/migrations/005_classroom_grade_sections.sql
anemia-tracker-api/scripts/seed-demo-data.js
anemia-tracker-api/.env.example
anemia-tracker/.env.example
anemia-tracker-api/package-lock.json
anemia-tracker/package-lock.json
LOCAL_SETUP_GUIDE.md
```

Check that no real `.env` file, API key, database URL, JWT secret, Twilio credential, Resend credential, or real-user dump is tracked:

```bash
cd /path/to/anemia-tracker-project
git status --short
git ls-files | grep -E '(^|/)\.env$|\.env\.|\.pem$|\.key$' || true
```

The command should list only the two `.env.example` files. Local `.env` files are ignored and must never be uploaded.

The tracked `.env.example` files contain placeholders only. Keep real values in local untracked `.env` files or deployment-provider secret settings.

### 2. Share safely

Commit and push only intended documentation/configuration changes. Do not push production `.env` files or dumps containing real user data. If a credential was ever committed, rotate it; deleting the file later does not make it safe.

## PART 2: What the other developer must do

### 1. Install prerequisites

Install Git, Node.js `22.13.0` or newer, npm, PostgreSQL including `psql`, and a modern browser. For native testing, install Android Studio/emulator or macOS/Xcode/iOS simulator as appropriate. Expo Go can be used on a physical phone.

Verify:

```bash
node --version
npm --version
psql --version
git --version
```

### 2. Clone and install

Run from the directory where projects are stored:

```bash
git clone <repository-url>
cd <repository-directory>
cd anemia-tracker-api
npm ci
cd ../anemia-tracker
npm ci
cd ..
```

Replace the angle-bracket values with the repository URL and directory created by Git. There is no root runtime application; the two `npm ci` commands install the backend and frontend from their committed lockfiles.

### 3. Create an independent local PostgreSQL database

Run from the repository root in a terminal where `psql` is available:

```bash
psql -U postgres -h localhost -c "CREATE USER anemia_local WITH PASSWORD 'change-this-local-password';"
psql -U postgres -h localhost -c "CREATE DATABASE anemia_tracker OWNER anemia_local;"
```

If the role/database already exists, use it or choose another local name. Never use a Neon, Render, or other hosted connection string here.

If PostgreSQL requires a password for the local `postgres` administrator, add `-W`. On Windows, run the same commands in SQL Shell (`psql`) or PowerShell after adding PostgreSQL's `bin` directory to `PATH`.

Import the base schema:

```bash
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" \
  -f anemia_tracker_schema.sql
```

Apply migrations in filename order. This project has no migration-history table, so keep a record and do not run these against production/shared databases:

```bash
for migration in anemia-tracker-api/migrations/*.sql; do
  echo "Applying $migration"
  psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f "$migration" || exit 1
done
```

On Windows PowerShell, run these one by one:

```powershell
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f anemia-tracker-api/migrations/001_add_teacher_active_status.sql
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f anemia-tracker-api/migrations/002_school_parent_associations.sql
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f anemia-tracker-api/migrations/003_school_password_reset.sql
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f anemia-tracker-api/migrations/004_student_parent_contact_availability.sql
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker" -v ON_ERROR_STOP=1 -f anemia-tracker-api/migrations/005_classroom_grade_sections.sql
```

The base dump contains schools, teachers, classrooms, students, parents, Hb tests, and tablet records. Migrations add active status, school-parent associations, school password reset, parent-contact availability, and classroom grade/section support.

### 4. Configure backend and seed demo data

From `anemia-tracker-api/`:

```bash
cp .env.example .env
```

Edit `anemia-tracker-api/.env`:

```text
NODE_ENV=development
PORT=3000
DATABASE_URL=postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker
JWT_SECRET=use-a-long-random-local-only-secret
CORS_ORIGINS=http://localhost:8081
OTP_SMS_PROVIDER=mock
ALLOW_DEV_OTP=true
DEMO_PARENT_OTP_ENABLED=true
DEMO_PARENT_OTP=246810
DEMO_PARENT_PHONE_NUMBERS=+919100000001
```

Leave Resend and Twilio values blank locally. Then run from `anemia-tracker-api/`:

```bash
npm run seed:demo
```

The seed is guarded to accept only localhost, is idempotent, and creates synthetic schools, teachers, students, parents, Hb records, and tablet records. Demo accounts use password `Demo@12345`; local only.

### 5. Configure frontend

From the repository root:

```bash
cd anemia-tracker
cp .env.example .env
```

For browser testing:

```text
EXPO_PUBLIC_API_URL=http://localhost:3000
```

For a physical phone, use the computer's LAN IP, for example `http://192.168.1.25:3000`. Both devices must share a network and the firewall must allow TCP 3000. For the standard Android emulator use `http://10.0.2.2:3000`. Restart Expo after changing `.env`.

### 6. Start backend and frontend

Terminal 1, from `anemia-tracker-api/`:

```bash
npm start
```

Verify from another terminal:

```bash
curl http://localhost:3000/health
```

Terminal 2, from `anemia-tracker/`:

```bash
npm start
```

Choose browser, Android, or iOS:

```bash
npm run web
npm run android
npm run ios
```

The Android command needs a running Android Studio emulator; the iOS command needs macOS/Xcode. A physical device can scan the Expo Go QR code.

### 7. Test the complete application

1. Open the Expo app.
2. School login: `admin@oakridgehigh.edu` / `Demo@12345`.
3. Teacher login: `arjun.verma@oakridge.edu` / `Demo@12345`.
4. Confirm classrooms, students, Hb tests, and tablet records load.
5. Parent login uses the exact phone number in `DEMO_PARENT_PHONE_NUMBERS` and the configured fixed demo OTP.
6. Confirm edits appear after refresh and requests appear in the API terminal.

Optional checks:

```bash
# From anemia-tracker-api/
npm run check
npm test

# From anemia-tracker/
npm run lint
npx tsc --noEmit
npx expo export --platform web
```

The authorization integration test runs only with `TEST_DATABASE_URL` pointing to a separate dedicated test database. Never use the app/seed database for it.

### 8. Optional integration test database

The authorization integration tests are skipped unless `TEST_DATABASE_URL` points to a database different from `DATABASE_URL`. To run them, create a second empty local database, apply the same schema and migrations to it, then set the variable in `anemia-tracker-api/.env`:

```bash
psql -U postgres -h localhost -c "CREATE DATABASE anemia_tracker_test OWNER anemia_local;"
psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker_test" -f anemia_tracker_schema.sql
for migration in anemia-tracker-api/migrations/*.sql; do
  psql "postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker_test" -v ON_ERROR_STOP=1 -f "$migration" || exit 1
done
```

Set `TEST_DATABASE_URL=postgresql://anemia_local:change-this-local-password@localhost:5432/anemia_tracker_test`, then run `npm test` from `anemia-tracker-api/`. Never point it at the demo database.

### 9. Production services are optional locally

- Neon: not required; use local PostgreSQL.
- Render: not required; `render.yaml` is hosted deployment configuration.
- Resend: only for real school password-reset emails; leave blank locally.
- Twilio: only for real parent SMS; local demo login can use the fixed demo OTP without Twilio.
- Expo/EAS: Expo CLI/Expo Go is enough for local work; EAS login/builds are not required.

### Troubleshooting

- **JWT_SECRET/DATABASE_URL required:** create `anemia-tracker-api/.env` and verify values.
- **Database connection failure:** ensure PostgreSQL is running and the local URL credentials match.
- **Missing column/table:** use a fresh local DB, import `anemia_tracker_schema.sql`, then apply migrations 001–005 in order.
- **Frontend ECONNREFUSED:** start the API and check `EXPO_PUBLIC_API_URL`; phones must use LAN IP.
- **Browser CORS error:** include the exact Expo origin, normally `http://localhost:8081`, in `CORS_ORIGINS`, then restart API.
- **Expo uses an old URL:** stop Expo and restart with `npx expo start -c`.
- **Port conflict:** stop the process or change `PORT` and the frontend URL together.
- **OTP/email absent:** this is expected without Twilio/Resend; use mock OTP locally.

## Readiness

The repository contains source, lockfiles, env templates, base schema, ordered migrations, and a guarded demo seed for independent local setup. The only remaining sharing step is for the owner to commit and push the reviewed files; this task does not perform that action. The receiving developer must substitute their clone URL/directory and create their own local `.env` files.

