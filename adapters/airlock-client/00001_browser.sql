-- +goose Up
CREATE TABLE browser_accounts (
    person text NOT NULL,
    site text NOT NULL,
    name text NOT NULL,
    profile text NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
    selected_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (person, site, name)
);

-- +goose Down
DROP TABLE browser_accounts;
