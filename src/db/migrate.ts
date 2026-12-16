import type { Db } from './index.js';

/**
 * Schema. Every table that holds customer data carries tenant_id, and the
 * repository layer always filters on it. Appending a new migration to the end
 * of this list is the only supported way to change the schema.
 */
export const migrations: { id: string; sql: string }[] = [
  {
    id: '001_core',
    sql: `
      CREATE TABLE tenants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        email text NOT NULL,
        role text NOT NULL CHECK (role IN ('owner','admin','qa_lead','tester','viewer')),
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, email)
      );

      -- Only a SHA-256 hash of each token is stored; the token itself is shown once.
      CREATE TABLE api_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE,
        label text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        revoked_at timestamptz
      );

      CREATE TABLE applications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name text NOT NULL,
        base_url text NOT NULL,
        environment text NOT NULL DEFAULT 'staging',
        stack text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, name)
      );

      -- Test credentials, encrypted (AES-256-GCM). Never returned by the API.
      CREATE TABLE credentials (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        label text NOT NULL,
        ciphertext text NOT NULL,
        iv text NOT NULL,
        auth_tag text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, label)
      );
    `,
  },
  {
    id: '002_runs',
    sql: `
      CREATE TABLE scenarios (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        external_id text NOT NULL,
        title text NOT NULL,
        steps jsonb NOT NULL DEFAULT '[]',
        expected text NOT NULL DEFAULT '',
        depends_on text[] NOT NULL DEFAULT '{}',
        source_hash text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, external_id)
      );

      CREATE TABLE runs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued','running','paused','completed','cancelled','failed')),
        trigger text NOT NULL DEFAULT 'manual',
        started_at timestamptz,
        finished_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE run_results (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL,
        status text NOT NULL
          CHECK (status IN ('pass','fail','blocked','not_run','needs_review')),
        severity text CHECK (severity IN ('S1','S2','S3','S4')),
        message text NOT NULL DEFAULT '',
        duration_ms integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (run_id, scenario_external_id)
      );

      CREATE TABLE evidence (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        result_id uuid NOT NULL REFERENCES run_results(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('screenshot','trace','console','network','note')),
        path text,
        detail text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE INDEX idx_runs_tenant_app ON runs (tenant_id, application_id, created_at DESC);
      CREATE INDEX idx_results_run ON run_results (run_id);
    `,
  },
  {
    id: '003_compiled_tests',
    sql: `
      ALTER TABLE applications ADD COLUMN login_recipe jsonb NOT NULL DEFAULT '{}';
      ALTER TABLE scenarios ADD COLUMN section text NOT NULL DEFAULT '';

      -- One row per scenario version that has been compiled. source_hash ties the code to the
      -- exact wording it was written from; if the document changes, the old code is stale.
      CREATE TABLE compiled_tests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL,
        source_hash text NOT NULL,
        code text NOT NULL,
        model text NOT NULL DEFAULT '',
        attempts integer NOT NULL DEFAULT 1,
        status text NOT NULL DEFAULT 'pending_review'
          CHECK (status IN ('pending_review','approved','rejected')),
        approved_by text,
        approved_at timestamptz,
        note text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, scenario_external_id, source_hash)
      );
      CREATE INDEX idx_compiled_app ON compiled_tests (tenant_id, application_id);
    `,
  },
  {
    id: '004_app_knowledge',
    sql: `
      ALTER TABLE applications ADD COLUMN site_map text NOT NULL DEFAULT '';
      ALTER TABLE applications ADD COLUMN notes text NOT NULL DEFAULT '';
    `,
  },
  {
    id: '005_recordings',
    sql: `
      -- Steps a person recorded by hand on the real application, used as the starting point when the AI
      -- writes the test for that case. One recording per case; recording again replaces it.
      CREATE TABLE recordings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL,
        steps text NOT NULL,
        must_prove text NOT NULL DEFAULT '',
        login_label text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, scenario_external_id)
      );
    `,
  },
  {
    id: '006_accounts',
    sql: `
      -- Sign-in for people. A password is stored only as a salted scrypt hash; sessions and one-time
      -- links are stored only as SHA-256 hashes of the secret the person holds.
      ALTER TABLE users ADD COLUMN password_hash text;
      ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
      ALTER TABLE users ADD COLUMN disabled_at timestamptz;
      -- People who existed before sign-in was added were created by an administrator: treat them as verified.
      UPDATE users SET email_verified_at = now();
      -- One email, one account, across all workspaces (people sign in with just an email and a password).
      CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

      CREATE TABLE auth_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose text NOT NULL CHECK (purpose IN ('verify','reset')),
        token_hash text NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash text NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_sessions_user ON sessions (user_id);
    `,
  },
  {
    id: '007_profiles',
    sql: `
      -- Who the person is, collected at sign-up. Older users simply have none of this.
      ALTER TABLE users ADD COLUMN full_name text;
      ALTER TABLE users ADD COLUMN designation text;
      ALTER TABLE users ADD COLUMN phone text;
      ALTER TABLE users ADD COLUMN terms_accepted_at timestamptz;
    `,
  },
  {
    id: '008_schedules_alerts',
    sql: `
      -- Timed runs. weekdays is a comma list of 0 (Sunday) to 6 (Saturday); empty means every day.
      CREATE TABLE schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        name text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('daily','hourly')),
        time_of_day text,
        weekdays text NOT NULL DEFAULT '',
        every_hours integer,
        timezone text NOT NULL,
        parallel integer NOT NULL DEFAULT 1,
        enabled boolean NOT NULL DEFAULT true,
        next_run_at timestamptz,
        last_run_at timestamptz,
        last_status text,
        last_note text NOT NULL DEFAULT '',
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_schedules_due ON schedules (enabled, next_run_at);
      CREATE INDEX idx_schedules_app ON schedules (tenant_id, application_id);

      -- Who is told when tests fail. One row per workspace. emails is a JSON list.
      CREATE TABLE alert_settings (
        tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        emails text NOT NULL DEFAULT '[]',
        webhook_url text,
        on_failure boolean NOT NULL DEFAULT true,
        on_recovery boolean NOT NULL DEFAULT true,
        scheduled_only boolean NOT NULL DEFAULT false,
        last_sent_at timestamptz,
        last_error text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    id: '009_repair_api_visual',
    sql: `
      -- What kind of check a compiled test is: browser steps, direct API calls, or screenshot comparison.
      ALTER TABLE compiled_tests ADD COLUMN kind text NOT NULL DEFAULT 'browser'
        CHECK (kind IN ('browser','api','visual'));

      -- A fix the AI proposed for a test that stopped working. Nothing changes until a person applies it.
      CREATE TABLE repair_proposals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL,
        source_hash text NOT NULL,
        old_code text NOT NULL,
        new_code text NOT NULL,
        failure text NOT NULL DEFAULT '',
        verified boolean NOT NULL DEFAULT false,
        model text NOT NULL DEFAULT '',
        attempts integer NOT NULL DEFAULT 1,
        note text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','dismissed')),
        decided_by text,
        decided_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_repairs_case ON repair_proposals (tenant_id, application_id, scenario_external_id, created_at DESC);

      -- Reference screenshots for visual checks. baseline is the approved look; candidate is the latest
      -- capture that is waiting for a person (a first capture, or one that differs from the baseline).
      CREATE TABLE visual_baselines (
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL,
        name text NOT NULL,
        baseline bytea,
        candidate bytea,
        diff bytea,
        diff_ratio real,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (application_id, scenario_external_id, name)
      );
    `,
  },
  {
    id: '010_app_status',
    sql: `
      -- A short description shown in the application registry, and whether the application is in use.
      ALTER TABLE applications ADD COLUMN description text NOT NULL DEFAULT '';
      ALTER TABLE applications ADD COLUMN status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','inactive','archived'));
    `,
  },
  {
    id: '011_case_repository',
    sql: `
      -- Repository fields for each case. None of them changes the case's wording hash,
      -- so editing them never makes an approved test stale.
      ALTER TABLE scenarios ADD COLUMN priority text NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('critical','high','medium','low'));
      ALTER TABLE scenarios ADD COLUMN test_type text NOT NULL DEFAULT 'functional'
        CHECK (test_type IN ('functional','api','ui','integration','regression','other'));
      ALTER TABLE scenarios ADD COLUMN tags text[] NOT NULL DEFAULT '{}';
      ALTER TABLE scenarios ADD COLUMN origin text NOT NULL DEFAULT 'import' CHECK (origin IN ('import','manual'));
      ALTER TABLE scenarios ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

      -- Every version of every case: created, imported, edited or duplicated, and by whom.
      CREATE TABLE scenario_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        external_id text NOT NULL,
        version integer NOT NULL,
        change text NOT NULL,
        changed_by text NOT NULL DEFAULT '',
        title text NOT NULL,
        section text NOT NULL DEFAULT '',
        steps text NOT NULL DEFAULT '',
        expected text NOT NULL DEFAULT '',
        priority text NOT NULL DEFAULT 'medium',
        test_type text NOT NULL DEFAULT 'functional',
        tags text[] NOT NULL DEFAULT '{}',
        source_hash text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, external_id, version)
      );
      CREATE INDEX scenario_versions_case ON scenario_versions (application_id, external_id);
    `,
  },
  {
    id: '012_case_details',
    sql: `
      -- Steps as rows (action, test data, expected) when a person writes them in the dashboard.
      ALTER TABLE scenarios ADD COLUMN step_rows jsonb;
      -- What each reported step of a test did in a run: [{title, status, ms, error}].
      ALTER TABLE run_results ADD COLUMN steps jsonb;

      -- A change to an approved case's wording. The approved version keeps running until a
      -- person approves the change (with or without its new test).
      CREATE TABLE case_revisions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        external_id text NOT NULL,
        title text NOT NULL,
        section text NOT NULL DEFAULT '',
        steps text NOT NULL,
        expected text NOT NULL,
        step_rows jsonb,
        source_hash text NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
        proposed_by text NOT NULL DEFAULT '',
        decided_by text,
        decided_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX case_revisions_case ON case_revisions (application_id, external_id, status);

      CREATE TABLE case_attachments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        external_id text NOT NULL,
        name text NOT NULL,
        mime text NOT NULL,
        size integer NOT NULL,
        data bytea NOT NULL,
        uploaded_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX case_attachments_case ON case_attachments (application_id, external_id);

      CREATE TABLE case_comments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        external_id text NOT NULL,
        author text NOT NULL,
        author_name text NOT NULL DEFAULT '',
        body text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX case_comments_case ON case_comments (application_id, external_id);
    `,
  },
  {
    id: '013_import_mappings',
    sql: `
      -- Column mappings people saved in the import wizard, reused when a file has the same headers.
      CREATE TABLE import_mappings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name text NOT NULL,
        header_sig text NOT NULL DEFAULT '',
        mapping jsonb NOT NULL,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, name)
      );
    `,
  },
  {
    id: '014_ai_generation',
    sql: `
      ALTER TABLE scenarios DROP CONSTRAINT IF EXISTS scenarios_test_type_check;
      ALTER TABLE scenarios ADD CONSTRAINT scenarios_test_type_check
        CHECK (test_type IN ('functional','api','ui','integration','regression','security','other'));
      ALTER TABLE scenarios DROP CONSTRAINT IF EXISTS scenarios_origin_check;
      ALTER TABLE scenarios ADD CONSTRAINT scenarios_origin_check CHECK (origin IN ('import','manual','ai'));

      -- Each AI generation and what it proposed. Nothing here runs; cases are copied to the
      -- repository as drafts only when a person saves them.
      CREATE TABLE generation_batches (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        created_by text NOT NULL DEFAULT '',
        source text NOT NULL DEFAULT 'requirements',
        input_preview text NOT NULL DEFAULT '',
        settings jsonb NOT NULL,
        result jsonb NOT NULL,
        model text NOT NULL DEFAULT '',
        input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0,
        duration_ms integer NOT NULL DEFAULT 0,
        saved text[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX generation_batches_app ON generation_batches (application_id, created_at DESC);
    `,
  },
  {
    id: '015_recorder_origin',
    sql: `
      ALTER TABLE scenarios DROP CONSTRAINT IF EXISTS scenarios_origin_check;
      ALTER TABLE scenarios ADD CONSTRAINT scenarios_origin_check CHECK (origin IN ('import','manual','ai','recorder'));
    `,
  },
  {
    id: '016_run_details',
    sql: `
      -- What each run was: its name, the suite it ran, the environment at the time, who started it,
      -- and, for a re-run, the run it repeats. A re-run is a new run; the original is never changed.
      ALTER TABLE runs ADD COLUMN name text NOT NULL DEFAULT '';
      ALTER TABLE runs ADD COLUMN suite text NOT NULL DEFAULT '';
      ALTER TABLE runs ADD COLUMN environment text NOT NULL DEFAULT '';
      ALTER TABLE runs ADD COLUMN triggered_by text NOT NULL DEFAULT '';
      ALTER TABLE runs ADD COLUMN rerun_of uuid REFERENCES runs(id) ON DELETE SET NULL;
      ALTER TABLE runs ADD COLUMN plan jsonb NOT NULL DEFAULT '{}';
      UPDATE runs r SET environment = a.environment FROM applications a WHERE a.id = r.application_id;
      CREATE INDEX runs_tenant_created ON runs (tenant_id, created_at DESC);
    `,
  },
  {
    id: '017_run_evidence',
    sql: `
      -- Screenshots, videos and traces are kept in the database: a hosted copy's disk is wiped on redeploy.
      ALTER TABLE evidence DROP CONSTRAINT IF EXISTS evidence_kind_check;
      ALTER TABLE evidence ADD CONSTRAINT evidence_kind_check CHECK (kind IN ('screenshot','trace','console','network','note','video'));
      ALTER TABLE evidence ADD COLUMN data bytea;
      ALTER TABLE evidence ADD COLUMN mime text;
      ALTER TABLE evidence ADD COLUMN size integer;
      -- The step that was running when the picture was taken (1-based), if known.
      ALTER TABLE evidence ADD COLUMN step integer;
      CREATE INDEX evidence_result ON evidence (result_id);

      -- What the AI said about a failed result. Confirmed facts are worked out from the evidence, not by the AI.
      CREATE TABLE result_analyses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        result_id uuid NOT NULL REFERENCES run_results(id) ON DELETE CASCADE,
        model text NOT NULL DEFAULT '',
        body jsonb NOT NULL,
        input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX result_analyses_result ON result_analyses (result_id, created_at DESC);

      -- Defects raised from run results. Kept here until an issue tracker is connected.
      CREATE TABLE defects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
        result_id uuid REFERENCES run_results(id) ON DELETE SET NULL,
        scenario_external_id text NOT NULL DEFAULT '',
        number integer NOT NULL,
        title text NOT NULL,
        description text NOT NULL DEFAULT '',
        severity text NOT NULL DEFAULT 'S3' CHECK (severity IN ('S1','S2','S3','S4')),
        status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','fixed','closed','wont_fix')),
        source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','ai')),
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, number)
      );
      CREATE INDEX defects_run ON defects (tenant_id, run_id);
    `,
  },
  {
    id: '018_failure_actions',
    sql: `
      -- What people did about a failure: who was told, what was re-run. The AI never acts on its own.
      CREATE TABLE failure_actions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        result_id uuid NOT NULL REFERENCES run_results(id) ON DELETE CASCADE,
        action text NOT NULL CHECK (action IN ('notify','rerun')),
        detail jsonb NOT NULL DEFAULT '{}',
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX failure_actions_result ON failure_actions (result_id);
    `,
  },
  {
    id: '019_saved_reports',
    sql: `
      -- Reports people saved, and when to email them. Recipients must be people of the workspace or its alert list.
      CREATE TABLE saved_reports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name text NOT NULL,
        report_type text NOT NULL CHECK (report_type IN ('full','execution','coverage','trend','regression','custom')),
        def jsonb NOT NULL DEFAULT '{}',
        schedule_enabled boolean NOT NULL DEFAULT false,
        time_of_day text,
        weekdays integer[] NOT NULL DEFAULT '{}',
        timezone text NOT NULL DEFAULT 'Asia/Kolkata',
        recipients jsonb NOT NULL DEFAULT '[]',
        next_send_at timestamptz,
        last_sent_at timestamptz,
        last_error text,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX saved_reports_due ON saved_reports (next_send_at) WHERE schedule_enabled;
    `,
  },
  {
    id: '020_access',
    sql: `
      -- Two more roles: QA Manager (runs the team, approves) and QA Engineer (writes cases, cannot approve).
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner','admin','qa_manager','qa_lead','qa_engineer','tester','viewer'));
      ALTER TABLE users ADD COLUMN last_login_at timestamptz;
      ALTER TABLE users ADD COLUMN disabled_by text;
      -- Two-step sign-in with an authenticator app. The secret is encrypted with the master key.
      ALTER TABLE users ADD COLUMN mfa_secret text;
      ALTER TABLE users ADD COLUMN mfa_enabled_at timestamptz;
      ALTER TABLE users ADD COLUMN mfa_recovery jsonb NOT NULL DEFAULT '[]';
      ALTER TABLE users ADD COLUMN mfa_last_step bigint NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE sessions ADD COLUMN ip text NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN user_agent text NOT NULL DEFAULT '';
      ALTER TABLE auth_tokens DROP CONSTRAINT IF EXISTS auth_tokens_purpose_check;
      ALTER TABLE auth_tokens ADD CONSTRAINT auth_tokens_purpose_check CHECK (purpose IN ('verify','reset','mfa'));

      CREATE TABLE teams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        lead_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, name)
      );
      CREATE TABLE team_members (
        team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (team_id, user_id)
      );
      -- Which applications a person or a team may see, when application-level access is on.
      CREATE TABLE app_grants (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        user_id uuid REFERENCES users(id) ON DELETE CASCADE,
        team_id uuid REFERENCES teams(id) ON DELETE CASCADE,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK ((user_id IS NULL) <> (team_id IS NULL))
      );
      CREATE UNIQUE INDEX app_grants_user ON app_grants (application_id, user_id) WHERE user_id IS NOT NULL;
      CREATE UNIQUE INDEX app_grants_team ON app_grants (application_id, team_id) WHERE team_id IS NOT NULL;
      CREATE TABLE access_policies (
        tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        body jsonb NOT NULL DEFAULT '{}',
        updated_by text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      -- Critical changes waiting for a second person.
      CREATE TABLE approval_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        action text NOT NULL,
        payload jsonb NOT NULL,
        summary text NOT NULL,
        requested_by text NOT NULL,
        requested_by_id uuid,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled','failed')),
        decided_by text,
        decided_at timestamptz,
        note text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'
      );
      CREATE INDEX approval_requests_tenant ON approval_requests (tenant_id, status, created_at DESC);
      -- Who did what. Only ever added to; nothing in the dashboard edits or deletes it.
      CREATE TABLE audit_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        at timestamptz NOT NULL DEFAULT now(),
        actor text NOT NULL DEFAULT '',
        action text NOT NULL,
        target text NOT NULL DEFAULT '',
        detail jsonb NOT NULL DEFAULT '{}',
        ip text NOT NULL DEFAULT ''
      );
      CREATE INDEX audit_events_tenant ON audit_events (tenant_id, at DESC);
    `,
  },
  {
    id: '021_settings',
    sql: `
      -- Workspace settings, one row per section. Secrets inside are sealed with the master key.
      CREATE TABLE org_settings (
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        section text NOT NULL,
        body jsonb NOT NULL DEFAULT '{}',
        updated_by text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, section)
      );
      -- An application can be tested in several environments, each at its own address.
      -- The primary one mirrors the application's own address and environment.
      CREATE TABLE app_environments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        name text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('production','uat','staging','development','other')),
        base_url text NOT NULL,
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
        notes text NOT NULL DEFAULT '',
        is_primary boolean NOT NULL DEFAULT false,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, name)
      );
      CREATE UNIQUE INDEX app_environments_primary ON app_environments (application_id) WHERE is_primary;
      INSERT INTO app_environments (tenant_id, application_id, name, kind, base_url, is_primary)
        SELECT tenant_id, id, initcap(CASE environment WHEN 'uat' THEN 'UAT' ELSE environment END), environment, base_url, true FROM applications;
      UPDATE app_environments SET name = 'UAT' WHERE name = 'Uat';
      ALTER TABLE schedules ADD COLUMN environment_id uuid REFERENCES app_environments(id) ON DELETE SET NULL;
      -- Values of the workspace's custom fields on each case.
      ALTER TABLE scenarios ADD COLUMN custom jsonb NOT NULL DEFAULT '{}';
      -- Notifications: which events go to which channel; Slack and Teams addresses sealed.
      ALTER TABLE alert_settings ADD COLUMN events jsonb;
      ALTER TABLE alert_settings ADD COLUMN slack_sealed text;
      ALTER TABLE alert_settings ADD COLUMN teams_sealed text;
      ALTER TABLE alert_settings ADD COLUMN webhook_sealed text;
      -- Every call to the AI, when the workspace keeps the AI activity log.
      CREATE TABLE ai_activity (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        at timestamptz NOT NULL DEFAULT now(),
        actor text NOT NULL DEFAULT '',
        feature text NOT NULL,
        application_id uuid REFERENCES applications(id) ON DELETE SET NULL,
        model text NOT NULL,
        input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0,
        cost numeric,
        ok boolean NOT NULL DEFAULT true
      );
      CREATE INDEX ai_activity_tenant ON ai_activity (tenant_id, at DESC);
    `,
  },
  {
    id: '022_app_setup',
    sql: `
      -- Registration details and the six-step setup of each application.
      ALTER TABLE applications DROP CONSTRAINT applications_status_check;
      ALTER TABLE applications ADD CONSTRAINT applications_status_check CHECK (status IN ('setup','active','inactive','archived'));
      ALTER TABLE applications ADD COLUMN code text NOT NULL DEFAULT '';
      ALTER TABLE applications ADD COLUMN app_type text NOT NULL DEFAULT 'web' CHECK (app_type IN ('web','mobile','api','desktop'));
      ALTER TABLE applications ADD COLUMN tech jsonb NOT NULL DEFAULT '{}';
      ALTER TABLE applications ADD COLUMN tags text[] NOT NULL DEFAULT '{}';
      ALTER TABLE applications ADD COLUMN setup jsonb NOT NULL DEFAULT '{}';
      UPDATE applications a SET code = x.code FROM (
        SELECT id, upper(left(COALESCE(NULLIF(regexp_replace(name, '[^A-Za-z0-9]', '', 'g'), ''), 'APP'), 10))
               || CASE WHEN row_number() OVER (PARTITION BY tenant_id, upper(left(COALESCE(NULLIF(regexp_replace(name, '[^A-Za-z0-9]', '', 'g'), ''), 'APP'), 10)) ORDER BY created_at) > 1
                       THEN row_number() OVER (PARTITION BY tenant_id, upper(left(COALESCE(NULLIF(regexp_replace(name, '[^A-Za-z0-9]', '', 'g'), ''), 'APP'), 10)) ORDER BY created_at)::text ELSE '' END AS code
          FROM applications) x WHERE x.id = a.id;
      CREATE UNIQUE INDEX applications_code ON applications (tenant_id, upper(code)) WHERE code <> '';
      -- A test login belongs to one environment, or (no environment) to every environment except production.
      ALTER TABLE credentials ADD COLUMN environment_id uuid REFERENCES app_environments(id) ON DELETE CASCADE;
      ALTER TABLE credentials DROP CONSTRAINT credentials_application_id_label_key;
      CREATE UNIQUE INDEX credentials_label_env ON credentials (application_id, label, COALESCE(environment_id, '00000000-0000-0000-0000-000000000000'::uuid));
      -- Logins of an application that is itself production keep working there.
      UPDATE credentials c SET environment_id = e.id FROM app_environments e
        WHERE e.application_id = c.application_id AND e.is_primary AND e.kind = 'production';
      -- Named test suites: a saved choice of cases by type, tag, module, priority or id.
      CREATE TABLE app_suites (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        filter jsonb NOT NULL DEFAULT '{}',
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (application_id, name)
      );
    `,
  },
  {
    id: '023_integrations',
    sql: `
      -- Connections to outside tools. Secrets are sealed with the master key; only a hint is kept in clear.
      CREATE TABLE integrations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        provider text NOT NULL,
        name text NOT NULL,
        status text NOT NULL DEFAULT 'setup' CHECK (status IN ('setup','connected','disconnected','error')),
        auth_method text NOT NULL DEFAULT 'token',
        config jsonb NOT NULL DEFAULT '{}',
        secret_sealed text,
        secret_hint text NOT NULL DEFAULT '',
        connected_at timestamptz,
        connected_by text NOT NULL DEFAULT '',
        rotated_at timestamptz,
        last_checked_at timestamptz,
        last_sync_at timestamptz,
        last_error text,
        failures integer NOT NULL DEFAULT 0,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, provider, name)
      );
      -- What each integration did: never secrets, never request bodies.
      CREATE TABLE integration_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        integration_id uuid NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
        at timestamptz NOT NULL DEFAULT now(),
        action text NOT NULL,
        ok boolean NOT NULL,
        status integer,
        ms integer,
        detail text NOT NULL DEFAULT '',
        actor text NOT NULL DEFAULT ''
      );
      CREATE INDEX integration_logs_by ON integration_logs (integration_id, at DESC);
      -- Test-to-issue traceability: a defect (and its case) linked to an issue in another tool.
      CREATE TABLE issue_links (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        integration_id uuid NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
        defect_id uuid REFERENCES defects(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        scenario_external_id text NOT NULL DEFAULT '',
        external_key text NOT NULL,
        external_url text NOT NULL DEFAULT '',
        external_status text NOT NULL DEFAULT '',
        done boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        synced_at timestamptz
      );
      CREATE INDEX issue_links_case ON issue_links (tenant_id, application_id, scenario_external_id);
      -- Access tokens for CI (REST API): stored as hashes, limited to starting runs and reading their results.
      CREATE TABLE ci_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name text NOT NULL,
        token_hash text NOT NULL UNIQUE,
        hint text NOT NULL,
        app_ids uuid[],
        allow_production boolean NOT NULL DEFAULT false,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz,
        last_used_at timestamptz,
        revoked_at timestamptz
      );
    `,
  },
  {
    id: '024_scheduled_testing',
    sql: `
      -- More ways to schedule, and what a schedule runs, where, and how.
      ALTER TABLE schedules DROP CONSTRAINT schedules_kind_check;
      ALTER TABLE schedules ADD CONSTRAINT schedules_kind_check CHECK (kind IN ('daily','hourly','weekly','monthly','custom','on_demand'));
      ALTER TABLE schedules ADD COLUMN trigger_kind text NOT NULL DEFAULT 'time' CHECK (trigger_kind IN ('time','ci','release','manual'));
      ALTER TABLE schedules ADD COLUMN suite text NOT NULL DEFAULT 'all';
      ALTER TABLE schedules ADD COLUMN day_of_month integer;
      ALTER TABLE schedules ADD COLUMN every_days integer;
      ALTER TABLE schedules ADD COLUMN start_date date;
      ALTER TABLE schedules ADD COLUMN retries integer NOT NULL DEFAULT 0 CHECK (retries BETWEEN 0 AND 2);
      ALTER TABLE schedules ADD COLUMN capture_evidence boolean NOT NULL DEFAULT true;
      ALTER TABLE schedules ADD COLUMN video boolean NOT NULL DEFAULT false;
      ALTER TABLE schedules ADD COLUMN generate_report boolean NOT NULL DEFAULT true;
      ALTER TABLE schedules ADD COLUMN browser text;
      ALTER TABLE schedules ADD COLUMN device text;
      ALTER TABLE schedules ADD COLUMN notify jsonb NOT NULL DEFAULT '{"success":false,"failure":true,"missed":true,"repeated":true,"repeatedAfter":3,"teamId":null}';
      -- Production runs need someone to have allowed this schedule to, by name.
      ALTER TABLE schedules ADD COLUMN allow_production boolean NOT NULL DEFAULT false;
      ALTER TABLE schedules ADD COLUMN production_confirmed_by text;
      ALTER TABLE schedules ADD COLUMN draft boolean NOT NULL DEFAULT false;
      ALTER TABLE schedules ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
      ALTER TABLE schedules ADD COLUMN updated_by text NOT NULL DEFAULT '';

      -- One row for every time a schedule was due or triggered. The unique key is the claim: two servers, a restart
      -- or a repeated trigger can never start the same slot twice.
      CREATE TABLE schedule_runs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        schedule_id uuid NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        slot_key text NOT NULL,
        trigger text NOT NULL CHECK (trigger IN ('time','ci','release','manual')),
        due_at timestamptz NOT NULL,
        started_at timestamptz,
        finished_at timestamptz,
        status text NOT NULL,
        note text NOT NULL DEFAULT '',
        actor text NOT NULL DEFAULT 'system',
        run_id uuid,
        attempts integer NOT NULL DEFAULT 1,
        counts jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (schedule_id, slot_key)
      );
      CREATE INDEX idx_schedule_runs_tenant ON schedule_runs (tenant_id, due_at DESC);
      CREATE INDEX idx_schedule_runs_schedule ON schedule_runs (schedule_id, due_at DESC);
    `,
  },
  {
    id: '025_notifications',
    sql: `
      -- The notification feed. One row per thing worth telling people. A repeat inside the de-duplication window
      -- is folded into the same row (occurrences goes up) instead of making a new one.
      CREATE TABLE notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        kind text NOT NULL,
        level text NOT NULL CHECK (level IN ('success','info','failure','warning','action')),
        severity text NOT NULL DEFAULT 'low' CHECK (severity IN ('critical','high','medium','low')),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        application_id uuid REFERENCES applications(id) ON DELETE CASCADE,
        run_id uuid,
        ref text NOT NULL DEFAULT '',
        link text NOT NULL DEFAULT '',
        rule_id uuid,
        dedupe_key text NOT NULL DEFAULT '',
        occurrences integer NOT NULL DEFAULT 1,
        resolved_at timestamptz,
        resolved_by text
      );
      CREATE INDEX idx_notifications_tenant ON notifications (tenant_id, last_seen_at DESC);
      CREATE INDEX idx_notifications_dedupe ON notifications (tenant_id, dedupe_key, last_seen_at DESC) WHERE dedupe_key <> '';

      -- Read marks are per person.
      CREATE TABLE notification_reads (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
        read_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, notification_id)
      );

      CREATE TABLE alert_rules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('run_failed','high_failure_rate','run_delay','new_defect','env_unavailable','scheduled_missed')),
        name text NOT NULL,
        params jsonb NOT NULL DEFAULT '{}',
        severity text NOT NULL CHECK (severity IN ('critical','high','medium','low')),
        enabled boolean NOT NULL DEFAULT true,
        channels jsonb NOT NULL DEFAULT '{}',
        app_ids uuid[],
        created_by text NOT NULL DEFAULT '',
        updated_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_alert_rules_tenant ON alert_rules (tenant_id, kind);

      -- What was sent, to which channel, and what happened. Queued rows wait for their group window or the daily digest.
      CREATE TABLE notification_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        notification_id uuid REFERENCES notifications(id) ON DELETE CASCADE,
        channel text NOT NULL CHECK (channel IN ('email','slack','teams','webhook','sms')),
        target text NOT NULL DEFAULT '',
        recipients jsonb NOT NULL DEFAULT '[]',
        mode text NOT NULL CHECK (mode IN ('immediate','group','digest','manual','summary')),
        status text NOT NULL CHECK (status IN ('queued','sent','failed','deduplicated')),
        error text NOT NULL DEFAULT '',
        batch_id uuid,
        attempts integer NOT NULL DEFAULT 0,
        due_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz,
        subject text NOT NULL DEFAULT ''
      );
      CREATE INDEX idx_deliveries_tenant ON notification_deliveries (tenant_id, created_at DESC);
      CREATE INDEX idx_deliveries_queue ON notification_deliveries (status, mode, due_at) WHERE status = 'queued';

      CREATE TABLE notification_settings (
        tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        routing jsonb NOT NULL DEFAULT '{}',
        dedupe_minutes integer NOT NULL DEFAULT 30 CHECK (dedupe_minutes BETWEEN 0 AND 1440),
        digest jsonb NOT NULL DEFAULT '{}',
        weekly jsonb NOT NULL DEFAULT '{}',
        updated_by text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE notification_prefs (
        user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        prefs jsonb NOT NULL DEFAULT '{}',
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      -- A weekly summary or a daily digest is claimed here first, so a restart or a second server never sends it twice.
      CREATE TABLE notification_periods (
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        kind text NOT NULL,
        period text NOT NULL,
        sent_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, kind, period)
      );

      -- Whether each environment answered its last health check.
      CREATE TABLE environment_health (
        environment_id uuid PRIMARY KEY REFERENCES app_environments(id) ON DELETE CASCADE,
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'up' CHECK (status IN ('up','down')),
        consecutive_failures integer NOT NULL DEFAULT 0,
        last_checked_at timestamptz,
        last_change_at timestamptz,
        last_error text NOT NULL DEFAULT '',
        http_status integer
      );
    `,
  },
  {
    id: '026_billing',
    sql: `
      CREATE TABLE subscriptions (
        tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        plan text NOT NULL CHECK (plan IN ('starter','professional','business','enterprise')),
        status text NOT NULL CHECK (status IN ('trial','active','expired','cancelled')),
        cycle text NOT NULL DEFAULT 'monthly' CHECK (cycle IN ('monthly','annual')),
        period_start timestamptz NOT NULL,
        period_end timestamptz NOT NULL,
        pending_plan text CHECK (pending_plan IN ('starter','professional','business')),
        pending_cycle text CHECK (pending_cycle IN ('monthly','annual')),
        alerts_on boolean NOT NULL DEFAULT true,
        thresholds jsonb NOT NULL DEFAULT '[80,90,100]',
        payment_method jsonb NOT NULL DEFAULT '{}',
        billing jsonb NOT NULL DEFAULT '{}',
        updated_by text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE subscription_addons (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('executions','ai','parallel','users')),
        quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
        added_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        removed_at timestamptz
      );
      CREATE INDEX subscription_addons_tenant ON subscription_addons (tenant_id) WHERE removed_at IS NULL;
      CREATE TABLE invoices (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        number integer NOT NULL,
        period_start timestamptz NOT NULL,
        period_end timestamptz NOT NULL,
        plan text NOT NULL,
        items jsonb NOT NULL DEFAULT '[]',
        subtotal integer NOT NULL,
        gst integer NOT NULL,
        total integer NOT NULL,
        status text NOT NULL DEFAULT 'due' CHECK (status IN ('due','paid','void')),
        billing jsonb NOT NULL DEFAULT '{}',
        issued_at timestamptz NOT NULL DEFAULT now(),
        due_at timestamptz NOT NULL,
        paid_at timestamptz,
        payment_ref text NOT NULL DEFAULT '',
        UNIQUE (tenant_id, number),
        UNIQUE (tenant_id, period_start)
      );
    `,
  },
];

export async function migrate(db: Db): Promise<string[]> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const done = new Set(
    (await db.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id),
  );
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.id)) continue;
    await db.tx(async (t) => {
      await t.exec(m.sql);
      await t.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
    applied.push(m.id);
  }
  return applied;
}
