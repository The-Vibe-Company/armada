\set ON_ERROR_STOP on
SET SESSION lock_timeout = '5s'; SET SESSION statement_timeout = '30s'; SET SESSION idle_in_transaction_session_timeout = '30s';
DO $lock$ BEGIN
  IF pg_catalog.pg_is_in_recovery() THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:NOT_PRIMARY'; END IF;
  IF NOT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('armada.release.14.29.2.jobs_sandbox_hash_idx', 0)) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:ADVISORY_LOCK_BUSY'; END IF;
END; $lock$;
BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY;
SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
DO $pre$ DECLARE
  v_stmts text[] := ARRAY['begin', 'set local lock_timeout = ''150ms''', 'set local statement_timeout = ''500ms''', E'create index jobs_sandbox_hash_idx\n  on public.jobs using hash (sandbox_id)\n  where sandbox_id is not null', 'commit']::text[];
  v_def text := 'CREATE INDEX jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE (sandbox_id IS NOT NULL)';
  v_jobs record; v_hist record; v_pred record; v_target record; v_has_history boolean; v_obj record; v_idx record;
BEGIN
  IF pg_catalog.pg_is_in_recovery() THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:NOT_PRIMARY'; END IF;
  IF pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NULL THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_TABLE_INVALID'; END IF;
  -- Exclude an uncommitted history edit, including on the verify-only path.
  LOCK TABLE supabase_migrations.schema_migrations IN SHARE MODE NOWAIT;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations' AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AND (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND ((a.attname = 'version' AND a.atttypid = 'pg_catalog.text'::regtype) OR (a.attname = 'name' AND a.atttypid = 'pg_catalog.text'::regtype) OR (a.attname = 'statements' AND a.atttypid = 'pg_catalog.text[]'::regtype))) = 3) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_TABLE_INVALID'; END IF;
  SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, c.relowner INTO v_jobs FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'jobs';
  IF NOT FOUND OR v_jobs.relkind <> 'r' OR v_jobs.relpersistence <> 'p' OR v_jobs.relispartition THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:JOBS_TABLE_INVALID'; END IF;
  IF pg_catalog.pg_get_userbyid(v_jobs.relowner) <> current_user THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:UNEXPECTED_OWNERSHIP'; END IF;
  LOCK TABLE public.jobs IN SHARE UPDATE EXCLUSIVE MODE;
  SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, c.relowner, c.reltablespace, a.attnum, a.atttypid INTO v_jobs FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'sandbox_id' AND a.attnum > 0 AND NOT a.attisdropped WHERE n.nspname = 'public' AND c.relname = 'jobs';
  IF NOT FOUND OR v_jobs.relkind <> 'r' OR v_jobs.relpersistence <> 'p' OR v_jobs.relispartition OR v_jobs.attnum IS NULL OR v_jobs.atttypid <> 'pg_catalog.uuid'::regtype THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:JOBS_TABLE_INVALID'; END IF;
  IF pg_catalog.pg_get_userbyid(v_jobs.relowner) <> current_user THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:UNEXPECTED_OWNERSHIP'; END IF;
  SELECT count(*) AS total, count(DISTINCT version) AS dist, COALESCE(bool_and(version IS NOT NULL AND version ~ '^[0-9]{14}$'), false) AS ok INTO v_hist FROM supabase_migrations.schema_migrations;
  SELECT count(*) AS cnt, max(version) AS mx, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(pg_catalog.string_agg(version, ',' ORDER BY version COLLATE "C"), ''), 'UTF8')), 'hex') AS digest INTO v_pred FROM supabase_migrations.schema_migrations WHERE version <> '20261227121109';
  IF NOT v_hist.ok OR v_hist.total <> v_hist.dist OR v_pred.cnt <> 325 OR v_pred.mx <> '20261226174111' OR v_pred.digest <> 'af679c1219720ee9aff1c2e481e8c4f766e92d4c1bd4bb51b1278aa5c6c1dc2b' THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_DRIFT'; END IF;
  SELECT count(*) AS cnt, COALESCE(bool_and(name = 'jobs_sandbox_hash_idx' AND statements = v_stmts), false) AS exact INTO v_target FROM supabase_migrations.schema_migrations WHERE version = '20261227121109';
  IF v_target.cnt = 0 THEN v_has_history := false; ELSIF v_target.cnt = 1 AND v_target.exact THEN v_has_history := true; ELSE RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:TARGET_HISTORY_MISMATCH'; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index x WHERE x.indrelid = v_jobs.oid AND (NOT x.indisready OR NOT x.indislive OR NOT x.indisvalid)) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INVALID_OR_UNREADY_INDEX'; END IF;
  SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, c.relowner, c.reltablespace, c.reloptions, c.relam INTO v_obj FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'jobs_sandbox_hash_idx';
  IF NOT FOUND THEN
    IF v_has_history THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:MISSING_INDEX_WITH_HISTORY'; END IF;
    PERFORM pg_catalog.set_config('armada_online_index.need_build', 'on', false), pg_catalog.set_config('armada_online_index.need_record', 'on', false), pg_catalog.set_config('armada_online_index.ok_status', 'CREATED_AND_RECORDED', false); RETURN;
  END IF;
  IF v_obj.relkind <> 'i' THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:OBJECT_CONFLICT'; END IF;
  SELECT i.indrelid, i.indnatts, i.indnkeyatts, i.indisunique, i.indisprimary, i.indisexclusion, i.indnullsnotdistinct, i.indisready, i.indislive, i.indisvalid, i.indexprs, i.indpred, i.indkey, i.indclass, i.indcollation, i.indoption, am.amname, opc.opcname, opcn.nspname AS opc_schema, opc.opcmethod, opc.opcdefault, EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = v_obj.oid) AS has_con INTO v_idx FROM pg_catalog.pg_index i JOIN pg_catalog.pg_am am ON am.oid = v_obj.relam LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = i.indclass[0] LEFT JOIN pg_catalog.pg_namespace opcn ON opcn.oid = opc.opcnamespace WHERE i.indexrelid = v_obj.oid;
  IF NOT FOUND OR v_idx.indrelid <> v_jobs.oid THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:OBJECT_CONFLICT'; END IF;
  IF v_obj.relowner <> v_jobs.relowner OR pg_catalog.pg_get_userbyid(v_obj.relowner) <> current_user THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:UNEXPECTED_OWNERSHIP'; END IF;
  IF NOT v_idx.indisready OR NOT v_idx.indislive OR NOT v_idx.indisvalid THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INVALID_OR_UNREADY_INDEX'; END IF;
  IF v_obj.relpersistence <> 'p' OR v_obj.relispartition OR v_obj.reloptions IS NOT NULL OR v_obj.reltablespace <> 0 OR v_obj.reltablespace <> v_jobs.reltablespace OR v_idx.indisunique OR v_idx.indisprimary OR v_idx.indisexclusion OR v_idx.indnullsnotdistinct OR v_idx.has_con OR v_idx.amname <> 'hash' OR v_idx.indnatts <> 1 OR v_idx.indnkeyatts <> 1 OR pg_catalog.array_length(v_idx.indkey::int2[], 1) <> 1 OR v_idx.indkey[0] <> v_jobs.attnum OR pg_catalog.array_length(v_idx.indclass::oid[], 1) <> 1 OR v_idx.opcname IS DISTINCT FROM 'uuid_ops' OR v_idx.opc_schema IS DISTINCT FROM 'pg_catalog' OR v_idx.opcmethod IS DISTINCT FROM v_obj.relam OR COALESCE(v_idx.opcdefault, false) IS NOT TRUE OR pg_catalog.array_length(v_idx.indcollation::oid[], 1) <> 1 OR v_idx.indcollation[0] <> 0 OR pg_catalog.array_length(v_idx.indoption::int2[], 1) <> 1 OR v_idx.indoption[0] <> 0 OR v_idx.indexprs IS NOT NULL OR v_idx.indpred IS NULL OR pg_catalog.pg_get_expr(v_idx.indpred, v_idx.indrelid) <> '(sandbox_id IS NOT NULL)' OR pg_catalog.pg_get_indexdef(v_obj.oid) <> v_def THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INDEX_DEFINITION_MISMATCH'; END IF;
  PERFORM pg_catalog.set_config('armada_online_index.need_build', 'off', false), pg_catalog.set_config('armada_online_index.need_record', CASE WHEN v_has_history THEN 'off' ELSE 'on' END, false), pg_catalog.set_config('armada_online_index.ok_status', CASE WHEN v_has_history THEN 'ALREADY_VERIFIED' ELSE 'ADOPTED_AND_RECORDED' END, false);
END; $pre$; COMMIT;
SELECT pg_catalog.current_setting('armada_online_index.need_build') AS need_build, pg_catalog.current_setting('armada_online_index.need_record') AS need_record, pg_catalog.current_setting('armada_online_index.ok_status') AS ok_status \gset
\if :need_build
SET SESSION lock_timeout = '2min'; SET SESSION statement_timeout = '15min';
CREATE INDEX CONCURRENTLY jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE sandbox_id IS NOT NULL;
SET SESSION lock_timeout = '5s'; SET SESSION statement_timeout = '30s';
\endif
\if :need_record
BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
LOCK TABLE public.jobs IN SHARE UPDATE EXCLUSIVE MODE; LOCK TABLE supabase_migrations.schema_migrations IN EXCLUSIVE MODE NOWAIT;
DO $record$ DECLARE
  v_stmts text[] := ARRAY['begin', 'set local lock_timeout = ''150ms''', 'set local statement_timeout = ''500ms''', E'create index jobs_sandbox_hash_idx\n  on public.jobs using hash (sandbox_id)\n  where sandbox_id is not null', 'commit']::text[];
  v_def text := 'CREATE INDEX jobs_sandbox_hash_idx ON public.jobs USING hash (sandbox_id) WHERE (sandbox_id IS NOT NULL)';
  v_jobs record; v_hist record; v_pred record; v_obj record; v_idx record;
BEGIN
  IF pg_catalog.pg_is_in_recovery() THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:NOT_PRIMARY'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations' AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AND (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND ((a.attname = 'version' AND a.atttypid = 'pg_catalog.text'::regtype) OR (a.attname = 'name' AND a.atttypid = 'pg_catalog.text'::regtype) OR (a.attname = 'statements' AND a.atttypid = 'pg_catalog.text[]'::regtype))) = 3) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_TABLE_INVALID'; END IF;
  IF (SELECT c.relkind FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('public.jobs_sandbox_hash_idx')) IS DISTINCT FROM 'i' THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:BUILD_VERIFICATION_FAILED'; END IF;
  IF pg_catalog.obj_description(pg_catalog.to_regclass('public.jobs_sandbox_hash_idx'), 'pg_class') IS NOT NULL THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INDEX_DEFINITION_MISMATCH'; END IF;
  -- LOCK TABLE rejects indexes. This no-op holds SHARE UPDATE EXCLUSIVE on the index until COMMIT, so it blocks a rename but not job writers.
  COMMENT ON INDEX public.jobs_sandbox_hash_idx IS NULL;
  SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, c.relowner, c.reltablespace, a.attnum, a.atttypid INTO v_jobs FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'sandbox_id' AND a.attnum > 0 AND NOT a.attisdropped WHERE n.nspname = 'public' AND c.relname = 'jobs';
  IF NOT FOUND OR v_jobs.relkind <> 'r' OR v_jobs.relpersistence <> 'p' OR v_jobs.relispartition OR v_jobs.attnum IS NULL OR v_jobs.atttypid <> 'pg_catalog.uuid'::regtype THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:JOBS_TABLE_INVALID'; END IF;
  IF pg_catalog.pg_get_userbyid(v_jobs.relowner) <> current_user THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:UNEXPECTED_OWNERSHIP'; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index x WHERE x.indrelid = v_jobs.oid AND (NOT x.indisready OR NOT x.indislive OR NOT x.indisvalid)) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INVALID_OR_UNREADY_INDEX'; END IF;
  SELECT c.oid, c.relkind, c.relpersistence, c.relispartition, c.relowner, c.reltablespace, c.reloptions, c.relam INTO v_obj FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'jobs_sandbox_hash_idx';
  IF NOT FOUND OR v_obj.relkind <> 'i' THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:BUILD_VERIFICATION_FAILED'; END IF;
  SELECT i.indrelid, i.indnatts, i.indnkeyatts, i.indisunique, i.indisprimary, i.indisexclusion, i.indnullsnotdistinct, i.indisready, i.indislive, i.indisvalid, i.indexprs, i.indpred, i.indkey, i.indclass, i.indcollation, i.indoption, am.amname, opc.opcname, opcn.nspname AS opc_schema, opc.opcmethod, opc.opcdefault, EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = v_obj.oid) AS has_con INTO v_idx FROM pg_catalog.pg_index i JOIN pg_catalog.pg_am am ON am.oid = v_obj.relam LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = i.indclass[0] LEFT JOIN pg_catalog.pg_namespace opcn ON opcn.oid = opc.opcnamespace WHERE i.indexrelid = v_obj.oid;
  IF NOT FOUND OR v_idx.indrelid <> v_jobs.oid THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:OBJECT_CONFLICT'; END IF;
  IF v_obj.relowner <> v_jobs.relowner OR pg_catalog.pg_get_userbyid(v_obj.relowner) <> current_user THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:UNEXPECTED_OWNERSHIP'; END IF;
  IF NOT v_idx.indisready OR NOT v_idx.indislive OR NOT v_idx.indisvalid THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INVALID_OR_UNREADY_INDEX'; END IF;
  IF v_obj.relpersistence <> 'p' OR v_obj.relispartition OR v_obj.reloptions IS NOT NULL OR v_obj.reltablespace <> 0 OR v_obj.reltablespace <> v_jobs.reltablespace OR v_idx.indisunique OR v_idx.indisprimary OR v_idx.indisexclusion OR v_idx.indnullsnotdistinct OR v_idx.has_con OR v_idx.amname <> 'hash' OR v_idx.indnatts <> 1 OR v_idx.indnkeyatts <> 1 OR pg_catalog.array_length(v_idx.indkey::int2[], 1) <> 1 OR v_idx.indkey[0] <> v_jobs.attnum OR pg_catalog.array_length(v_idx.indclass::oid[], 1) <> 1 OR v_idx.opcname IS DISTINCT FROM 'uuid_ops' OR v_idx.opc_schema IS DISTINCT FROM 'pg_catalog' OR v_idx.opcmethod IS DISTINCT FROM v_obj.relam OR COALESCE(v_idx.opcdefault, false) IS NOT TRUE OR pg_catalog.array_length(v_idx.indcollation::oid[], 1) <> 1 OR v_idx.indcollation[0] <> 0 OR pg_catalog.array_length(v_idx.indoption::int2[], 1) <> 1 OR v_idx.indoption[0] <> 0 OR v_idx.indexprs IS NOT NULL OR v_idx.indpred IS NULL OR pg_catalog.pg_get_expr(v_idx.indpred, v_idx.indrelid) <> '(sandbox_id IS NOT NULL)' OR pg_catalog.pg_get_indexdef(v_obj.oid) <> v_def THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:INDEX_DEFINITION_MISMATCH'; END IF;
  SELECT count(*) AS total, count(DISTINCT version) AS dist, COALESCE(bool_and(version IS NOT NULL AND version ~ '^[0-9]{14}$'), false) AS ok INTO v_hist FROM supabase_migrations.schema_migrations;
  IF NOT v_hist.ok OR v_hist.total <> v_hist.dist THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_DRIFT'; END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261227121109') THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_WRITE_CONFLICT'; END IF;
  SELECT count(*) AS cnt, max(version) AS mx, pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(pg_catalog.string_agg(version, ',' ORDER BY version COLLATE "C"), ''), 'UTF8')), 'hex') AS digest INTO v_pred FROM supabase_migrations.schema_migrations WHERE version <> '20261227121109';
  IF v_pred.cnt <> 325 OR v_pred.mx <> '20261226174111' OR v_pred.digest <> 'af679c1219720ee9aff1c2e481e8c4f766e92d4c1bd4bb51b1278aa5c6c1dc2b' THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_DRIFT'; END IF;
  INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ('20261227121109', 'jobs_sandbox_hash_idx', v_stmts);
  IF (SELECT count(*) FROM supabase_migrations.schema_migrations) <> 326 OR NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261227121109' AND name = 'jobs_sandbox_hash_idx' AND statements = v_stmts) THEN RAISE EXCEPTION 'ARMADA_ONLINE_INDEX_ERR:HISTORY_WRITE_CONFLICT'; END IF;
END; $record$; COMMIT;
\endif
SELECT 'ARMADA_ONLINE_INDEX_OK:' || pg_catalog.current_setting('armada_online_index.ok_status');
