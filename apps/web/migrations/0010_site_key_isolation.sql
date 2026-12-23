CREATE TABLE sites_next (
    domain TEXT NOT NULL,
    tracker_id TEXT NOT NULL UNIQUE,
    timezone TEXT NOT NULL DEFAULT 'Etc/UTC',
    tracker_script_configuration TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    site_key TEXT,
    owner_id TEXT REFERENCES user(id) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO sites_next (domain, tracker_id, timezone, tracker_script_configuration, created_at, updated_at, site_key, owner_id)
SELECT domain, tracker_id, timezone, tracker_script_configuration, created_at, updated_at, COALESCE(site_key, domain), owner_id
FROM sites;
--> statement-breakpoint
CREATE UNIQUE INDEX sites_next_key ON sites_next (site_key);
--> statement-breakpoint
CREATE TABLE custom_properties_next (
    site_id TEXT NOT NULL REFERENCES sites_next(site_key) ON DELETE CASCADE,
    property TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (site_id, property)
);
--> statement-breakpoint
INSERT INTO custom_properties_next
SELECT (SELECT COALESCE(site_key, domain) FROM sites WHERE domain = p.site_id), p.property, p.created_at
FROM custom_properties p;
--> statement-breakpoint
UPDATE goals
SET site_id = (SELECT COALESCE(site_key, domain) FROM sites WHERE domain = goals.site_id)
WHERE EXISTS (SELECT 1 FROM sites WHERE domain = goals.site_id);
--> statement-breakpoint
DROP TABLE custom_properties;
--> statement-breakpoint
DROP TABLE sites;
--> statement-breakpoint
ALTER TABLE sites_next RENAME TO sites;
--> statement-breakpoint
CREATE UNIQUE INDEX sites_site_key_idx ON sites (site_key);
--> statement-breakpoint
DROP INDEX sites_next_key;
--> statement-breakpoint
CREATE UNIQUE INDEX sites_owner_domain_idx ON sites (owner_id, domain);
--> statement-breakpoint
CREATE INDEX sites_domain_idx ON sites (domain);
--> statement-breakpoint
CREATE INDEX sites_created_at_idx ON sites (created_at, domain);
--> statement-breakpoint
ALTER TABLE custom_properties_next RENAME TO custom_properties;
--> statement-breakpoint
CREATE INDEX custom_properties_site_id_idx ON custom_properties (site_id);
--> statement-breakpoint
CREATE TABLE site_tombstones_next (
    domain TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    site_key TEXT UNIQUE,
    tracker_id TEXT UNIQUE,
    owner_id TEXT
);
--> statement-breakpoint
INSERT INTO site_tombstones_next (domain, deleted_at, site_key)
SELECT domain, deleted_at, COALESCE(site_key, domain) FROM site_tombstones;
--> statement-breakpoint
DROP TABLE site_tombstones;
--> statement-breakpoint
ALTER TABLE site_tombstones_next RENAME TO site_tombstones;
--> statement-breakpoint
CREATE INDEX site_tombstones_domain_owner_idx ON site_tombstones (domain, owner_id);
--> statement-breakpoint
CREATE TRIGGER sites_default_site_key AFTER INSERT ON sites
WHEN NEW.site_key IS NULL
BEGIN
  UPDATE sites SET site_key = NEW.domain WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER site_tombstones_default_site_key AFTER INSERT ON site_tombstones
WHEN NEW.site_key IS NULL
BEGIN
  UPDATE site_tombstones SET site_key = NEW.domain WHERE rowid = NEW.rowid;
END;
