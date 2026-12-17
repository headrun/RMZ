-- A logical restore assigns new OIDs. Compare definitions by name, including
-- column grants, owners, indexes, triggers and the complete RLS expressions.
-- PostgreSQL expands tuple equality into AND terms on dump. Reparse each
-- predicate through a temporary view so grouping is canonical on both sides.
CREATE FUNCTION pg_temp.normalized(tbl text, predicate text)
RETURNS text STRICT LANGUAGE plpgsql AS $$
DECLARE definition text;
BEGIN
  EXECUTE format('CREATE TEMP VIEW predicate_probe AS SELECT (%s) AS expression FROM public.%I',predicate,tbl);
  definition := pg_get_viewdef('pg_temp.predicate_probe'::regclass, false);
  DROP VIEW pg_temp.predicate_probe;
  RETURN definition;
END
$$;

CREATE TEMP VIEW schema_probe AS
SELECT c.relname AS name,
       pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
       c.relkind, c.relacl::text AS grants,
       (SELECT jsonb_agg(to_jsonb(p) || jsonb_build_object(
                 'qual',pg_temp.normalized(p.tablename,p.qual),
                 'with_check',pg_temp.normalized(p.tablename,p.with_check)
               ) ORDER BY policyname)
        FROM pg_policies p WHERE p.tablename=c.relname AND p.schemaname='public') AS policies,
       (SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),
                a.attnotnull,a.attidentity,a.attgenerated,a.attacl::text,
                pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
       (SELECT jsonb_agg(jsonb_build_array(conname,contype,convalidated,connoinherit,
                 CASE WHEN contype='c' THEN pg_temp.normalized(c.relname,pg_get_expr(conbin,conrelid))
                      ELSE pg_get_constraintdef(oid) END) ORDER BY conname)
        FROM pg_constraint WHERE conrelid=c.oid) AS constraints,
       (SELECT jsonb_agg(indexdef ORDER BY indexname) FROM pg_indexes
        WHERE schemaname='public' AND tablename=c.relname) AS indexes,
       (SELECT jsonb_agg(jsonb_build_array(pg_get_triggerdef(oid),tgenabled) ORDER BY tgname)
        FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal) AS triggers
FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p');

CREATE TEMP VIEW other_objects AS
SELECT
  (SELECT jsonb_agg(jsonb_build_array(pg_get_functiondef(p.oid),pg_get_userbyid(p.proowner),
                p.proacl::text) ORDER BY p.oid::regprocedure::text)
   FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind='f'
     AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')) AS functions,
  (SELECT jsonb_agg(jsonb_build_array(t.typname,t.typtype,pg_get_userbyid(t.typowner),t.typacl::text,
             format_type(t.typbasetype,t.typtypmod),t.typnotnull,t.typdefault,
             (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid),
             (SELECT jsonb_agg(jsonb_build_array(conname,pg_get_constraintdef(oid),convalidated) ORDER BY conname)
              FROM pg_constraint WHERE contypid=t.oid)) ORDER BY t.typname)
   FROM pg_type t WHERE t.typnamespace='public'::regnamespace AND t.typtype IN ('d','e')) AS domains_and_enums,
  (SELECT jsonb_agg(jsonb_build_array(extname,extversion) ORDER BY extname) FROM pg_extension) AS extensions,
  (SELECT nspacl::text FROM pg_namespace WHERE nspname='public') AS schema_grants,
  (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS database_grants;
