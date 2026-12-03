ALTER TABLE endpoints ADD COLUMN enabled boolean NOT NULL DEFAULT true;
ALTER TABLE events ADD COLUMN lab_scenario text CHECK (lab_scenario IN ('retry_once','reject'));
