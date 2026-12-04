use super::{
    ensure_extension, media_kind_for, normalize_content_type, percent_decode, probe, RemoteMedia,
    REQUEST_TIMEOUT,
};
use crate::infra::provider_passwords::ProviderPasswords;
use crate::infra::providers::MediaProvider;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::MediaKind;
use crate::shared::security::validate_media_remote_url;
use base64::Engine;
use quick_xml::events::Event;
use quick_xml::Reader;
use std::collections::HashSet;
use url::Url;

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getetag/>
    <oc:size/>
  </d:prop>
</d:propfind>"#;
const MAX_DAV_BODY: usize = 8 * 1024 * 1024;
const MAX_FOLDER_DEPTH: usize = 8;
const MAX_FOLDERS: usize = 200;
const MAX_FILES: usize = 2_000;

/// A public Nextcloud or ownCloud share link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NextcloudShare {
    pub host: String,
    /// Installation path without a trailing slash, for example `/nextcloud`.
    pub prefix: String,
    pub token: String,
    /// File or folder inside the share, with a leading slash.
    pub path: Option<String>,
    pub raw_url: String,
}

impl NextcloudShare {
    fn key(&self) -> String {
        format!("nextcloud:{}{}:{}", self.host, self.prefix, self.token)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DavFlavor {
    /// Nextcloud 29 and later: `/public.php/dav/files/<token>`.
    Modern,
    /// Older Nextcloud and ownCloud: `/public.php/webdav`.
    Legacy,
}

impl NextcloudShare {
    fn endpoint(&self, flavor: DavFlavor) -> AppResult<Url> {
        let root = match flavor {
            DavFlavor::Modern => format!(
                "https://{}{}/public.php/dav/files/{}",
                self.host, self.prefix, self.token
            ),
            DavFlavor::Legacy => {
                format!("https://{}{}/public.php/webdav", self.host, self.prefix)
            }
        };
        let url = Url::parse(&root)?;
        validate_media_remote_url(url.as_str())
    }

    fn target_url(&self, flavor: DavFlavor, relative: Option<&str>) -> AppResult<Url> {
        let mut url = self.endpoint(flavor)?;
        if let Some(relative) = relative {
            let relative = relative.trim_matches('/');
            if !relative.is_empty() {
                let mut segments = url.path_segments_mut().map_err(|_| {
                    AppError::Internal("the Nextcloud URL cannot carry a path".into())
                })?;
                for segment in relative.split('/') {
                    if !segment.is_empty() {
                        segments.push(segment);
                    }
                }
            }
        }
        Ok(url)
    }

    fn download_urls(&self) -> Vec<Url> {
        [
            format!(
                "https://{}{}/s/{}/download",
                self.host, self.prefix, self.token
            ),
            format!(
                "https://{}{}/public.php?service=files&t={}&download",
                self.host, self.prefix, self.token
            ),
        ]
        .into_iter()
        .filter_map(|raw| Url::parse(&raw).ok())
        .filter(|url| validate_media_remote_url(url.as_str()).is_ok())
        .collect()
    }
}

/// Parse a public share link. Nextcloud is self-hosted, so the host is
/// arbitrary and the link shape carries the provider identity.
pub(crate) fn parse_share_link(raw: &str) -> Option<NextcloudShare> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "https" | "http") {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let expected_port = if url.scheme() == "https" { 443 } else { 80 };
    if url.port_or_known_default() != Some(expected_port) {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || !matches!(
            crate::infra::providers::provider_for_host(&host),
            crate::infra::providers::MediaProvider::External
        )
    {
        return None;
    }

    let path = url.path().trim_end_matches('/');

    // New share links: /s/<token>, /index.php/s/<token> and links inside a
    // subdirectory installation such as /nextcloud/s/<token>.
    if let Some(index) = path.rfind("/s/") {
        let rest = &path[index + 3..];
        let (token, tail) = rest.split_once('/').unwrap_or((rest, ""));
        if (tail.is_empty() || tail.eq_ignore_ascii_case("download"))
            && valid_token(token).is_some()
        {
            let mut prefix = path[..index].to_string();
            if prefix.to_ascii_lowercase().ends_with("/index.php") {
                prefix.truncate(prefix.len() - "/index.php".len());
            }
            let prefix = prefix.trim_end_matches('/').to_string();
            return Some(NextcloudShare {
                host,
                prefix,
                token: token.to_string(),
                path: query_path(&url),
                raw_url: url.to_string(),
            });
        }
    }

    // Legacy links: /public.php?service=files&t=<token>.
    let lower_path = path.to_ascii_lowercase();
    if lower_path == "/public.php" || lower_path.ends_with("/public.php") {
        let mut service: Option<String> = None;
        let mut token: Option<String> = None;
        let mut file_path: Option<String> = None;
        let mut directory: Option<String> = None;
        for (name, value) in url.query_pairs() {
            match name.as_ref() {
                "service" => service = Some(value.into_owned()),
                "t" => token = Some(value.into_owned()),
                "path" => file_path = Some(value.into_owned()),
                "dir" => directory = Some(value.into_owned()),
                _ => {}
            }
        }
        if service
            .as_deref()
            .is_some_and(|service| !service.eq_ignore_ascii_case("files"))
        {
            return None;
        }
        let token = valid_token(token.as_deref()?)?;
        let prefix = path[..path.len() - "/public.php".len()]
            .trim_end_matches('/')
            .to_string();
        return Some(NextcloudShare {
            host,
            prefix,
            token,
            path: normalize_relative(file_path.or(directory)),
            raw_url: url.to_string(),
        });
    }

    None
}

/// Stable password-store key for a share. Child links point at the same share,
/// so they share one password entry.
pub(crate) fn password_key(raw: &str) -> Option<String> {
    parse_share_link(raw).map(|share| share.key())
}

pub(super) fn child_url(share: &NextcloudShare, relative: &str) -> String {
    let base = format!("https://{}{}/s/{}", share.host, share.prefix, share.token);
    let Ok(mut url) = Url::parse(&base) else {
        return share.raw_url.clone();
    };
    let relative = relative.trim_matches('/');
    if !relative.is_empty() {
        url.query_pairs_mut()
            .append_pair("path", &format!("/{relative}"));
    }
    url.to_string()
}

fn valid_token(token: &str) -> Option<String> {
    if !(6..=128).contains(&token.len()) {
        return None;
    }
    let mut chars = token.chars();
    if !chars.next()?.is_ascii_alphanumeric() {
        return None;
    }
    if !chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_') {
        return None;
    }
    Some(token.to_string())
}

fn query_path(url: &Url) -> Option<String> {
    let mut file_path = None;
    let mut directory = None;
    for (name, value) in url.query_pairs() {
        match name.as_ref() {
            "path" => file_path = Some(value.into_owned()),
            "dir" => directory = Some(value.into_owned()),
            _ => {}
        }
    }
    normalize_relative(file_path.or(directory))
}

fn normalize_relative(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    if raw.len() > 4_096 || raw.chars().any(char::is_control) {
        return None;
    }
    let mut parts = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            part => parts.push(part),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(format!("/{}", parts.join("/")))
    }
}

fn auth_header(flavor: DavFlavor, share: &NextcloudShare, password: &str) -> String {
    // The modern endpoint ignores the username and checks the share password.
    // The legacy endpoint uses the share token as the username.
    let credentials = match flavor {
        DavFlavor::Modern => format!("anonymous:{password}"),
        DavFlavor::Legacy => format!("{}:{password}", share.token),
    };
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(credentials)
    )
}

#[derive(Debug)]
struct DavPage {
    status: reqwest::StatusCode,
    body: String,
}

async fn propfind(
    client: &reqwest::Client,
    url: &Url,
    auth: &str,
    depth: u8,
) -> AppResult<DavPage> {
    let method = reqwest::Method::from_bytes(b"PROPFIND")
        .map_err(|_| AppError::Internal("invalid WebDAV method".into()))?;
    let request = client
        .request(method, url.as_str())
        .header("Depth", depth.to_string())
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/xml; charset=utf-8",
        )
        // Nextcloud rejects non-GET public DAV requests without this header
        // unless outgoing server-to-server sharing is enabled.
        .header("X-Requested-With", "XMLHttpRequest")
        .header(reqwest::header::AUTHORIZATION, auth)
        .body(PROPFIND_BODY);
    let response = tokio::time::timeout(REQUEST_TIMEOUT, request.send())
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
    let status = response.status();
    if response
        .content_length()
        .is_some_and(|length| length > MAX_DAV_BODY as u64)
    {
        return Err(AppError::InvalidResponse(
            "the Nextcloud folder listing is too large".into(),
        ));
    }
    let mut response = response;
    let mut bytes = Vec::new();
    loop {
        let next = tokio::time::timeout(REQUEST_TIMEOUT, response.chunk())
            .await
            .map_err(|_| AppError::Timeout)?
            .map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?;
        let Some(chunk) = next else {
            break;
        };
        if bytes.len().saturating_add(chunk.len()) > MAX_DAV_BODY {
            return Err(AppError::InvalidResponse(
                "the Nextcloud folder listing is too large".into(),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(DavPage {
        status,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

#[derive(Debug, Clone)]
struct DavSession {
    flavor: DavFlavor,
    auth: String,
}

/// Try the modern endpoint first, then the legacy one, and try a saved
/// password before the public/anonymous variant. This handles both server
/// generations and a password that was removed from a previously protected
/// share.
async fn authenticate(
    client: &reqwest::Client,
    passwords: &ProviderPasswords,
    share: &NextcloudShare,
    depth: u8,
) -> AppResult<(DavSession, String)> {
    let key = share.key();
    let stored = passwords.get(&key);
    let mut candidates = Vec::new();
    if let Some(password) = stored.clone() {
        candidates.push(Some(password));
    }
    candidates.push(None);

    let mut unauthorized = false;
    let mut not_found = false;
    let mut last_error: Option<AppError> = None;

    for candidate in candidates {
        let password = candidate.as_deref().unwrap_or_default();
        for flavor in [DavFlavor::Modern, DavFlavor::Legacy] {
            let auth = auth_header(flavor, share, password);
            let target = match share.target_url(flavor, share.path.as_deref()) {
                Ok(target) => target,
                Err(error) => {
                    last_error = Some(error);
                    continue;
                }
            };
            match propfind(client, &target, &auth, depth).await {
                Ok(page) if page.status == reqwest::StatusCode::MULTI_STATUS => {
                    if candidate.is_none() && stored.is_some() {
                        // The share no longer needs the saved password.
                        passwords.remove(&key);
                    }
                    return Ok((DavSession { flavor, auth }, page.body));
                }
                Ok(page)
                    if page.status == reqwest::StatusCode::UNAUTHORIZED
                        || page.status == reqwest::StatusCode::FORBIDDEN =>
                {
                    unauthorized = true;
                }
                Ok(page) if page.status == reqwest::StatusCode::NOT_FOUND => {
                    not_found = true;
                }
                Ok(page)
                    if page.status == reqwest::StatusCode::METHOD_NOT_ALLOWED
                        || page.status == reqwest::StatusCode::NOT_IMPLEMENTED => {}
                Ok(page) => {
                    last_error = Some(AppError::Unavailable(format!(
                        "Nextcloud answered HTTP {}",
                        page.status.as_u16()
                    )));
                }
                Err(error) => {
                    last_error = Some(error);
                }
            }
        }
    }

    if unauthorized {
        if stored.is_some() {
            // A rejected saved password should be forgotten so the next prompt
            // starts clean. The replacement is stored by the frontend.
            passwords.remove(&key);
        }
        return Err(AppError::PasswordRequired {
            provider: "Nextcloud",
            url: share.raw_url.clone(),
            rejected: stored.is_some(),
        });
    }
    if not_found {
        return Err(AppError::Unavailable(
            "the Nextcloud share was not found or is no longer public".into(),
        ));
    }
    Err(last_error.unwrap_or_else(|| {
        AppError::Unavailable("Nextcloud did not answer the WebDAV request".into())
    }))
}

#[derive(Debug, Default)]
struct DavRecord {
    href: String,
    displayname: String,
    size: Option<u64>,
    content_type: String,
    etag: String,
    is_folder: bool,
}

#[derive(Debug, Clone, Copy)]
enum DavField {
    Href,
    DisplayName,
    Size,
    ContentType,
    Etag,
}

#[derive(Debug, Clone)]
struct DavEntry {
    href_url: Url,
    /// Path below the share root, without a leading slash.
    relative: String,
    name: String,
    size: Option<u64>,
    content_type: Option<String>,
    etag: Option<String>,
    is_folder: bool,
}

fn apply_field(record: &mut DavRecord, field: DavField, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    match field {
        DavField::Href => record.href = text.to_string(),
        DavField::DisplayName => record.displayname = text.to_string(),
        DavField::Size => record.size = text.parse().ok(),
        DavField::ContentType => record.content_type = text.to_string(),
        DavField::Etag => record.etag = text.to_string(),
    }
}

fn parse_propfind(xml: &str, share: &NextcloudShare, endpoint: &Url) -> AppResult<Vec<DavEntry>> {
    let xml = xml.trim_start_matches('\u{feff}');
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let origin = Url::parse(&format!("https://{}", share.host))?;
    let base = endpoint.path().trim_end_matches('/').to_string();
    let mut entries = Vec::new();
    let mut current: Option<DavRecord> = None;
    let mut field: Option<DavField> = None;
    let mut field_text = String::new();
    let mut in_resource_type = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => match event.local_name().as_ref() {
                "response" => current = Some(DavRecord::default()),
                "resourcetype" => in_resource_type = true,
                "collection" if in_resource_type => {
                    if let Some(record) = current.as_mut() {
                        record.is_folder = true;
                    }
                }
                "href" => {
                    field = Some(DavField::Href);
                    field_text.clear();
                }
                "displayname" => {
                    field = Some(DavField::DisplayName);
                    field_text.clear();
                }
                "getcontentlength" | "size" => {
                    field = Some(DavField::Size);
                    field_text.clear();
                }
                "getcontenttype" => {
                    field = Some(DavField::ContentType);
                    field_text.clear();
                }
                "getetag" => {
                    field = Some(DavField::Etag);
                    field_text.clear();
                }
                _ => {}
            },
            Ok(Event::Empty(event)) => {
                if event.local_name().as_ref() == "collection" && in_resource_type {
                    if let Some(record) = current.as_mut() {
                        record.is_folder = true;
                    }
                }
            }
            Ok(Event::Text(event)) => {
                if field.is_some() {
                    field_text.push_str(&event.xml10_content());
                }
            }
            Ok(Event::CData(event)) => {
                if field.is_some() {
                    field_text.push_str(event.as_ref());
                }
            }
            Ok(Event::GeneralRef(event)) => {
                if field.is_some() {
                    // quick-xml emits entity references separately from text.
                    // Resolve the predefined XML entities and numeric refs so
                    // a quoted ETag or an escaped filename keeps its value.
                    let resolved = if let Ok(Some(character)) = event.resolve_char_ref() {
                        character.to_string()
                    } else {
                        quick_xml::escape::resolve_xml_entity(event.as_ref())
                            .unwrap_or_default()
                            .to_string()
                    };
                    field_text.push_str(&resolved);
                }
            }
            Ok(Event::End(event)) => match event.local_name().as_ref() {
                "resourcetype" => in_resource_type = false,
                "href" | "displayname" | "getcontentlength" | "size" | "getcontenttype"
                | "getetag" => {
                    if let (Some(record), Some(field)) = (current.as_mut(), field.take()) {
                        apply_field(record, field, &field_text);
                    }
                    field_text.clear();
                }
                "response" => {
                    field = None;
                    field_text.clear();
                    if let Some(record) = current.take() {
                        if let Some(entry) = resolve_entry(record, share, &origin, &base) {
                            entries.push(entry);
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(error) => {
                return Err(AppError::InvalidResponse(format!(
                    "could not read the Nextcloud folder listing: {error}"
                )))
            }
            _ => {}
        }
    }

    Ok(entries)
}

fn resolve_entry(
    record: DavRecord,
    share: &NextcloudShare,
    origin: &Url,
    base: &str,
) -> Option<DavEntry> {
    let href = record.href.trim();
    if href.is_empty() {
        return None;
    }
    let href_url = origin.join(href).ok()?;
    validate_media_remote_url(href_url.as_str()).ok()?;
    if href_url.host_str()? != share.host {
        return None;
    }
    let href_path = href_url.path();
    let relative = if href_path.trim_end_matches('/') == base {
        String::new()
    } else {
        let rest = href_path.strip_prefix(base)?.strip_prefix('/')?;
        percent_decode(rest).trim_matches('/').to_string()
    };
    let name = {
        let displayname = record.displayname.trim();
        if displayname.is_empty() {
            relative
                .rsplit('/')
                .next()
                .unwrap_or("nextcloud-media")
                .to_string()
        } else {
            displayname.to_string()
        }
    };
    Some(DavEntry {
        href_url,
        relative,
        name,
        size: record.size,
        content_type: if record.content_type.is_empty() {
            None
        } else {
            Some(record.content_type)
        },
        etag: if record.etag.is_empty() {
            None
        } else {
            Some(record.etag)
        },
        is_folder: record.is_folder,
    })
}

struct Inspection {
    session: DavSession,
    root: DavEntry,
}

async fn inspect(
    client: &reqwest::Client,
    passwords: &ProviderPasswords,
    share: &NextcloudShare,
) -> AppResult<Inspection> {
    let (session, body) = authenticate(client, passwords, share, 0).await?;
    let endpoint = share.endpoint(session.flavor)?;
    let entries = parse_propfind(&body, share, &endpoint)?;
    if entries.is_empty() {
        return Err(AppError::InvalidResponse(
            "the Nextcloud share returned no file metadata".into(),
        ));
    }
    let mut entries = entries;
    let root = if let Some(path) = share.path.as_deref() {
        let wanted = path.trim_matches('/');
        let index = entries
            .iter()
            .position(|entry| entry.relative == wanted)
            .ok_or(AppError::NotFound)?;
        entries.remove(index)
    } else {
        entries.remove(0)
    };
    Ok(Inspection { session, root })
}

#[derive(Debug, Clone)]
pub(super) struct NextcloudFile {
    pub name: String,
    pub url: String,
    pub kind: MediaKind,
    /// Ready-to-use metadata from the folder listing. Priming the resolver
    /// cache with this avoids a second PROPFIND per child when the post or
    /// player resolves the attachment.
    pub media: Option<RemoteMedia>,
}

pub(super) enum NextcloudExpansion {
    File(NextcloudFile),
    Folder(Vec<NextcloudFile>),
}

fn etag_from(value: Option<&str>, size: u64) -> String {
    let value = value
        .map(|value| value.trim_matches('"'))
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{size:x}"));
    format!("\"nextcloud-{value}\"")
}

/// Build playable metadata straight from a PROPFIND entry. This is what lets
/// playback skip the extra one-byte range probe when the listing already
/// contains a size and MIME type.
fn media_from_entry(entry: &DavEntry, auth: &str) -> Option<RemoteMedia> {
    // Reject absurd declared sizes: a self-hosted share controls its own
    // getcontentlength and u64::MAX would overflow loopback range math.
    let size = entry
        .size
        .filter(|size| *size > 0 && *size <= super::MAX_DECLARED_MEDIA_SIZE)?;
    let declared_type = entry
        .content_type
        .as_deref()
        .filter(|value| !value.is_empty())?;
    let name = ensure_extension(entry.name.clone(), declared_type);
    let content_type = normalize_content_type(&name, declared_type);
    let kind = media_kind_for(&name, &content_type);
    Some(RemoteMedia {
        provider: MediaProvider::Nextcloud,
        url: entry.href_url.to_string(),
        name,
        size,
        content_type,
        kind,
        headers: vec![
            ("Authorization".to_string(), auth.to_string()),
            ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
        ],
        etag: etag_from(entry.etag.as_deref(), size),
    })
}

fn nextcloud_file(share: &NextcloudShare, entry: &DavEntry, auth: &str) -> NextcloudFile {
    let media = media_from_entry(entry, auth);
    let name = media
        .as_ref()
        .map(|media| media.name.clone())
        .unwrap_or_else(|| entry.name.clone());
    let kind = media
        .as_ref()
        .map(|media| media.kind)
        .unwrap_or_else(|| media_kind_for(&entry.name, ""));
    NextcloudFile {
        name,
        url: child_url(share, &entry.relative),
        kind,
        media,
    }
}

pub(super) async fn expand(
    client: &reqwest::Client,
    passwords: &ProviderPasswords,
    share: &NextcloudShare,
) -> AppResult<NextcloudExpansion> {
    // A Depth 1 response contains the target itself and its direct children,
    // so one request is enough to decide between a file and a folder and to
    // seed the folder walk. Depth 0 here would need a second request for every
    // share.
    let (session, body) = authenticate(client, passwords, share, 1).await?;
    let endpoint = share.endpoint(session.flavor)?;
    let mut entries = parse_propfind(&body, share, &endpoint)?;
    if entries.is_empty() {
        return Err(AppError::InvalidResponse(
            "the Nextcloud share returned no file metadata".into(),
        ));
    }
    let wanted = share
        .path
        .as_deref()
        .map(|path| path.trim_matches('/').to_string());
    let root_index = if let Some(wanted) = wanted.as_deref() {
        entries
            .iter()
            .position(|entry| entry.relative == wanted)
            .ok_or(AppError::NotFound)?
    } else {
        entries
            .iter()
            .position(|entry| entry.relative.is_empty())
            .unwrap_or(0)
    };
    let root = entries.remove(root_index);
    if !root.is_folder {
        let mut file = nextcloud_file(share, &root, &session.auth);
        // A root file has no child path in the URL. The attachment keeps the
        // original link, so cache under that URL rather than a canonical one.
        file.url = share.raw_url.clone();
        return Ok(NextcloudExpansion::File(file));
    }

    let mut files = Vec::new();
    let mut pending = Vec::new();
    for entry in entries {
        if entry.relative == root.relative {
            continue;
        }
        if entry.is_folder {
            pending.push((entry.href_url, entry.relative, 1usize));
        } else {
            files.push(nextcloud_file(share, &entry, &session.auth));
            if files.len() >= MAX_FILES {
                break;
            }
        }
    }

    let mut seen = HashSet::new();
    let mut folders = 1usize;
    while let Some((url, relative, depth)) = pending.pop() {
        if depth > MAX_FOLDER_DEPTH || folders >= MAX_FOLDERS || files.len() >= MAX_FILES {
            break;
        }
        if !seen.insert(url.to_string()) {
            continue;
        }
        folders += 1;
        let page = match propfind(client, &url, &session.auth, 1).await {
            Ok(page) if page.status == reqwest::StatusCode::MULTI_STATUS => page,
            // The root listing already succeeded. A single inaccessible
            // subfolder must not discard the files found around it.
            Ok(_) => continue,
            Err(_) => continue,
        };
        let entries = parse_propfind(&page.body, share, &endpoint)?;
        for entry in entries {
            if entry.relative == relative {
                // Depth 1 includes the folder itself.
                continue;
            }
            if entry.is_folder {
                if depth < MAX_FOLDER_DEPTH {
                    pending.push((entry.href_url, entry.relative, depth + 1));
                }
            } else {
                files.push(nextcloud_file(share, &entry, &session.auth));
                if files.len() >= MAX_FILES {
                    break;
                }
            }
        }
    }
    Ok(NextcloudExpansion::Folder(files))
}

pub(super) async fn resolve(
    client: &reqwest::Client,
    passwords: &ProviderPasswords,
    raw: &str,
) -> AppResult<RemoteMedia> {
    let share = parse_share_link(raw)
        .ok_or_else(|| AppError::Validation("not a Nextcloud share link".into()))?;
    let inspection = inspect(client, passwords, &share).await?;
    if inspection.root.is_folder {
        return Err(AppError::Validation(
            "Nextcloud folder links are expanded before playback".into(),
        ));
    }

    // The PROPFIND response already carries the size, MIME type, name and
    // ETag. Probing the file with a one-byte range only repeats that work and
    // adds a full provider round trip before playback can start.
    if let Some(media) = media_from_entry(&inspection.root, &inspection.session.auth) {
        return Ok(media);
    }
    let headers = vec![
        ("Authorization".to_string(), inspection.session.auth.clone()),
        ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
    ];
    let mut candidates = vec![inspection.root.href_url.clone()];
    if inspection.root.relative.is_empty() {
        // Some reverse proxies handle the empty WebDAV root differently. The
        // public download routes are the fallback for a single-file share.
        candidates.extend(share.download_urls());
    }
    let mut selected = None;
    let mut last_error = None;
    for candidate in candidates {
        match probe(
            client,
            candidate.as_str(),
            &headers,
            MediaProvider::Nextcloud,
        )
        .await
        {
            Ok(probed) => {
                selected = Some((candidate, probed));
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let (direct_url, probed) = selected.ok_or_else(|| {
        last_error
            .unwrap_or_else(|| AppError::Unavailable("Nextcloud did not return the file".into()))
    })?;

    let fallback_name = if inspection.root.name.trim().is_empty() {
        "nextcloud-media".to_string()
    } else {
        inspection.root.name
    };
    let name = ensure_extension(probed.name.unwrap_or(fallback_name), &probed.content_type);
    let content_type = normalize_content_type(
        &name,
        inspection
            .root
            .content_type
            .as_deref()
            .unwrap_or(&probed.content_type),
    );
    let size = probed
        .size
        .or(inspection.root.size)
        .filter(|size| *size > 0 && *size <= super::MAX_DECLARED_MEDIA_SIZE)
        .unwrap_or(0);
    if size == 0 {
        return Err(AppError::Unavailable(
            "Nextcloud did not report a file size".into(),
        ));
    }
    let kind = media_kind_for(&name, &content_type);
    Ok(RemoteMedia {
        provider: MediaProvider::Nextcloud,
        url: direct_url.to_string(),
        name,
        size,
        content_type,
        kind,
        headers,
        etag: etag_from(
            probed.etag.as_deref().or(inspection.root.etag.as_deref()),
            size,
        ),
    })
}

pub(super) async fn unlock(
    client: &reqwest::Client,
    passwords: &ProviderPasswords,
    raw: &str,
) -> AppResult<()> {
    let share = parse_share_link(raw)
        .ok_or_else(|| AppError::Validation("not a Nextcloud share link".into()))?;
    inspect(client, passwords, &share).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_modern_share_links() {
        let share = parse_share_link("https://cloud.example.com/s/abcdef123456").unwrap();
        assert_eq!(share.host, "cloud.example.com");
        assert_eq!(share.prefix, "");
        assert_eq!(share.token, "abcdef123456");
        assert_eq!(share.path, None);

        let share = parse_share_link(
            "https://cloud.example.com/nextcloud/index.php/s/abcdef123456/download?path=%2FSub%2Fclip.mp4",
        )
        .unwrap();
        assert_eq!(share.prefix, "/nextcloud");
        assert_eq!(share.path.as_deref(), Some("/Sub/clip.mp4"));

        let share = parse_share_link(
            "https://cloud.example.com/index.php/s/abcdef123456?dir=%2FSub%20Folder",
        )
        .unwrap();
        assert_eq!(share.prefix, "");
        assert_eq!(share.path.as_deref(), Some("/Sub Folder"));
    }

    #[test]
    fn parses_legacy_share_links() {
        let share = parse_share_link(
            "https://cloud.example.com/nextcloud/public.php?service=files&t=abcdef123456",
        )
        .unwrap();
        assert_eq!(share.prefix, "/nextcloud");
        assert_eq!(share.token, "abcdef123456");
        assert_eq!(share.path, None);

        let share = parse_share_link(
            "https://cloud.example.com/public.php?t=abcdef123456&service=files&path=%2Fclip.mp4",
        )
        .unwrap();
        assert_eq!(share.prefix, "");
        assert_eq!(share.path.as_deref(), Some("/clip.mp4"));
    }

    #[test]
    fn rejects_other_links() {
        assert!(parse_share_link("https://cloud.example.com/s/short").is_none());
        assert!(parse_share_link("https://cloud.example.com/s/abcdef123456/other").is_none());
        assert!(parse_share_link("https://www.dropbox.com/s/abcdef123456").is_none());
        assert!(parse_share_link("https://cloud.example.com:8443/s/abcdef123456").is_none());
        assert!(parse_share_link("https://cloud.example.com/photos/abcdef123456").is_none());
        assert!(parse_share_link(
            "https://cloud.example.com/public.php?service=other&t=abcdef123456"
        )
        .is_none());
    }

    #[test]
    fn builds_child_links_that_round_trip() {
        let share =
            parse_share_link("https://cloud.example.com/nextcloud/index.php/s/abcdef123456")
                .unwrap();
        let url = child_url(&share, "Sub/My Clip.mp4");
        assert!(url.starts_with("https://cloud.example.com/nextcloud/s/abcdef123456?"));
        let child = parse_share_link(&url).unwrap();
        assert_eq!(child.prefix, "/nextcloud");
        assert_eq!(child.token, "abcdef123456");
        assert_eq!(child.path.as_deref(), Some("/Sub/My Clip.mp4"));
        assert_eq!(child.key(), share.key());
    }

    #[test]
    fn parses_webdav_listing() {
        let share = parse_share_link("https://cloud.example.com/s/abcdef123456").unwrap();
        let endpoint = share.endpoint(DavFlavor::Modern).unwrap();
        let xml = r#"<?xml version="1.0"?>
            <d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
              <d:response>
                <d:href>/public.php/dav/files/abcdef123456/</d:href>
                <d:propstat><d:prop>
                  <d:resourcetype><d:collection/></d:resourcetype>
                  <d:displayname>Share</d:displayname>
                </d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/public.php/dav/files/abcdef123456/My%20Video.mp4</d:href>
                <d:propstat><d:prop>
                  <d:displayname>My Video.mp4</d:displayname>
                  <d:getcontentlength>12345</d:getcontentlength>
                  <d:getcontenttype>video/mp4</d:getcontenttype>
                  <d:getetag>&quot;abc&quot;</d:getetag>
                </d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/public.php/dav/files/abcdef123456/Sub/</d:href>
                <d:propstat><d:prop>
                  <d:resourcetype><d:collection/></d:resourcetype>
                  <d:displayname>Sub</d:displayname>
                </d:prop></d:propstat>
              </d:response>
            </d:multistatus>"#;
        let entries = parse_propfind(xml, &share, &endpoint).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].relative, "");
        assert!(entries[0].is_folder);
        assert_eq!(entries[1].relative, "My Video.mp4");
        assert_eq!(entries[1].name, "My Video.mp4");
        assert_eq!(entries[1].size, Some(12_345));
        assert_eq!(entries[1].content_type.as_deref(), Some("video/mp4"));
        assert_eq!(entries[1].etag.as_deref(), Some("\"abc\""));
        assert_eq!(entries[2].relative, "Sub");
        assert!(entries[2].is_folder);
    }

    #[test]
    fn builds_media_metadata_from_a_listing_entry() {
        let entry = DavEntry {
            href_url: Url::parse(
                "https://cloud.example.com/public.php/dav/files/abcdef123456/communityservice.mp4",
            )
            .unwrap(),
            relative: "communityservice.mp4".into(),
            name: "communityservice.mp4".into(),
            size: Some(1_590_359_164),
            content_type: Some("video/mp4".into()),
            etag: Some("\"abc\"".into()),
            is_folder: false,
        };
        let media = media_from_entry(&entry, "Basic test").unwrap();
        assert_eq!(media.size, 1_590_359_164);
        assert_eq!(media.content_type, "video/mp4");
        assert_eq!(media.kind, MediaKind::Video);
        assert!(media
            .headers
            .iter()
            .any(|(name, value)| name == "Authorization" && value == "Basic test"));
        assert!(media.etag.contains("nextcloud-abc"));
    }

    #[test]
    fn builds_basic_auth_for_both_endpoints() {
        let share = parse_share_link("https://cloud.example.com/s/abcdef123456").unwrap();
        assert_eq!(
            auth_header(DavFlavor::Modern, &share, "pw"),
            "Basic YW5vbnltb3VzOnB3"
        );
        assert_eq!(
            auth_header(DavFlavor::Legacy, &share, "pw"),
            "Basic YWJjZGVmMTIzNDU2OnB3"
        );
    }

    #[test]
    fn keys_share_children_to_the_same_password() {
        let root = parse_share_link("https://cloud.example.com/s/abcdef123456").unwrap();
        let child =
            parse_share_link("https://cloud.example.com/s/abcdef123456?path=%2Fclip.mp4").unwrap();
        assert_eq!(root.key(), child.key());
        assert_eq!(
            password_key("https://cloud.example.com/index.php/s/abcdef123456/download").as_deref(),
            Some("nextcloud:cloud.example.com:abcdef123456")
        );
    }
}
