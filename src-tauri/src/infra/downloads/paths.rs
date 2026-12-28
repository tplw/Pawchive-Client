use crate::shared::error::{AppError, AppResult};
use std::path::{Path, PathBuf};

pub(super) async fn remove_if_inside(root: &Path, path: &Path) {
    // Inspect without following the last component. A replaced symlink
    // must never turn cleanup into deletion of a different download.
    if !tokio::fs::symlink_metadata(path)
        .await
        .is_ok_and(|meta| meta.is_file())
    {
        return;
    }
    let (Ok(root), Ok(resolved)) = (
        tokio::fs::canonicalize(root).await,
        tokio::fs::canonicalize(path).await,
    ) else {
        return;
    };
    if resolved.starts_with(root) {
        let _ = tokio::fs::remove_file(path).await;
    }
}

pub(super) async fn reserve_unique_path(dir: &Path, name: &str) -> AppResult<(String, PathBuf)> {
    let candidate = if name.trim().is_empty() {
        "media".to_string()
    } else {
        name.to_string()
    };
    let (stem, ext) = split_name(&candidate);
    let numbered = (0..10_000).map(|index| {
        if index == 0 {
            candidate.clone()
        } else if ext.is_empty() {
            format!("{stem}-{index}")
        } else {
            format!("{stem}-{index}.{ext}")
        }
    });
    let random = (0..10).map(|_| {
        if ext.is_empty() {
            format!("{stem}-{}", uuid::Uuid::new_v4())
        } else {
            format!("{stem}-{}.{ext}", uuid::Uuid::new_v4())
        }
    });
    for next in numbered.chain(random) {
        let path = dir.join(&next);
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .await
        {
            Ok(file) => {
                drop(file);
                return Ok((next, path));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(AppError::Io(format!(
                    "could not reserve download file: {error}"
                )))
            }
        }
    }
    Err(AppError::Io(
        "could not find a unique filename for the download".into(),
    ))
}

pub(super) fn split_name(name: &str) -> (String, String) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            (stem.to_string(), ext.to_string())
        }
        _ => (name.to_string(), String::new()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocatedDownload {
    pub path: PathBuf,
    /// The recorded path was stale and the file was found under the current
    /// download root instead.
    pub relocated: bool,
}

fn nonempty_file(path: &Path) -> bool {
    path.is_file()
        && std::fs::metadata(path)
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
}

/// Locate a downloaded file against the current download root.
///
/// A moved app container leaves absolute paths stale on iOS. The recorded path
/// wins when it is still usable; otherwise try the creator folder named by the
/// old path, then the flat file under the current root.
fn locate_with(
    root: &Path,
    recorded: &Path,
    valid: impl Fn(&Path) -> bool,
) -> Option<LocatedDownload> {
    let name = recorded.file_name()?;
    let parent = recorded.parent().and_then(Path::file_name);
    let mut candidates: Vec<(PathBuf, bool)> = vec![(recorded.to_path_buf(), false)];
    if let Some(parent) = parent {
        let nested = root.join(parent).join(name);
        if nested != recorded {
            candidates.push((nested, true));
        }
    }
    let flat = root.join(name);
    if flat != recorded && !candidates.iter().any(|(path, _)| *path == flat) {
        candidates.push((flat, true));
    }
    candidates
        .into_iter()
        .find(|(path, _)| valid(path))
        .map(|(path, relocated)| LocatedDownload { path, relocated })
}

pub(crate) fn locate_download(root: &Path, recorded: &Path) -> Option<LocatedDownload> {
    locate_with(root, recorded, |path| path.is_file())
}

pub(crate) fn locate_nonempty_download(root: &Path, recorded: &Path) -> Option<LocatedDownload> {
    locate_with(root, recorded, nonempty_file)
}

/// The folder a retry should write into. Keep the current creator folder when
/// the record is already under the root, and recover a creator folder name
/// from a stale container path when it still exists.
pub(crate) fn download_folder(root: &Path, recorded: &Path) -> PathBuf {
    let parent = recorded.parent().unwrap_or(root);
    if parent != root && parent.starts_with(root) {
        return parent.to_path_buf();
    }
    if let Some(name) = parent.file_name() {
        let nested = root.join(name);
        if nested.is_dir() {
            return nested;
        }
    }
    root.to_path_buf()
}

/// Resolve a saved download path against the current download root and keep it
/// inside that root. The iOS app container can move between installs, so a path
/// recorded in the player queue or a post can be stale even though the file is
/// still under the root.
pub(crate) fn local_media_file(root: &Path, requested: &Path) -> AppResult<PathBuf> {
    let located = locate_nonempty_download(root, requested);
    let file = match located {
        Some(located) => located
            .path
            .canonicalize()
            .map_err(|error| AppError::Io(format!("could not read media file: {error}")))?,
        None => {
            return Err(AppError::Io(
                "could not read media file: file not found".into(),
            ))
        }
    };
    if !file.starts_with(root) {
        return Err(AppError::UnsafeUrl(
            "local media must be inside the download folder".into(),
        ));
    }
    if !file.is_file() {
        return Err(AppError::NotFound);
    }
    Ok(file)
}

use crate::shared::models::FileHealth;

fn health_error(error: std::io::Error) -> FileHealth {
    if error.kind() == std::io::ErrorKind::NotFound {
        FileHealth::Missing
    } else {
        FileHealth::Inaccessible
    }
}

/// Validate the selected file itself. Never substitute a different file when
/// the user explicitly locates a replacement.
pub(crate) fn inspect_download(
    root: &Path,
    path: &Path,
    expected: Option<i64>,
) -> Result<(), FileHealth> {
    let canonical = path.canonicalize().map_err(health_error)?;
    if !canonical.starts_with(root) {
        return Err(FileHealth::Inaccessible);
    }
    let meta = canonical.metadata().map_err(health_error)?;
    if !meta.is_file() {
        return Err(FileHealth::Inaccessible);
    }
    if meta.len() == 0 || expected.is_some_and(|size| size > 0 && size as u64 != meta.len()) {
        return Err(FileHealth::Incomplete);
    }
    std::fs::File::open(canonical).map_err(health_error)?;
    Ok(())
}

pub(crate) fn checked_download(
    root: &Path,
    recorded: &Path,
    expected: Option<i64>,
) -> Result<PathBuf, FileHealth> {
    let canonical = root.canonicalize().map_err(|e| match health_error(e) {
        FileHealth::Missing => FileHealth::Disconnected,
        _ => FileHealth::Inaccessible,
    })?;
    match inspect_download(&canonical, recorded, expected) {
        Ok(()) => Ok(recorded.to_path_buf()),
        Err(FileHealth::Missing) => {
            // A fresh mobile container can still contain the old download.
            // Do not replace a damaged or unreadable original by guessing.
            let candidate = locate_download(root, recorded).ok_or(FileHealth::Missing)?;
            inspect_download(&canonical, &candidate.path, expected)?;
            Ok(candidate.path)
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::{download_folder, local_media_file, locate_download, locate_nonempty_download};
    use crate::shared::error::AppError;
    use std::fs;
    use std::path::Path;

    fn located(root: &Path, recorded: &str) -> Option<std::path::PathBuf> {
        locate_download(root, Path::new(recorded)).map(|found| found.path)
    }

    #[test]
    fn relocates_flat_and_creator_folder_downloads() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("flat.mp4"), b"x").unwrap();
        assert_eq!(
            located(root.path(), "/old/Downloads/flat.mp4"),
            Some(root.path().join("flat.mp4"))
        );
        assert!(
            locate_download(root.path(), Path::new("/old/Downloads/flat.mp4"))
                .unwrap()
                .relocated
        );

        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        fs::write(creator.join("clip.mp4"), b"x").unwrap();
        assert_eq!(
            located(root.path(), "/old/Downloads/Ada/clip.mp4"),
            Some(creator.join("clip.mp4"))
        );

        // A flat file that shares the name must not shadow the creator
        // subfolder download after a container move.
        fs::write(root.path().join("clip.mp4"), b"flat").unwrap();
        assert_eq!(
            located(root.path(), "/old/Downloads/Ada/clip.mp4"),
            Some(creator.join("clip.mp4"))
        );

        assert_eq!(located(root.path(), "/old/Downloads/missing.mp4"), None);
    }

    #[test]
    fn keeps_a_still_valid_recorded_path_first() {
        let root = tempfile::tempdir().unwrap();
        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        let recorded = creator.join("clip.mp4");
        fs::write(&recorded, b"x").unwrap();
        // A same-named flat file must not steal a valid recorded path.
        fs::write(root.path().join("clip.mp4"), b"flat").unwrap();

        let found = locate_download(root.path(), &recorded).unwrap();
        assert_eq!(found.path, recorded);
        assert!(!found.relocated);
    }

    #[test]
    fn playlist_validation_requires_a_nonempty_file() {
        let root = tempfile::tempdir().unwrap();
        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        let empty = root.path().join("clip.mp4");
        fs::write(&empty, b"").unwrap();
        fs::write(creator.join("clip.mp4"), b"full").unwrap();

        // The empty flat file is skipped in favor of the nonempty creator
        // file for the same stale creator path.
        assert_eq!(
            locate_nonempty_download(root.path(), Path::new("/old/Downloads/Ada/clip.mp4"))
                .unwrap()
                .path,
            creator.join("clip.mp4")
        );
        assert_eq!(locate_nonempty_download(root.path(), &empty), None);
    }

    #[test]
    fn download_folder_keeps_the_creator_subfolder() {
        let root = tempfile::tempdir().unwrap();
        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();

        assert_eq!(
            download_folder(root.path(), &creator.join("clip.mp4")),
            creator
        );
        assert_eq!(
            download_folder(
                root.path(),
                Path::new("/old/Containers/Downloads/Ada/clip.mp4"),
            ),
            creator
        );
        assert_eq!(
            download_folder(root.path(), Path::new("/old/Downloads/missing.mp4")),
            root.path()
        );
    }

    #[test]
    fn resolves_local_media_under_the_current_download_root() {
        let root = tempfile::tempdir().unwrap();
        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        let file = creator.join("clip.mp4");
        fs::write(&file, b"x").unwrap();
        let root = root.path().canonicalize().unwrap();

        // A recorded path from a previous container still resolves.
        let relocated = local_media_file(
            &root,
            std::path::Path::new("/old/Containers/Downloads/Ada/clip.mp4"),
        )
        .unwrap();
        assert_eq!(relocated, file.canonicalize().unwrap());

        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("secret.mp4");
        fs::write(&outside_file, b"x").unwrap();
        assert!(matches!(
            local_media_file(&root, &outside_file),
            Err(AppError::UnsafeUrl(_))
        ));
        assert!(matches!(
            local_media_file(&root, std::path::Path::new("/old/Downloads/missing.mp4")),
            Err(AppError::Io(_))
        ));
    }
}

#[cfg(test)]
mod health_tests {
    use super::*;
    use std::fs;

    #[cfg(unix)]
    #[tokio::test]
    async fn cleaning_a_replaced_download_never_unlinks_a_symlink_target() {
        let tmp = tempfile::tempdir().unwrap();
        let saved = tmp.path().join("other.mp4");
        let reserved = tmp.path().join("queued.mp4");
        fs::write(&saved, b"existing file").unwrap();
        std::os::unix::fs::symlink(&saved, &reserved).unwrap();
        remove_if_inside(tmp.path(), &reserved).await;
        assert_eq!(fs::read(&saved).unwrap(), b"existing file");
        assert!(fs::symlink_metadata(&reserved).unwrap().is_symlink());
    }

    #[test]
    fn disconnected_downloads_recover_without_claiming_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("drive");
        let file = root.join("clip.mp4");
        let inspect = || checked_download(&root, &file, Some(5));
        assert_eq!(inspect(), Err(FileHealth::Disconnected));
        fs::create_dir(&root).unwrap();
        assert_eq!(inspect(), Err(FileHealth::Missing));
        for bytes in [b"".as_slice(), b"bad", b"too long"] {
            fs::write(&file, bytes).unwrap();
            assert_eq!(inspect(), Err(FileHealth::Incomplete));
        }
        fs::write(&file, b"media").unwrap();
        assert_eq!(inspect().unwrap(), file);
        let outside = dir.path().join("other.mp4");
        fs::write(&outside, b"media").unwrap();
        assert_eq!(
            inspect_download(&root, &outside, Some(5)),
            Err(FileHealth::Inaccessible)
        );
        let moved = dir.path().join("old/Downloads/clip.mp4");
        assert_eq!(checked_download(&root, &moved, Some(5)).unwrap(), file);
    }
}
