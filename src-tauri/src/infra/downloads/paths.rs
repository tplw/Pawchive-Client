use crate::shared::error::{AppError, AppResult};
use std::path::{Path, PathBuf};

pub(super) async fn remove_if_inside(root: &Path, path: &Path) {
    let Ok(root) = root.canonicalize() else {
        return;
    };
    let Ok(path) = path.canonicalize() else {
        return;
    };
    if path.starts_with(&root) {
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
    for index in 0..10_000 {
        let next = if index == 0 {
            candidate.clone()
        } else if ext.is_empty() {
            format!("{stem}-{index}")
        } else {
            format!("{stem}-{index}.{ext}")
        };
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
    for _ in 0..10 {
        let next = if ext.is_empty() {
            format!("{stem}-{}", uuid::Uuid::new_v4())
        } else {
            format!("{stem}-{}.{ext}", uuid::Uuid::new_v4())
        };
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

/// Locate a downloaded file under the current download root after the app
/// container moved. Creator batches keep the creator folder name, so prefer
/// the same one-level subfolder and only then fall back to the flat name.
pub(crate) fn relocated_download_path(download_dir: &Path, file_path: &Path) -> Option<PathBuf> {
    let name = file_path.file_name()?;
    if let Some(parent) = file_path.parent().and_then(|path| path.file_name()) {
        let nested = download_dir.join(parent).join(name);
        if nested.exists() {
            return Some(nested);
        }
    }
    let direct = download_dir.join(name);
    direct.exists().then_some(direct)
}

/// Resolve a saved download path against the current download root. The iOS
/// app container can move between installs, so a path recorded in the player
/// queue or a post can be stale even though the file is still under the
/// root.
pub(crate) fn local_media_file(root: &Path, requested: &Path) -> AppResult<PathBuf> {
    let file = match requested.canonicalize() {
        Ok(file) => file,
        Err(error) => relocated_download_path(root, requested)
            .and_then(|candidate| candidate.canonicalize().ok())
            .ok_or_else(|| AppError::Io(format!("could not read media file: {error}")))?,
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

#[cfg(test)]
mod tests {
    use super::{local_media_file, relocated_download_path};
    use crate::shared::error::AppError;
    use std::fs;

    #[test]
    fn relocates_flat_and_creator_folder_downloads() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("flat.mp4"), b"x").unwrap();
        assert_eq!(
            relocated_download_path(root.path(), std::path::Path::new("/old/Downloads/flat.mp4")),
            Some(root.path().join("flat.mp4"))
        );

        let creator = root.path().join("Ada");
        fs::create_dir_all(&creator).unwrap();
        fs::write(creator.join("clip.mp4"), b"x").unwrap();
        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/Ada/clip.mp4"),
            ),
            Some(creator.join("clip.mp4"))
        );

        // A flat file that shares the name must not shadow the creator
        // subfolder download after a container move.
        fs::write(root.path().join("clip.mp4"), b"flat").unwrap();
        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/Ada/clip.mp4"),
            ),
            Some(creator.join("clip.mp4"))
        );

        assert_eq!(
            relocated_download_path(
                root.path(),
                std::path::Path::new("/old/Downloads/missing.mp4"),
            ),
            None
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
