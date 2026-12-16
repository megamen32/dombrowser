//! Single issuer, single writer. Codes and the pinned client stay process-local.
use super::{Catalog, Grant};
use oauth_as::{
    ClientId, IssuedToken, MemoryStorage, RefreshTokenRecord, RevocationWindow, Storage,
    StorageError, WriteOutcome,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

type Result<T> = std::result::Result<T, StorageError>;

#[derive(Clone, Serialize, Deserialize)]
struct Snapshot {
    binding: String,
    catalog: Catalog,
    access: HashMap<String, Arc<IssuedToken>>,
    refresh: HashMap<String, Arc<RefreshTokenRecord>>,
    revoked: HashMap<String, SystemTime>,
}

struct Directory {
    path: PathBuf,
    lock: File,
}

impl Directory {
    fn open(path: &Path) -> super::Result<Self> {
        let lock = File::open(path)?;
        let meta = lock.metadata()?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err("issuer state directory must be private".into());
        }
        lock.try_lock()?;
        Ok(Self {
            path: path.to_owned(),
            lock,
        })
    }

    fn save(&self, data: &Snapshot) -> std::io::Result<()> {
        let pending = self.path.join("issuer.next");
        let bytes = serde_json::to_vec(data)?;
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&pending)?;
        std::io::Write::write_all(&mut f, &bytes)?;
        f.sync_all()?;
        fs::rename(pending, self.path.join("issuer.json"))?;
        // After rename a failed directory sync leaves durability uncertain. Never
        // continue serving the older in-memory credentials in that case.
        self.lock
            .sync_all()
            .expect("cannot sync OAuth state directory");
        Ok(())
    }
}

pub(super) struct Store {
    transient: MemoryStorage,
    directory: Option<Directory>,
    data: Mutex<Snapshot>,
}

impl Store {
    pub fn open(
        path: Option<&Path>,
        origin: &str,
        client: &str,
        document: &[u8],
        grants: Vec<Grant>,
    ) -> super::Result<Self> {
        let directory = path.map(Directory::open).transpose()?;
        let binding = oauth_as::pkce::code_challenge_s256(&serde_json::to_string(&(
            origin,
            client,
            serde_json::from_slice::<serde_json::Value>(document)?,
            &grants,
        ))?);
        let saved = match &directory {
            Some(dir) => match fs::read(dir.path.join("issuer.json")) {
                Ok(bytes) => Some(
                    serde_json::from_slice::<Snapshot>(&bytes)
                        .map_err(|_| "invalid issuer state")?,
                ),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(e.into()),
            },
            None => None,
        };
        let data = match saved {
            Some(data) if data.binding == binding => {
                super::validate(&data.catalog.current.values().cloned().collect::<Vec<_>>())?;
                data
            }
            Some(_) => return Err("issuer state does not match host configuration".into()),
            None => {
                let fresh = Snapshot {
                    binding,
                    catalog: Catalog::default().replace(grants)?,
                    access: HashMap::new(),
                    refresh: HashMap::new(),
                    revoked: HashMap::new(),
                };
                if let Some(dir) = &directory {
                    dir.save(&fresh)?;
                }
                fresh
            }
        };
        Ok(Self {
            transient: MemoryStorage::new(),
            directory,
            data: Mutex::new(data),
        })
    }

    fn update<T>(&self, apply: impl FnOnce(&mut Snapshot) -> T) -> Result<T> {
        let mut current = self.data.lock().unwrap();
        let mut next = current.clone();
        let output = apply(&mut next);
        if let Some(dir) = &self.directory {
            dir.save(&next)
                .map_err(|_| StorageError::new("cannot save OAuth state"))?;
        }
        *current = next;
        Ok(output)
    }

    pub fn catalog<T>(&self, read: impl FnOnce(&Catalog) -> T) -> T {
        read(&self.data.lock().unwrap().catalog)
    }

    pub fn replace(&self, grants: Vec<Grant>) -> Result<bool> {
        self.update(|s| {
            let Ok(next) = s.catalog.replace(grants) else {
                return false;
            };
            s.catalog = next;
            true
        })
    }

    pub fn viewer(&self, reference: &str) -> Option<Arc<IssuedToken>> {
        self.data.lock().unwrap().access.get(reference).cloned()
    }
}

impl Storage for Store {
    oauth_as::delegate_storage! {
        to transient;
        get_client, put_client, compare_and_swap_client,
        put_device_grant, get_device_grant, find_device_grant_by_user_code,
        take_device_grant, compare_and_swap_device_grant,
        put_authorization_code, compare_and_swap_authorization_code, take_authorization_code,
    }

    async fn delete_client(&self, _: &ClientId, _: RevocationWindow) -> Result<bool> {
        Err(StorageError::new("the host owns the pinned client"))
    }

    async fn put_token(&self, t: IssuedToken) -> Result<WriteOutcome> {
        self.update(|s| {
            if t.family_id
                .as_ref()
                .is_some_and(|k| s.revoked.contains_key(k))
            {
                return WriteOutcome::RefusedRevoked;
            }
            s.access.insert(
                oauth_as::pkce::code_challenge_s256(&t.access_token),
                Arc::new(t),
            );
            WriteOutcome::Applied
        })
    }

    async fn get_token(&self, key: &str) -> Result<Option<Arc<IssuedToken>>> {
        Ok(self.viewer(&oauth_as::pkce::code_challenge_s256(key)))
    }

    async fn delete_token(&self, key: &str) -> Result<()> {
        self.update(|s| {
            s.access.remove(&oauth_as::pkce::code_challenge_s256(key));
        })
    }

    async fn put_refresh_token(&self, t: RefreshTokenRecord) -> Result<WriteOutcome> {
        self.update(|s| {
            if s.revoked.contains_key(&t.family_id) {
                return WriteOutcome::RefusedRevoked;
            }
            s.refresh.insert(t.refresh_token.clone(), Arc::new(t));
            WriteOutcome::Applied
        })
    }

    async fn get_refresh_token(&self, key: &str) -> Result<Option<Arc<RefreshTokenRecord>>> {
        Ok(self.data.lock().unwrap().refresh.get(key).cloned())
    }

    async fn take_refresh_token(&self, key: &str) -> Result<Option<RefreshTokenRecord>> {
        self.update(|s| s.refresh.remove(key).map(Arc::unwrap_or_clone))
    }

    async fn rotate_refresh_token(
        &self,
        expected: &RefreshTokenRecord,
        spent: &RefreshTokenRecord,
        access: &IssuedToken,
        next: Option<&RefreshTokenRecord>,
    ) -> Result<bool> {
        self.update(|s| {
            if s.refresh.get(&expected.refresh_token).map(AsRef::as_ref) != Some(expected)
                || s.revoked.contains_key(&expected.family_id)
            {
                return false;
            }
            for t in std::iter::once(spent).chain(next) {
                s.refresh
                    .insert(t.refresh_token.clone(), Arc::new(t.clone()));
            }
            s.access.insert(
                oauth_as::pkce::code_challenge_s256(&access.access_token),
                Arc::new(access.clone()),
            );
            true
        })
    }

    async fn revoke_token_family(&self, family: &str, window: RevocationWindow) -> Result<u64> {
        if family.is_empty() {
            return Err(StorageError::new("missing family"));
        }
        self.update(|s| {
            let before = s.access.len() + s.refresh.len();
            let deadline = s.revoked.entry(family.to_owned()).or_insert(window.until);
            *deadline = (*deadline).max(window.until);
            s.access
                .retain(|_, t| t.family_id.as_deref() != Some(family));
            s.refresh.retain(|_, t| t.family_id != family);
            (before - s.access.len() - s.refresh.len()) as u64
        })
    }

    async fn sweep_expired(&self, now: SystemTime) -> Result<u64> {
        let removed = self.transient.sweep_expired(now).await?;
        let mut current = self.data.lock().unwrap();
        let mut next = current.clone();
        let expired = next.compact(now);
        if expired > 0 {
            if let Some(dir) = &self.directory {
                dir.save(&next)
                    .map_err(|_| StorageError::new("cannot compact OAuth state"))?;
            }
            *current = next;
        }
        Ok(removed + expired as u64)
    }
}

impl Snapshot {
    fn compact(&mut self, now: SystemTime) -> usize {
        let before = self.access.len() + self.refresh.len() + self.revoked.len();
        self.access.retain(|_, t| now < t.expires_at);
        self.refresh
            .retain(|_, t| t.expires_at.is_none_or(|exp| now < exp));
        self.revoked.retain(|_, exp| now < *exp);
        before - self.access.len() - self.refresh.len() - self.revoked.len()
    }
}

#[test]
fn compaction_respects_revocation_deadlines() {
    use std::time::{Duration, UNIX_EPOCH};
    let mut data = Snapshot {
        binding: String::new(),
        catalog: Catalog::default(),
        access: HashMap::new(),
        refresh: HashMap::new(),
        revoked: HashMap::from([("family".into(), UNIX_EPOCH + Duration::from_secs(1))]),
    };
    for (seconds, expected) in [(0, 0), (1, 1), (2, 0)] {
        assert_eq!(
            data.compact(UNIX_EPOCH + Duration::from_secs(seconds)),
            expected
        );
    }
}
