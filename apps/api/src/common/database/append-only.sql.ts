/**
 * Database-level protection for the append-only audit history. Applied by a custom migration and by
 * the test schema setup. TRUNCATE is still possible for an operator with table ownership (test resets).
 */
export const AUDIT_APPEND_ONLY_SQL = `
CREATE OR REPLACE FUNCTION forgeops_reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION forgeops_reject_audit_mutation();
`;

/** Published workflow versions are immutable (ADR-005): reject UPDATE and DELETE of PUBLISHED rows. */
export const WORKFLOW_VERSION_IMMUTABLE_SQL = `
CREATE OR REPLACE FUNCTION forgeops_reject_published_version_mutation() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'PUBLISHED' THEN
    RAISE EXCEPTION 'published workflow versions are immutable';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS workflow_versions_immutable ON workflow_versions;
CREATE TRIGGER workflow_versions_immutable
  BEFORE UPDATE OR DELETE ON workflow_versions
  FOR EACH ROW EXECUTE FUNCTION forgeops_reject_published_version_mutation();
`;
