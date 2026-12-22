#![forbid(unsafe_code)]
pub mod capture;
pub mod envelope;
pub mod search;
pub mod storage;
pub mod windows_paths;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Operation {
    pub op: Kind,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Copy,
    Move,
    Remove,
}
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Pending,
    Unknown,
    Completed,
    Failed,
}
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Item {
    pub operation: Operation,
    pub revision: String,
    pub logical_bytes: u64,
    pub entries: u64,
    pub state: State,
    pub error: Option<Failure>,
}
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Job {
    pub version: u32,
    pub id: String,
    pub root: String,
    pub root_identity: String,
    pub scope: String,
    pub created: u64,
    pub protect: Vec<String>,
    pub items: Vec<Item>,
}
/// A failed request.
///
/// `effect_state` answers the question a caller must not get wrong: did anything
/// happen? `none` — nothing was written. `applied` — the change is published even
/// though the call failed, so repeating it is wrong. `unknown` — the failure was
/// caught mid-flight and the caller has to go and look.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Box<str>>,
    pub phase: Box<str>,
    pub retryable: bool,
    pub effect_state: Box<str>,
    pub next_action: Box<str>,
    pub message: String,
}
impl Failure {
    pub fn new(code: &str, message: impl ToString) -> Self {
        Self {
            code: code.into(),
            reason: None,
            phase: "preflight".into(),
            retryable: false,
            effect_state: "none".into(),
            next_action: match code {
                "ERR_INVALID_ENCODING" => "Use a dedicated document/binary reader, or inspect with view=hex; do not replace invalid bytes with lossy text.",
                "METADATA_UNSUPPORTED" => "Use a filesystem/platform or dedicated tool that preserves the source metadata. Changing the permission selector or blindly retrying cannot repair this limitation.",
                "LOCK_UNSUPPORTED" => "Use a local drive or the shell for this filesystem; retrying cannot add lock support.",
                "PATH_CHANGED" => "Restart the query; the directory changed during enumeration. No complete result is available.",
                "REFERENCE_EXPIRED" => "Release the expired result and acquire a new observation; references never grant authority.",
                "REVISION_CONFLICT" => "Inspect the current revision before preparing a new request; do not blindly retry.",
                "CREDENTIAL_DENIED" => "Choose a non-credential path; do not bypass the credential fence or change the permission selector to remove it.",
                "PATH_RESTRICTED" => "Inspect the real path and linked/special components; do not bypass no-follow protection.",
                _ => "Correct the request or inspect the manifest.",
            }.into(),
            message: message.to_string(),
        }
    }
    /// Only actual authorization-mode/root denials may carry selector advice.
    pub fn policy(reason: &str, message: impl ToString) -> Self {
        let mut failure = Self::new("POLICY_DENIED", message);
        failure.reason = Some(reason.into());
        failure
    }
    pub fn unknown(message: impl ToString) -> Self {
        let mut e = Self::new("RESULT_UNKNOWN", message);
        e.phase = "execute".into();
        e.effect_state = "unknown".into();
        e.next_action = "Inspect postconditions; never blindly retry this item.".into();
        e
    }
}
impl From<std::io::Error> for Failure {
    fn from(e: std::io::Error) -> Self {
        let code = match e.kind() {
            std::io::ErrorKind::NotFound => "NOT_FOUND",
            std::io::ErrorKind::PermissionDenied => "ACCESS_DENIED",
            std::io::ErrorKind::AlreadyExists => "REVISION_CONFLICT",
            _ => "IO_ERROR",
        };
        Self::new(code, e)
    }
}
impl From<serde_json::Error> for Failure {
    fn from(e: serde_json::Error) -> Self {
        Self::new("INVALID_ARGUMENT", e)
    }
}

/// 归一化 POSIX 路径，消去空段、点段与可回退的上级段。
fn normalize_linux_path(text: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in text.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// 从已经替换为正斜杠并去掉 `\\?\` 前缀的路径提取 WSL 内的 Linux 路径。
fn linux_from_wsl_unc(target: &str) -> Option<String> {
    let lower = target.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("//wsl.localhost/")
        .or_else(|| lower.strip_prefix("//wsl$/"))?;
    let (distro, path) = rest.split_once('/')?;
    if distro.is_empty() {
        return None;
    }
    Some(normalize_linux_path(path))
}

/// Linux home 下的凭据位置：只判断 `/home/<user>/<credential>` 与 `/root/<credential>`。
fn linux_home_credential(linux: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        ".ssh",
        ".aws",
        ".azure",
        ".config/gcloud",
        ".kube",
        ".docker/config.json",
        ".netrc",
        "_netrc",
        ".git-credentials",
        ".npmrc",
        ".pypirc",
        ".dsh/.credentials.yaml",
        ".dsh/.credentials.yml",
        ".gnupg",
        ".password-store",
        ".config/gh",
        ".cargo/credentials",
        ".cargo/credentials.toml",
        ".vault-token",
        ".pgpass",
        ".local/share/keyrings",
        ".config/op",
    ];
    let lower = linux.to_ascii_lowercase();
    let relative = if let Some(rest) = lower.strip_prefix("/root/") {
        rest
    } else if let Some(rest) = lower.strip_prefix("/home/") {
        let Some((user, tail)) = rest.split_once('/') else {
            return false;
        };
        if user.is_empty() || user == "." || user == ".." {
            return false;
        }
        tail
    } else {
        return false;
    };
    SUFFIXES.iter().any(|suffix| {
        relative == *suffix
            || relative
                .strip_prefix(suffix)
                .is_some_and(|tail| tail.starts_with('/'))
    })
}

impl Request {
    /// The workspace root as a path, for rendering a relative display path.
    pub fn root_path(&self) -> std::path::PathBuf {
        std::path::PathBuf::from(&self.root)
    }
    /// Apply the host's credential policy to each actual traversal target.
    pub fn denies_path(&self, path: &std::path::Path) -> bool {
        let normalize = |value: &std::path::Path| {
            let mut text = value.to_string_lossy().replace('\\', "/");
            if text
                .get(..8)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
            {
                text = format!("//{}", &text[8..]);
            } else if text.starts_with("//?/") {
                text = text[4..].to_owned();
            }
            if cfg!(windows) || self.windows_paths {
                text.to_lowercase()
            } else {
                text
            }
        };
        let target = normalize(path);
        if self.deny_roots.iter().any(|root| {
            let root = normalize(std::path::Path::new(root));
            target == root || target.starts_with(&format!("{}/", root.trim_end_matches('/')))
        }) {
            return true;
        }
        if !self.deny_credential_names {
            return false;
        }
        let linux = linux_from_wsl_unc(&target).or_else(|| {
            (target.starts_with('/') && !target.starts_with("//"))
                .then(|| normalize_linux_path(&target))
        });
        if linux.as_deref().is_some_and(linux_home_credential) {
            return true;
        }
        static NAMES: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        NAMES.get_or_init(|| regex::Regex::new(r"(?i)(^|/)(id_(rsa|dsa|ecdsa|ed25519)(\.|$)|[^/]*credentials[^/]*\.(json|ya?ml|ini|toml)$|service-account[^/]*\.json$|\.env(\.|$))").expect("fixed credential expression")).is_match(&target)
    }
    pub fn authorize_path(&self, path: &std::path::Path) -> Result<()> {
        if self.denies_path(path) {
            return Err(Failure::new(
                "CREDENTIAL_DENIED",
                "Credential location refused by the operator's file policy",
            ));
        }
        if self.windows_paths {
            for component in path.components() {
                if let std::path::Component::Normal(name) = component {
                    windows_paths::validate_name(
                        name.to_str()
                            .ok_or_else(|| Failure::new("INVALID_ARGUMENT", "Non-UTF8 path"))?,
                    )?;
                }
            }
        }
        Ok(())
    }
    /// The denied roots as paths, in the lexical form the traversal compares
    /// against. The host sends absolute, canonicalized paths.
    pub fn deny_roots_paths(&self) -> Vec<std::path::PathBuf> {
        self.deny_roots
            .iter()
            .map(std::path::PathBuf::from)
            .collect()
    }
    /// Validates the optional host cache directory from the trusted envelope.
    ///
    /// The directory is only a hint: this crate never creates it, and an absent
    /// or unusable directory must degrade to the walk. Rejecting a malformed one
    /// here keeps a relative, oversized or NUL-bearing path from reaching the
    /// index layer where it could be joined to a workspace path.
    pub fn validate_cache_dir(&self) -> Result<()> {
        if let Some(directory) = &self.cache_dir {
            // Compare encoded bytes (WTF-8 on Windows), so a NUL or an oversized
            // UTF-16 path is measured the same way the OS encodes it.
            let encoded = directory.as_os_str().as_encoded_bytes();
            if !directory.is_absolute()
                || encoded.is_empty()
                || encoded.len() > 4096
                || encoded.contains(&0)
            {
                return Err(Failure::new(
                    "INVALID_ARGUMENT",
                    "cache_dir must be an absolute path of 1..4096 encoded bytes without NUL",
                ));
            }
        }
        Ok(())
    }
}
pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    #[serde(skip)]
    pub output_sink: Option<std::rc::Rc<capture::OutputSink>>,
    #[serde(skip)]
    pub output_budget: usize,
    /// Trusted envelope metadata; never accepted from the tool argument/request data plane.
    #[serde(skip)]
    pub storage: Option<storage::StorageContext>,
    /// Host-provided cache directory for the ops-index snapshot.
    ///
    /// Trusted envelope metadata: the host writes it on the request object and it
    /// is never read from a tool's `args`; model-visible arguments cannot set it.
    /// The wire name is `cache_dir`, matching the other request fields
    /// (`read_only`, `deny_roots`).
    ///
    /// `None` means the index is disabled for this request and every caller keeps
    /// the existing walk semantics. When present it must be an absolute path the
    /// host created private (0700 on POSIX); the worker never invents or widens
    /// it, and an unusable directory falls back to the walk without an error.
    #[serde(default)]
    pub cache_dir: Option<std::path::PathBuf>,
    pub root: String,
    #[serde(default)]
    pub read_only: bool,
    /// Delegation can strengthen POSIX checks to the originating Windows path semantics.
    #[serde(default)]
    pub windows_paths: bool,
    #[serde(default)]
    pub write_roots: Option<Vec<String>>,
    /// Absolute roots the traversal must not descend into or report. The host
    /// fills this with credential locations; the worker never reads them, so a
    /// glob or grep cannot even name them.
    #[serde(default)]
    pub deny_roots: Vec<String>,
    #[serde(default)]
    pub deny_credential_names: bool,
    #[serde(default)]
    pub root_identity: String,
    pub scope: String,
    pub tool: String,
    pub args: Value,
    #[serde(default)]
    pub job_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct BatchArgs {
    pub action: String,
    #[serde(default)]
    pub operations: Vec<Operation>,
    pub operations_ref: Option<String>,
    #[serde(default)]
    pub protect: Vec<String>,
    pub id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ResultArgs {
    pub action: String,
    pub id: Option<String>,
    pub items: Option<Vec<Value>>,
    #[serde(default)]
    pub offset: usize,
    pub limit: Option<usize>,
    pub max_bytes: Option<usize>,
    pub ttl_ms: Option<u64>,
    pub fields: Option<Vec<String>>,
    pub equals: Option<std::collections::BTreeMap<String, Value>>,
}

impl Job {
    pub fn authorize(&self, request: &Request) -> Result<()> {
        if self.version != 1
            || self.scope != request.scope
            || self.root != request.root
            || self.root_identity != request.root_identity
        {
            return Err(Failure::new(
                "POLICY_DENIED",
                "Job scope, root or version mismatch",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Request;

    /// A request with the host's credential-name policy enabled, as the file
    /// tools send it.
    fn denying_request() -> Request {
        serde_json::from_value(serde_json::json!({
            "root": "C:/workspace",
            "scope": "credential-names",
            "tool": "inspect_local_file",
            "args": {},
            "deny_credential_names": true
        }))
        .expect("a minimal request")
    }

    /// The host's credential-name list and the worker's expression are one
    /// policy: `credentials.toml` is a real store (Cargo's), so a traversal must
    /// refuse it exactly as it refuses the json/yaml forms, while a neighbour
    /// that only mentions the word stays readable.
    #[test]
    fn denies_toml_credential_names_like_the_host() {
        let request = denying_request();
        for denied in [
            "C:/x/credentials.toml",
            "C:/x/credentials.yaml",
            "C:/x/app-credentials.json",
        ] {
            assert!(
                request.denies_path(std::path::Path::new(denied)),
                "{denied} must be denied"
            );
        }
        assert!(!request.denies_path(std::path::Path::new("C:/x/credentials-notes.md")));
    }

    /// WSL UNC 与委托 Linux worker 的 POSIX home 形状共用同一凭据后缀策略，
    /// 不得把普通 UNC 或 home 下的项目路径一起冻结。
    #[test]
    fn denies_wsl_unc_and_posix_home_credentials_without_freezing_projects() {
        let request = denying_request();
        for denied in [
            r"\\wsl.localhost\Temp\home\u\.aws\credentials",
            r"\\wsl$\Temp\home\u\.ssh\config",
            r"\\wsl.localhost\Temp\home\u\.npmrc",
            r"\\wsl.localhost\Temp\home\u\.netrc",
            r"\\wsl.localhost\Temp\home\u\.vault-token",
            r"\\wsl.localhost\Temp\home\u\.gnupg\private-keys-v1.d\key",
            r"\\wsl.localhost\Temp\home\u\.config\gh\hosts.yml",
            r"\\wsl.localhost\Temp\home\u\.cargo\credentials.toml",
            r"\\wsl.localhost\Temp\root\.ssh\config",
            r"\\?\UNC\wsl.localhost\Temp\home\u\.aws\credentials",
            r"\\WSL.LOCALHOST\Temp\HOME\U\.AWS\CREDENTIALS",
            "/home/u/.aws/credentials",
            "/home/u/.ssh/config",
            "/root/.npmrc",
            "/home/u/.cargo/credentials.toml",
        ] {
            assert!(
                request.denies_path(std::path::Path::new(denied)),
                "{denied} must be denied"
            );
        }
        for allowed in [
            r"\\server\share\project\plain.txt",
            r"\\wsl.localhost\Temp\home\u\project\plain.txt",
            r"\\wsl$\Temp\home\u\project\.github\workflows\ci.yml",
            r"\\wsl.localhost\Temp\home\u\ssh-notes.txt",
            r"\\wsl.localhost\Temp\root\project\plain.txt",
            "/home/u/project/plain.txt",
            "/root/project/plain.txt",
        ] {
            assert!(
                !request.denies_path(std::path::Path::new(allowed)),
                "{allowed} must stay readable"
            );
        }
        let mut unfenced = denying_request();
        unfenced.deny_credential_names = false;
        assert!(!unfenced.denies_path(std::path::Path::new(
            r"\\wsl.localhost\Temp\home\u\.aws\credentials"
        )));
    }
}
