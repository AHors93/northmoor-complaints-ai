-- Who can read what, enforced inside Postgres at query time.
--
-- The application connects as northmoor_app and, in each transaction, sets app.identity to a token
-- it signed with a key only it and this database hold. The policies read the identity through
-- app.current_identity(), which checks the signature, so SQL typed by hand through the app role
-- can't claim another role or team.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'northmoor_app') THEN
    -- Login and password are set per environment, never in a migration.
    CREATE ROLE northmoor_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

CREATE SCHEMA app_private;
REVOKE ALL ON SCHEMA app_private FROM PUBLIC;

CREATE TABLE app_private.identity_key (
  id  integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  key bytea   NOT NULL CHECK (octet_length(key) >= 32)
);

CREATE SCHEMA app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;

-- Returns the verified identity, or null when none is set. A token that is malformed, forged or
-- expired is an error, not "no identity", so a bug is loud instead of silently empty.
CREATE FUNCTION app.current_identity() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  token       text := current_setting('app.identity', true);
  payload_hex text;
  sig_hex     text;
  signing_key bytea;
  payload     jsonb;
BEGIN
  IF token IS NULL OR token = '' THEN
    RETURN NULL;
  END IF;
  payload_hex := split_part(token, '.', 1);
  sig_hex := split_part(token, '.', 2);
  IF payload_hex !~ '^([0-9a-f]{2})+$' OR sig_hex !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'identity token is malformed' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  SELECT k.key INTO signing_key FROM app_private.identity_key k;
  IF signing_key IS NULL THEN
    RAISE EXCEPTION 'no identity key is installed' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  IF public.hmac(decode(payload_hex, 'hex'), signing_key, 'sha256') <> decode(sig_hex, 'hex') THEN
    RAISE EXCEPTION 'identity token signature is invalid' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  payload := convert_from(decode(payload_hex, 'hex'), 'UTF8')::jsonb;
  IF (payload ->> 'exp')::bigint < extract(epoch FROM clock_timestamp()) THEN
    RAISE EXCEPTION 'identity token has expired' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  RETURN payload;
END
$$;

CREATE FUNCTION app.current_role_name() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT app.current_identity() ->> 'role' $$;

CREATE FUNCTION app.current_team() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT app.current_identity() ->> 'team' $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO northmoor_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO northmoor_app;

GRANT USAGE ON SCHEMA rag TO northmoor_app;
GRANT SELECT ON rag.documents, rag.chunks, rag.cases TO northmoor_app;

ALTER TABLE rag.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE rag.cases ENABLE ROW LEVEL SECURITY;

-- The sub-selects run once per query instead of once per row.
CREATE POLICY documents_by_role ON rag.documents FOR SELECT TO northmoor_app USING (
  (SELECT app.current_role_name()) = 'team_lead'
  OR (access_level = 'all' AND (SELECT app.current_role_name()) = 'case_handler')
);

-- A chunk is visible when its document is: the documents policy is the single source of truth.
CREATE POLICY chunks_by_document ON rag.chunks FOR SELECT TO northmoor_app USING (
  EXISTS (SELECT FROM rag.documents d WHERE d.id = chunks.doc_id AND d.version = chunks.version)
);

CREATE POLICY cases_by_team ON rag.cases FOR SELECT TO northmoor_app USING (
  (SELECT app.current_role_name()) IN ('case_handler', 'team_lead')
  AND team = (SELECT app.current_team())
);
