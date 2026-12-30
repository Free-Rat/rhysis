use std::sync::Arc;

use super::{jobs::Caller, App};
use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// Nonbrowser clients must send `X-Rhysis-Client: 1` on unsafe requests without Origin.
/// Cross-origin pages can't send it without a preflight, which is never approved.
const CLIENT_HEADER: &str = "x-rhysis-client";

pub struct Login {
    pub host: String,
    pub operator: String,
    /// SHA-256 of "user:password". A fast hash is OK only because the password
    /// is random and high entropy; use Argon2 for human-chosen passwords.
    verifier: [u8; 32],
}

/// Returns the header's only value, or 400 if it is repeated.
fn single<'a>(h: &'a HeaderMap, name: &str) -> Result<Option<&'a [u8]>, StatusCode> {
    let mut values = h.get_all(name).iter();
    let first = values.next();
    if values.next().is_some() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(first.map(HeaderValue::as_bytes))
}

fn credentials_ok(login: &Login, value: &[u8]) -> bool {
    let Some((scheme, token)) = std::str::from_utf8(value)
        .ok()
        .and_then(|v| v.split_once(' '))
    else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("basic") {
        return false;
    }
    let Ok(decoded) = STANDARD.decode(token.trim_matches(' ')) else {
        return false;
    };
    let Some(colon) = decoded.iter().position(|&b| b == b':') else {
        return false;
    };
    let password = &decoded[colon + 1..];
    if password.len() != 64 || !password.iter().all(u8::is_ascii_hexdigit) {
        return false;
    }
    let digest: [u8; 32] = Sha256::digest(&decoded).into();
    let user_ok = decoded[..colon].ct_eq(login.operator.as_bytes());
    let digest_ok = digest[..].ct_eq(&login.verifier[..]);
    (user_ok & digest_ok).into()
}

fn bearer(value: &[u8]) -> Option<Vec<u8>> {
    let space = value.iter().position(|&b| b == b' ')?;
    value[..space]
        .eq_ignore_ascii_case(b"bearer")
        .then(|| value[space + 1..].to_vec())
}

/// Returns the bearer token, still to be verified, or `None` for the operator.
fn check(login: &Login, req: &Request) -> Result<Option<Vec<u8>>, StatusCode> {
    let h = req.headers();

    // Exact Host match blocks DNS rebinding; absolute-form URIs must agree.
    let host_ok = single(h, "host")? == Some(login.host.as_bytes());
    let uri_ok = req
        .uri()
        .authority()
        .is_none_or(|a| a.as_str() == login.host);
    if !host_ok || !uri_ok {
        return Err(StatusCode::MISDIRECTED_REQUEST);
    }

    let auth = single(h, "authorization")?.ok_or(StatusCode::UNAUTHORIZED)?;
    let token = bearer(auth);
    if token.is_none() && !credentials_ok(login, auth) {
        return Err(StatusCode::UNAUTHORIZED);
    }

    // Browsers resend Basic credentials automatically, so CSRF checks are required.
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        let allowed = match single(h, "origin")? {
            Some(origin) => origin == format!("http://{}", login.host).as_bytes(),
            None => single(h, CLIENT_HEADER)? == Some(b"1".as_slice()),
        };
        if !allowed {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    Ok(token)
}

pub async fn require_login(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    let checked = match &app.restricted {
        Some(profile) => check(&profile.login, &req),
        None => Err(StatusCode::FORBIDDEN),
    };
    let verdict = match (checked, &app.managed) {
        (Ok(None), _) => Ok(Caller::Operator),
        (Ok(Some(token)), Some(managed)) => {
            let method = req.method().clone();
            let path = req.uri().path().to_owned();
            managed.authorize(&token, &method, &path).await
        }
        (Ok(Some(_)), None) => Err(StatusCode::UNAUTHORIZED),
        (Err(status), _) => Err(status),
    };
    let mut res = match verdict {
        Ok(caller) => {
            req.extensions_mut().insert(caller);
            let h = req.headers_mut();
            h.remove(header::AUTHORIZATION);
            h.remove(header::PROXY_AUTHORIZATION);
            h.remove(header::COOKIE); // localhost cookies are shared across ports
            next.run(req).await
        }
        Err(status) => status.into_response(),
    };

    let unauthorized = res.status() == StatusCode::UNAUTHORIZED;
    let h = res.headers_mut();
    if unauthorized {
        h.insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Basic realm=\"rhysis\", charset=\"UTF-8\""),
        );
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    h.append(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    );
    res
}

impl Login {
    pub fn load(operator: &str, host: &str) -> Result<Self, Box<dyn std::error::Error>> {
        // A child sharing our uid could read the credential directory. Only
        // provision a verifier, never the reusable Basic credential itself.
        let dir =
            std::env::var_os("CREDENTIALS_DIRECTORY").ok_or("missing credentials directory")?;
        let file = std::path::PathBuf::from(dir).join("rhysis-verifier");
        let text = std::fs::read_to_string(file)?;
        let hex = text.trim_end();
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("invalid rhysis-verifier".into());
        }
        let mut verifier = [0; 32];
        for (i, b) in verifier.iter_mut().enumerate() {
            *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)?;
        }
        Ok(Self {
            operator: operator.into(),
            host: host.into(),
            verifier,
        })
    }
}
