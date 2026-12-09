ALTER TABLE sites ADD COLUMN site_key TEXT;
UPDATE sites SET site_key = domain WHERE site_key IS NULL;
CREATE UNIQUE INDEX sites_site_key_idx ON sites (site_key);

ALTER TABLE site_tombstones ADD COLUMN site_key TEXT;
UPDATE site_tombstones SET site_key = domain WHERE site_key IS NULL;
