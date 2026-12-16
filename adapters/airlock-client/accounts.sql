-- name: List :many
SELECT name, profile FROM browser_accounts
WHERE person = $1 AND site = $2 ORDER BY selected_at DESC, name;

-- name: SelectAccount :exec
INSERT INTO browser_accounts(person, site, name) VALUES ($1, $2, $3)
ON CONFLICT (person, site, name) DO UPDATE SET selected_at = now();

-- name: EnsureDefault :exec
INSERT INTO browser_accounts(person, site, name) VALUES ($1, $2, 'default')
ON CONFLICT (person, site, name) DO NOTHING;
