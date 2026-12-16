use axum::{
    body::{to_bytes, Body},
    http::Request,
    Router,
};
use dombrowser_connections::{private_router, Connection, Grant};
use serde_json::{json, Value};
use tower::ServiceExt;
use url::Url;

const ORIGIN: &str = "https://browser.example";
const CLIENT: &str = "https://host.example/oauth/client-metadata.json";
const CALLBACK: &str = "https://host.example/api/v1/credentials/oauth/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

async fn send(app: &Router, req: Request<Body>) -> (u16, axum::http::HeaderMap, Value) {
    let res = app.clone().oneshot(req).await.unwrap();
    let (parts, body) = res.into_parts();
    let bytes = to_bytes(body, 65536).await.unwrap();
    (
        parts.status.as_u16(),
        parts.headers,
        serde_json::from_slice(&bytes).unwrap_or_default(),
    )
}

#[tokio::test]
async fn discovery_pkce_and_host_grants() {
    let document = json!({"client_id": CLIENT, "client_name":"Airlock", "redirect_uris":[CALLBACK],
        "grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"});
    let grant = Grant {
        subject: "alice-work".into(),
        connections: vec![Connection {
            id: "work".into(),
            profile: "work-1".into(),
            home: "https://trends.google.com/".into(),
        }],
    };
    let app = private_router(
        ORIGIN,
        CLIENT,
        document.to_string().as_bytes(),
        vec![grant.clone()],
    )
    .await
    .unwrap();
    let get = |path: &str| Request::get(path).body(Body::empty()).unwrap();
    let (status, headers, _) = send(&app, get("/connections/mcp")).await;
    assert_eq!(status, 401);
    assert!(headers["www-authenticate"]
        .to_str()
        .unwrap()
        .contains("https://browser.example/.well-known/oauth-protected-resource/connections/mcp"));
    let (_, _, resource) = send(
        &app,
        get("/.well-known/oauth-protected-resource/connections/mcp"),
    )
    .await;
    assert_eq!(
        resource["authorization_servers"][0],
        "https://browser.example/connections"
    );
    let (_, _, meta) = send(
        &app,
        get("/.well-known/oauth-authorization-server/connections"),
    )
    .await;
    assert_eq!(meta["client_id_metadata_document_supported"], true);
    assert_eq!(
        meta["grant_types_supported"],
        json!(["authorization_code", "refresh_token"])
    );
    assert!(meta.get("device_authorization_endpoint").is_none());
    let mut authorize = Url::parse(meta["authorization_endpoint"].as_str().unwrap()).unwrap();
    authorize.query_pairs_mut().extend_pairs([
        ("response_type", "code"),
        ("client_id", CLIENT),
        ("redirect_uri", CALLBACK),
        ("scope", "browser:control"),
        ("state", "abc"),
        ("resource", resource["resource"].as_str().unwrap()),
        ("code_challenge_method", "S256"),
        (
            "code_challenge",
            &oauth_as::pkce::code_challenge_s256(VERIFIER),
        ),
    ]);
    let request = || get(&authorize[url::Position::BeforePath..]);
    let mut spoofed = request();
    spoofed
        .headers_mut()
        .insert("x-user", "alice-work".parse().unwrap());
    assert_eq!(send(&app, spoofed).await.0, 403);
    let mut allowed = request();
    allowed.extensions_mut().insert(grant);
    let (status, h, _) = send(&app, allowed).await;
    assert!((300..400).contains(&status));
    let callback = Url::parse(h["location"].to_str().unwrap()).unwrap();
    assert_eq!(&callback[..url::Position::AfterPath], CALLBACK);
    let code = callback.query_pairs().find(|(k, _)| k == "code").unwrap().1;
    let redeem = || {
        Request::post("/connections/token")
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(Body::from(
                url::form_urlencoded::Serializer::new(String::new())
                    .extend_pairs([
                        ("grant_type", "authorization_code"),
                        ("code", code.as_ref()),
                        ("client_id", CLIENT),
                        ("redirect_uri", CALLBACK),
                        ("code_verifier", VERIFIER),
                        ("resource", resource["resource"].as_str().unwrap()),
                    ])
                    .finish(),
            ))
            .unwrap()
    };
    let (status, _, token) = send(&app, redeem()).await;
    assert_eq!(status, 200);
    let bearer = token["access_token"].as_str().unwrap();
    let access = || {
        Request::get("/connections/mcp")
            .header("Authorization", format!("Bearer {bearer}"))
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        send(&app, access()).await.2,
        json!([{"id":"work","profile":"work-1","home":"https://trends.google.com/"}])
    );
    assert_eq!(send(&app, redeem()).await.0, 400);
    assert_eq!(send(&app, access()).await.0, 401);
}
