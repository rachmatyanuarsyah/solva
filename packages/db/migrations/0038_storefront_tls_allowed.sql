-- 0038 — Izin sertifikat TLS on-demand (ADR-0050, kontrak r1a 19 §4, DEC-R1A-159).
--
-- Caddy bertanya sebelum ada konteks tenant, dan domain yang ditanyakan boleh masih
-- VERIFIED. Fungsi hanya mengembalikan boolean. Pemilik solva_resolver (NOLOGIN BYPASSRLS),
-- search_path terkunci, EXECUTE hanya app_rw; terdaftar di SECDEF_ALLOWLIST (schema-lint).
BEGIN;

CREATE OR REPLACE FUNCTION storefront_domain_tls_allowed(p_host text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM storefront_domains d
      JOIN storefronts s ON s.tenant_id = d.tenant_id
                        AND s.company_id = d.company_id
                        AND s.id = d.storefront_id
      JOIN companies c   ON c.tenant_id = s.tenant_id AND c.id = s.company_id
      JOIN tenants t     ON t.id = s.tenant_id
     WHERE d.domain = lower(p_host)
       AND d.status IN ('VERIFIED', 'ACTIVE')
       AND s.status = 'ACTIVE'
       AND c.status = 'ACTIVE'
       AND t.status IN ('ACTIVE', 'SUSPENDED', 'OFFBOARDING')
  );
$$;

-- SELECT pada keempat tabel sudah diberikan 0015; ditegaskan ulang agar berkas ini mandiri.
GRANT USAGE ON SCHEMA public TO solva_resolver;
GRANT SELECT ON storefront_domains, storefronts, companies, tenants TO solva_resolver;

ALTER FUNCTION storefront_domain_tls_allowed(text) OWNER TO solva_resolver;
REVOKE ALL ON FUNCTION storefront_domain_tls_allowed(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT EXECUTE ON FUNCTION storefront_domain_tls_allowed(text) TO app_rw;
  END IF;
END;
$$;

COMMIT;
