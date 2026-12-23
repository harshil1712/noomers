CREATE TABLE saved_funnels (
  site_id TEXT NOT NULL REFERENCES sites(site_key) ON DELETE CASCADE,
  name TEXT NOT NULL,
  steps TEXT NOT NULL,
  PRIMARY KEY (site_id, name)
);
