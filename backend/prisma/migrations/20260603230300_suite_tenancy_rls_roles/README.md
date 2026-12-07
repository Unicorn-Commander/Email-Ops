# Runtime RLS posture correction

The Phase 1 rollout header in `migration.sql` is historical. Production and
dogfood now connect as `email_ops_app` with `NOBYPASSRLS`; the workspace
policies are active. The invitation policy is planned for the follow-up
`20261207193000_invitations_rls` migration, after the invitation call-site
release is live.

The applied SQL is immutable, so this note supersedes the old header without
changing its migration checksum.
