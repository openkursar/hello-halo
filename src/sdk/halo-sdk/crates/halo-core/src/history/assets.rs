use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
};

pub(super) fn directory(journal: &Path) -> PathBuf {
    journal.with_extension("").join("media")
}

fn checked_directory(journal: &Path) -> io::Result<PathBuf> {
    let stem = journal.file_stem().ok_or(ErrorKind::InvalidInput)?;
    if stem == "." || stem == ".." {
        return Err(ErrorKind::InvalidInput.into());
    }
    Ok(directory(journal))
}

pub(super) async fn store(journal: &Path, bytes: &[u8]) -> io::Result<String> {
    let path = checked_directory(journal)?;
    let bytes = bytes.to_vec();
    tokio::task::spawn_blocking(move || {
        let digest = hex::encode(Sha256::digest(&bytes));
        let dir = MediaDir::open(&path, true)?;
        match dir.verify(&digest, &bytes) {
            Ok(()) => return Ok(digest),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }

        // Publication and cleanup stay together even if the awaiting turn is cancelled.
        let temp = format!(".{}.tmp", uuid::Uuid::new_v4());
        let mut file = dir.file(&temp, true)?;
        let written = file.write_all(&bytes);
        drop(file);
        let published = written.and_then(|()| dir.publish(&temp, &digest));
        if let Err(error) = dir.remove(&temp) {
            tracing::warn!(%error, "Failed to remove staged history asset");
        }
        match published {
            Ok(()) => (),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => dir.verify(&digest, &bytes)?,
            Err(e) => return Err(e),
        }
        Ok(digest)
    })
    .await?
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Creates a private staging copy only. The caller verifies its contents before publication.
#[cfg(target_os = "macos")]
pub(crate) fn try_clone_media(journal: &Path, digest: &str, size: usize, destination: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawFd};

    if !valid_digest(digest) || !destination.is_absolute() { return false; }
    let (Some(parent), Some(name)) = (destination.parent(), destination.file_name()) else { return false; };
    let Ok(name) = CString::new(name.as_bytes()) else { return false; };
    let Ok(path) = checked_directory(journal) else { return false; };
    let Ok(source) = MediaDir::open(&path, false).and_then(|dir| dir.reader(digest, size)) else { return false; };
    let Ok(target) = OpenOptions::new().read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(parent) else { return false; };
    // Pin both descriptors through the clone. fclonefileat never overwrites an existing name.
    unsafe { libc::fclonefileat(source.as_raw_fd(), target.as_raw_fd(), name.as_ptr(), 0) == 0 }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn try_clone_media(_journal: &Path, _digest: &str, _size: usize, _destination: &Path) -> bool {
    false
}

pub(super) async fn load(journal: &Path, digest: &str, size: usize) -> io::Result<Vec<u8>> {
    if !valid_digest(digest) {
        return Err(io::Error::new(ErrorKind::InvalidData, "Invalid history asset digest"));
    }
    let path = checked_directory(journal)?;
    let digest = digest.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut file = MediaDir::open(&path, false)?.reader(&digest, size)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(size).map_err(io::Error::other)?;
        bytes.resize(size, 0);
        file.read_exact(&mut bytes)?;
        if file.read(&mut [0])? != 0 || hex::encode(Sha256::digest(&bytes)) != digest {
            return Err(corrupt());
        }
        Ok(bytes)
    })
    .await?
}

fn corrupt() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "History asset integrity check failed")
}

impl MediaDir {
    fn reader(&self, digest: &str, size: usize) -> io::Result<File> {
        let file = self.file(digest, false)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() != size as u64 {
            return Err(corrupt());
        }
        check_private(&meta)?;
        Ok(file)
    }

    fn verify(&self, digest: &str, bytes: &[u8]) -> io::Result<()> {
        let mut file = self.reader(digest, bytes.len())?;
        let mut buffer = [0; 16 * 1024];
        for chunk in bytes.chunks(buffer.len()) {
            file.read_exact(&mut buffer[..chunk.len()])?;
            if &buffer[..chunk.len()] != chunk {
                return Err(corrupt());
            }
        }
        if file.read(&mut [0])? != 0 {
            return Err(corrupt());
        }
        Ok(())
    }
}

use platform::{check_private, MediaDir};

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        },
    };

    pub(super) struct MediaDir(File);

    pub(super) fn check_private(meta: &fs::Metadata) -> io::Result<()> {
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return Err(ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    fn open_at(parent: &File, name: &str, flags: libc::c_int) -> io::Result<File> {
        let name = CString::new(name)?;
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_int,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // A successful open returns a fresh descriptor owned by this File.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    impl MediaDir {
        pub(super) fn open(path: &Path, create: bool) -> io::Result<Self> {
            let session = path.parent().ok_or(ErrorKind::InvalidInput)?;
            if create {
                fs::DirBuilder::new().recursive(true).mode(0o700).create(session)?;
            }
            let root = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
                .open(session)?;
            if create && unsafe { libc::mkdirat(root.as_raw_fd(), c"media".as_ptr(), 0o700) } != 0 {
                let error = io::Error::last_os_error();
                if error.kind() != ErrorKind::AlreadyExists {
                    return Err(error);
                }
            }
            let dir = open_at(&root, "media", libc::O_RDONLY | libc::O_DIRECTORY)?;
            check_private(&dir.metadata()?)?;
            Ok(Self(dir))
        }

        pub(super) fn file(&self, name: &str, create: bool) -> io::Result<File> {
            let flags = if create {
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL
            } else {
                libc::O_RDONLY | libc::O_NONBLOCK
            };
            open_at(&self.0, name, flags)
        }

        pub(super) fn publish(&self, temp: &str, digest: &str) -> io::Result<()> {
            let fd = self.0.as_raw_fd();
            let temp = CString::new(temp)?;
            let digest = CString::new(digest)?;
            if unsafe { libc::linkat(fd, temp.as_ptr(), fd, digest.as_ptr(), 0) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub(super) fn remove(&self, temp: &str) -> io::Result<()> {
            let temp = CString::new(temp)?;
            if unsafe { libc::unlinkat(self.0.as_raw_fd(), temp.as_ptr(), 0) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::*;

    pub(super) struct MediaDir {
        path: PathBuf,
        _handles: [File; 2],
    }

    pub(super) fn check_private(meta: &fs::Metadata) -> io::Result<()> {
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(ErrorKind::PermissionDenied.into());
        }
        Ok(())
    }

    impl MediaDir {
        pub(super) fn open(path: &Path, create: bool) -> io::Result<Self> {
            let session = path.parent().ok_or(ErrorKind::InvalidInput)?;
            // Deny delete sharing on both ancestors until the leaf operation completes.
            let pin = |dir: &Path| -> io::Result<File> {
                if create {
                    fs::create_dir_all(dir)?;
                }
                let handle = OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                    .open(dir)?;
                let meta = handle.metadata()?;
                if !meta.is_dir() {
                    return Err(corrupt());
                }
                check_private(&meta)?;
                Ok(handle)
            };
            Ok(Self { path: path.to_owned(), _handles: [pin(session)?, pin(path)?] })
        }

        pub(super) fn file(&self, name: &str, create: bool) -> io::Result<File> {
            OpenOptions::new().read(!create).write(create).create_new(create)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(self.path.join(name))
        }

        pub(super) fn publish(&self, temp: &str, digest: &str) -> io::Result<()> {
            fs::hard_link(self.path.join(temp), self.path.join(digest))
        }

        pub(super) fn remove(&self, temp: &str) -> io::Result<()> {
            fs::remove_file(self.path.join(temp))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("halo-assets-{}", uuid::Uuid::new_v4())))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[tokio::test]
    async fn concurrent_publication_is_complete_and_session_local() {
        let root = Fixture::new();
        let journal = root.0.join("first.jsonl");
        let other = root.0.join("other.jsonl");
        let bytes = vec![0xff; 256 * 1024];
        let expected = hex::encode(Sha256::digest(&bytes));
        let writers = (0..8).map(|_| async {
            let digest = store(&journal, &bytes).await.unwrap();
            assert_eq!(digest, expected);
            assert_eq!(load(&journal, &digest, bytes.len()).await.unwrap(), bytes);
        });
        futures::future::join_all(writers).await;
        let media = root.0.join("first/media");
        assert_eq!(fs::read_dir(&media).unwrap().count(), 1);
        assert_eq!(fs::read(media.join(&expected)).unwrap(), bytes);
        assert!(load(&other, &expected, bytes.len()).await.is_err());
        assert!(!directory(&other).exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(&media).unwrap().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(media.join(&expected)).unwrap().mode() & 0o777, 0o600);
        }
    }

    #[tokio::test]
    async fn damaged_assets_are_neither_accepted_nor_replaced() {
        let root = Fixture::new();
        let journal = root.0.join("session.jsonl");
        for name in ["..jsonl", "...jsonl"] {
            assert_eq!(
                store(&root.0.join(name), b"abc").await.unwrap_err().kind(),
                ErrorKind::InvalidInput
            );
        }
        let digest = store(&journal, b"abc").await.unwrap();
        assert_eq!(digest, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        for invalid in [
            digest.to_uppercase(),
            format!("../{}", &digest[3..]),
            digest[1..].to_owned(),
        ] {
            assert_eq!(
                load(&journal, &invalid, 3).await.unwrap_err().kind(),
                ErrorKind::InvalidData
            );
        }
        assert!(load(&journal, &digest, usize::MAX).await.is_err());
        let asset = directory(&journal).join(&digest);
        fs::write(&asset, b"xyz").unwrap();
        assert!(load(&journal, &digest, 3).await.is_err());
        assert!(store(&journal, b"abc").await.is_err());
        assert_eq!(fs::read(asset).unwrap(), b"xyz");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn clone_is_session_local_exclusive_and_independent() {
        use std::os::unix::fs::{symlink, MetadataExt};
        let root = Fixture::new();
        let journal = root.0.join("session.jsonl");
        let digest = store(&journal, b"abc").await.unwrap();
        let asset = directory(&journal).join(&digest);
        let target = root.0.join("display");
        assert!(!try_clone_media(&root.0.join("other.jsonl"), &digest, 3, &target));
        assert!(!try_clone_media(&journal, &digest, 4, &target));
        assert!(!try_clone_media(&journal, "../other", 3, &target));
        assert!(try_clone_media(&journal, &digest, 3, &target));
        assert_eq!(fs::read(&target).unwrap(), b"abc");
        assert_ne!(fs::metadata(&asset).unwrap().ino(), fs::metadata(&target).unwrap().ino());
        fs::write(&target, b"xyz").unwrap();
        assert!(!try_clone_media(&journal, &digest, 3, &target));
        assert_eq!(fs::read(&target).unwrap(), b"xyz");
        assert_eq!(load(&journal, &digest, 3).await.unwrap(), b"abc");
        fs::remove_file(&asset).unwrap();
        symlink(&target, &asset).unwrap();
        assert!(!try_clone_media(&journal, &digest, 3, &root.0.join("other")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_cannot_redirect_reads_or_writes() {
        use std::os::unix::fs::symlink;
        let root = Fixture::new();
        let journal = root.0.join("first.jsonl");
        let other = root.0.join("second.jsonl");
        let digest = store(&other, b"abc").await.unwrap();
        let media = directory(&journal);
        let session = media.parent().unwrap();
        symlink(other.with_extension(""), session).unwrap();
        assert!(store(&journal, b"other").await.is_err());
        assert!(load(&journal, &digest, 3).await.is_err());
        fs::remove_file(session).unwrap();
        fs::create_dir(session).unwrap();
        symlink(directory(&other), &media).unwrap();
        assert!(store(&journal, b"other").await.is_err());
        assert!(load(&journal, &digest, 3).await.is_err());
        fs::remove_file(&media).unwrap();
        store(&journal, b"first").await.unwrap();
        symlink(directory(&other).join(&digest), media.join(&digest)).unwrap();
        assert!(store(&journal, b"abc").await.is_err());
        assert!(load(&journal, &digest, 3).await.is_err());
        assert_eq!(fs::read_dir(directory(&other)).unwrap().count(), 1);
    }
}
