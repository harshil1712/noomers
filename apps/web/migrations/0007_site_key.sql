ALTER TABLE sites ADD COLUMN site_key TEXT;
UPDATE sites SET site_key = domain WHERE site_key IS NULL;
CREATE UNIQUE INDEX sites_site_key_idx ON sites (site_key);

ALTER TABLE site_tombstones ADD COLUMN site_key TEXT;
UPDATE site_tombstones SET site_key = domain WHERE site_key IS NULL;

CREATE TRIGGER sites_default_site_key AFTER INSERT ON sites
WHEN NEW.site_key IS NULL
BEGIN
  UPDATE sites SET site_key = NEW.domain WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER site_tombstones_default_site_key AFTER INSERT ON site_tombstones
WHEN NEW.site_key IS NULL
BEGIN
  UPDATE site_tombstones SET site_key = NEW.domain WHERE rowid = NEW.rowid;
END;
