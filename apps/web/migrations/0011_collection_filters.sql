ALTER TABLE sites ADD COLUMN collection_filters TEXT NOT NULL DEFAULT '{"allowedHostnames":[],"blockedReferrerHosts":[]}' CHECK (json_valid(collection_filters));
