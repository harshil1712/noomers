ALTER TABLE sites ADD COLUMN owner_id TEXT REFERENCES user(id) ON DELETE SET NULL;
--> statement-breakpoint
UPDATE sites
SET owner_id = (
  SELECT id FROM user
  WHERE role = 'admin' AND email_verified = 1 AND COALESCE(banned, 0) = 0
)
WHERE (SELECT COUNT(*) FROM user WHERE role = 'admin') = 1;
--> statement-breakpoint
CREATE INDEX sites_owner_domain_idx ON sites(owner_id, domain);
--> statement-breakpoint
CREATE INDEX api_keys_creator_created_idx ON api_keys(created_by, created_at);
