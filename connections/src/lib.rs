//! Private OAuth adapter. Only the host may supply an approved grant. The
//! worker consumes the account mapping locally, never as a public MCP reply.
mod store;
use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post, put},
    Json, Router,
};
use oauth_as::{
    cimd::{CimdPolicy, ClientIdUrl, ValidatedClientIdDocument},
    AuthorizationServer, FixedWindowRateLimiter, ProtectedResourceConfig,
    ProtectedResourceMetadata, ScopeSet, ServerConfig, ServiceBuilder, Storage,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    error::Error,
    sync::Arc,
    time::Duration,
};
use url::Url;

const SCOPE: &str = "browser:control";
type Server = AuthorizationServer<store::Store>;
type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    pub id: String,
    pub profile: String,
    pub home: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Grant {
    /// Stable, host-qualified access context, not a user-supplied account name.
    pub subject: String,
    pub connections: Vec<Connection>,
}

struct Registry {
    server: Arc<Server>,
    client: String,
    resource: String,
    challenge: String,
}

// Codes, refresh tokens and links refer to a specific revision, not a reusable
// host subject. Removing then re-adding a grant must not revive old access.
#[derive(Default, Clone, Serialize, Deserialize)]
struct Catalog {
    last: u64,
    current: HashMap<String, Grant>,
}

impl Catalog {
    fn replace(&self, grants: Vec<Grant>) -> Result<Self> {
        validate(&grants)?;
        let mut last = self.last;
        let mut current = HashMap::new();
        for grant in grants {
            let key = match self.key(&grant) {
                Some(key) => key,
                None => {
                    last = last.checked_add(1).ok_or("grant revision exhausted")?;
                    last.to_string()
                }
            };
            current.insert(key, grant);
        }
        Ok(Self { last, current })
    }

    fn key(&self, grant: &Grant) -> Option<String> {
        self.current
            .iter()
            .find(|(_, g)| *g == grant)
            .map(|(key, _)| key.clone())
    }
}

async fn replace_grants(
    State(reg): State<Arc<Registry>>,
    Json(grants): Json<Vec<Grant>>,
) -> StatusCode {
    match reg.server.store().replace(grants) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::BAD_REQUEST,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}

#[test]
fn previous_access_never_transfers_to_another_profile_or_revives() {
    let grant = Grant {
        subject: "user".into(),
        connections: vec![Connection {
            id: "work".into(),
            profile: "team-1".into(),
            home: "https://host.example/".into(),
        }],
    };
    let catalog = Catalog::default().replace(vec![grant.clone()]).unwrap();
    let original = catalog.key(&grant).unwrap();
    for profile in ["team-1", "team-2", ""] {
        let mut changed = grant.clone();
        changed.connections[0].profile = profile.into();
        let next = catalog.replace(vec![changed.clone()]);
        if profile.is_empty() {
            assert!(next.is_err());
            continue;
        }
        assert_eq!(
            next.unwrap().key(&changed).unwrap() == original,
            profile == "team-1"
        );
    }
    let removed = catalog.replace(vec![]).unwrap();
    let restored = removed.replace(vec![grant.clone()]).unwrap();
    assert_ne!(restored.key(&grant).unwrap(), original);
}

fn validate(grants: &[Grant]) -> Result<()> {
    let mut subjects = HashSet::new();
    for grant in grants {
        if grant.subject.trim().is_empty()
            || !subjects.insert(&grant.subject)
            || grant.connections.is_empty()
        {
            return Err("missing or duplicate host context".into());
        }
        let mut ids = HashSet::new();
        let mut profiles = HashSet::new();
        for c in &grant.connections {
            let home = Url::parse(&c.home)?;
            if home.scheme() != "https"
                || !home.username().is_empty()
                || home.password().is_some()
                || c.id.trim().is_empty()
                || !ids.insert(&c.id)
                || !profiles.insert(&c.profile)
                || !(1..=48).contains(&c.profile.len())
                || !c.profile.bytes().enumerate().all(|(i, b)| {
                    b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || (i > 0 && matches!(b, b'_' | b'-'))
                })
            {
                return Err("invalid or ambiguous connection".into());
            }
        }
    }
    Ok(())
}

// Only reachable on the host-private socket. The public worker never forwards
// authorization decisions, headers naming a user, or this POST route.
async fn approved_by_host(
    State(reg): State<Arc<Registry>>,
    uri: axum::http::Uri,
    Json(subject): Json<String>,
) -> std::result::Result<Redirect, StatusCode> {
    let grant = reg
        .server
        .store()
        .catalog(|catalog| {
            catalog
                .current
                .iter()
                .find(|(_, g)| g.subject == subject)
                .map(|(key, _)| key.clone())
        })
        .ok_or(StatusCode::FORBIDDEN)?;
    issue(&reg, &grant, &uri).await
}

async fn authorize(
    State(reg): State<Arc<Registry>>,
    req: Request,
) -> std::result::Result<Redirect, StatusCode> {
    let grant = req
        .extensions()
        .get::<Grant>()
        .and_then(|g| reg.server.store().catalog(|catalog| catalog.key(g)))
        .ok_or(StatusCode::FORBIDDEN)?;
    issue(&reg, &grant, req.uri()).await
}

async fn issue(
    reg: &Registry,
    grant: &str,
    uri: &axum::http::Uri,
) -> std::result::Result<Redirect, StatusCode> {
    let pairs = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes());
    let mut keys = HashSet::new();
    let mut params = Vec::new();
    for (k, v) in pairs {
        if !keys.insert(k.clone()) {
            return Err(StatusCode::BAD_REQUEST);
        }
        params.push((k, v));
    }
    let parsed = oauth_as::AuthorizationRequest::from_pairs(params);
    let validated = reg
        .server
        .validate_authorization_request(&parsed)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    if validated.resource != [reg.resource.as_str()] || !validated.scope.contains(SCOPE) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let code = reg
        .server
        .issue_authorization_code(oauth_as::UserApproval::granted(&validated, grant))
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok(Redirect::to(&code.location(&validated.redirect_uri)))
}

async fn access(State(reg): State<Arc<Registry>>, headers: HeaderMap) -> Response {
    let mut auth = headers.get_all(header::AUTHORIZATION).iter();
    let Some((scheme, bearer)) = auth
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
    else {
        return unauthorized(&reg);
    };
    if auth.next().is_some() || !scheme.eq_ignore_ascii_case("Bearer") {
        return unauthorized(&reg);
    }
    lookup(&reg, bearer).await
}

fn unauthorized(reg: &Registry) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, &reg.challenge)],
    )
        .into_response()
}

async fn lookup(reg: &Registry, bearer: &str) -> Response {
    let token = match reg.server.introspect(bearer).await {
        Ok(Some(t))
            if t.client_id.as_str() == reg.client
                && t.resource == [reg.resource.as_str()]
                && t.scope.contains(SCOPE) =>
        {
            t
        }
        Ok(_) => return unauthorized(reg),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    // A viewer link carries only a one-way reference, never the MCP bearer.
    let reference = oauth_as::pkce::code_challenge_s256(bearer);
    reg.server.store().catalog(|catalog| {
        match token
            .subject
            .as_ref()
            .and_then(|key| catalog.current.get(key))
        {
            Some(g) => (
                [
                    ("cache-control", "no-store"),
                    ("dombrowser-view", &reference),
                ],
                Json(&g.connections),
            )
                .into_response(),
            None => StatusCode::FORBIDDEN.into_response(),
        }
    })
}

async fn view(State(reg): State<Arc<Registry>>, headers: HeaderMap) -> Response {
    let reference = headers.get("dombrowser-view").and_then(|v| v.to_str().ok());
    let Some(token) = reference.and_then(|key| reg.server.store().viewer(key)) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    lookup(&reg, &token.access_token).await
}

/// Host-only RPC. Mount on a private Unix listener, never a public TCP server.
/// `document` is the host-fetched document from the configured HTTPS client URL.
/// Never fetch an arbitrary URL supplied by an authorization request.
pub async fn private_router(
    origin: &str,
    client: &str,
    document: &[u8],
    grants: Vec<Grant>,
) -> Result<Router> {
    router_with_state(origin, client, document, grants, None).await
}

/// The state directory must be private to this issuer. Pass None only for ephemeral tests.
pub async fn router_with_state(
    origin: &str,
    client: &str,
    document: &[u8],
    grants: Vec<Grant>,
    directory: Option<&std::path::Path>,
) -> Result<Router> {
    let url = Url::parse(origin)?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return Err("expected canonical HTTPS origin".into());
    }
    let issuer = format!("{origin}/connections");
    let resource = format!("{issuer}/mcp");
    let policy = CimdPolicy::new();
    let id = ClientIdUrl::parse(client, &policy)?;
    let mut registered = ValidatedClientIdDocument::validate(&id, document, &policy)?.to_client();
    registered.allowed_scopes = ScopeSet::parse(SCOPE)?;
    registered.default_scopes = registered.allowed_scopes.clone();
    let mut config = ServerConfig::new(&issuer, format!("{issuer}/device"));
    config.cimd = Some(Box::new(policy));
    config.scopes_supported = Some(vec![SCOPE.into()]);
    config.allowed_resources = Some(vec![resource.as_str().into()].into_boxed_slice());
    config.issue_refresh_tokens = registered.allows_grant(oauth_as::GrantType::RefreshToken);
    let refresh = config.issue_refresh_tokens;
    let server = Arc::new(
        AuthorizationServer::try_new(
            config,
            store::Store::open(directory, origin, client, document, grants)?,
        )?
        .with_rate_limiter(Box::new(FixedWindowRateLimiter::new())),
    );
    server.register_client(registered).await?;
    let mut protected = ProtectedResourceConfig::new(&resource, &issuer);
    protected.scopes_supported = Some(vec![SCOPE.into()]);
    let protected = ProtectedResourceMetadata::from_config(&protected);
    let mut metadata = serde_json::to_value(server.metadata())?;
    metadata
        .as_object_mut()
        .unwrap()
        .remove("device_authorization_endpoint");
    metadata["grant_types_supported"] = serde_json::json!(["authorization_code"]);
    if refresh {
        metadata["grant_types_supported"] =
            serde_json::json!(["authorization_code", "refresh_token"]);
    }
    metadata["token_endpoint_auth_methods_supported"] = serde_json::json!(["none"]);
    let service = ServiceBuilder::new(server.clone()).build()?;
    let exchange = move |req| {
        let service = service.clone();
        async move {
            service
                .handle::<axum::body::Body>(req)
                .await
                .map(|b| axum::body::Body::from(b.into_bytes()))
        }
    };
    let registry = Arc::new(Registry {
        server,
        client: client.into(),
        resource,
        challenge: format!(
            "Bearer resource_metadata=\"{origin}{}\", scope=\"{SCOPE}\"",
            protected.well_known_path()
        ),
    });
    let weak = Arc::downgrade(&registry);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Some(reg) = weak.upgrade() else { break };
            let _ = reg
                .server
                .store()
                .sweep_expired(std::time::SystemTime::now())
                .await;
        }
    });
    Ok(Router::new()
        .route(
            &protected.well_known_path(),
            get(move || async move { Json(protected) }),
        )
        .route(
            &oauth_as::well_known_path(&issuer),
            get(move || async move { Json(metadata) }),
        )
        .route("/connections/authorize", get(authorize))
        .route("/host/approve", post(approved_by_host))
        .route("/host/grants", put(replace_grants))
        .route("/host/view", get(view))
        .route("/connections/token", post(exchange.clone()))
        .route("/connections/revoke", post(exchange))
        .route("/connections/mcp", get(access))
        .with_state(registry))
}
