//! Destination space checks. No external drive or application data is
//! modified when the query fails or the destination is disconnected.

use crate::shared::error::{AppError, AppResult};
use crate::shared::task::blocking;
use std::path::Path;

#[cfg(windows)]
pub(super) fn file_id(path: &Path, opened: Option<&std::fs::File>) -> std::io::Result<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    unsafe extern "C" {
        fn pawchive_file_id(
            handle: *mut std::ffi::c_void,
            volume: *mut u64,
            index: *mut u64,
        ) -> i32;
    }
    let owned;
    let file = match opened {
        Some(file) => file,
        None => {
            // Query metadata only. FILE_FLAG_BACKUP_SEMANTICS permits a
            // directory handle for the download drive's root folder.
            owned = std::fs::File::options()
                .access_mode(0)
                .custom_flags(0x0200_0000)
                .open(path)?;
            &owned
        }
    };
    let (mut volume, mut index) = (0, 0);
    // SAFETY: file outlives the call and both output pointers are valid.
    if unsafe { pawchive_file_id(file.as_raw_handle(), &mut volume, &mut index) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(format!("{volume}:{index}"))
}

#[derive(Debug, Clone, Copy)]
struct Space {
    volume: u64,
    available: u64,
}

fn space(path: &Path) -> Option<Space> {
    #[cfg(windows)]
    let path = {
        use std::os::windows::ffi::OsStrExt;
        let mut encoded: Vec<u16> = path.as_os_str().encode_wide().collect();
        if encoded.contains(&0) {
            return None;
        }
        encoded.push(0);
        encoded
    };
    #[cfg(unix)]
    let path = {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?
    };
    unsafe extern "C" {
        fn pawchive_space(
            path: *const std::ffi::c_void,
            available: *mut u64,
            volume: *mut u64,
        ) -> i32;
    }
    let mut info = Space {
        volume: 0,
        available: 0,
    };
    // SAFETY: path is a live, NUL-terminated native path and the outputs
    // point to separate u64 fields. The function retains no pointers.
    let ok = unsafe { pawchive_space(path.as_ptr().cast(), &mut info.available, &mut info.volume) };
    (ok != 0).then_some(info)
}

pub(super) fn volume(path: &Path) -> Option<u128> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        unsafe extern "C" {
            fn pawchive_volume_uuid(path: *const std::ffi::c_char, uuid: *mut u8) -> i32;
        }
        let native = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut uuid = [0; 16];
        // SAFETY: both buffers are valid for the duration of this call.
        if unsafe { pawchive_volume_uuid(native.as_ptr(), uuid.as_mut_ptr()) } != 0
            && uuid != [0; 16]
        {
            return Some(u128::from_ne_bytes(uuid));
        }
    }
    space(path)
        .filter(|v| v.volume != 0)
        .map(|v| u128::from(v.volume))
}

const HEADROOM: u64 = 16 * 1024 * 1024;

/// True permits resumable staging. On a fresh request, prefer a direct
/// write over an unnecessary out-of-space failure. A validated prefix
/// always stays in private storage until the file can be completed.
fn plan(
    size: u64,
    offset: u64,
    destination: Option<Space>,
    staging: Option<Space>,
) -> AppResult<bool> {
    let remaining = size
        .checked_sub(offset)
        .ok_or_else(|| AppError::Io("Invalid download offset".into()))?;
    let fits = |disk: Space, bytes: u64| bytes <= disk.available.saturating_sub(HEADROOM);
    if destination.is_some_and(|disk| !fits(disk, size)) {
        return Err(AppError::Io("Not enough space in the downloads folder. Free space or choose another folder, then retry.".into()));
    }
    let Some(staging) = staging else {
        return Ok(true);
    };
    let shared = destination.is_some_and(|disk| {
        disk.volume == staging.volume || disk.volume == 0 || staging.volume == 0
    });
    let needed = if shared {
        remaining.saturating_add(size)
    } else {
        remaining
    };
    if fits(staging, needed) {
        return Ok(true);
    }
    if offset == 0 {
        return Ok(false);
    }
    Err(AppError::Io("Not enough temporary storage to resume. Free space and retry. The partial download is saved.".into()))
}

pub(super) async fn preflight(
    file: &Path,
    staging: Option<&Path>,
    size: Option<u64>,
    offset: u64,
) -> AppResult<bool> {
    let Some(dir) = file.parent() else {
        return Err(AppError::Io("Missing download folder".into()));
    };
    let dir = dir.to_owned();
    let staging = staging.map(Path::to_owned);
    blocking(move || {
        plan(
            size.unwrap_or(1),
            offset,
            space(&dir),
            staging.as_deref().and_then(space),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    const GIB: u64 = 1024 * 1024 * 1024;

    #[test]
    fn checks_real_free_space_without_creating_the_requested_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert!(space(dir.path()).is_some_and(|v| v.available > 0));
        let gone = dir.path().join("disconnected");
        assert!(space(&gone).is_none());
        assert!(!gone.exists());
    }

    #[test]
    fn large_transfers_count_only_remaining_bytes_and_choose_an_affordable_path() {
        let drive = |volume, gib| {
            Some(Space {
                volume,
                available: gib * GIB,
            })
        };
        // Account for both the private staging file and the destination.
        assert!(plan(50 * GIB, 40 * GIB, drive(1, 61), drive(1, 61)).unwrap());
        assert!(plan(50 * GIB, 40 * GIB, drive(1, 51), drive(2, 11)).unwrap());
        assert!(plan(50 * GIB, 40 * GIB, drive(1, 51), drive(1, 51)).is_err());
        assert!(plan(50 * GIB, 40 * GIB, drive(1, 51), drive(2, 9)).is_err());
        // Fresh transfers may use one copy on the destination when a second
        // full copy would fail. A valid partial must never be discarded.
        assert!(!plan(50 * GIB, 0, drive(1, 51), drive(2, 6)).unwrap());
        assert!(!plan(50 * GIB, 0, drive(1, 51), drive(1, 51)).unwrap());
        assert!(plan(50 * GIB, 0, drive(1, 49), drive(2, 100)).is_err());
        assert!(plan(50 * GIB, 0, drive(1, 100), drive(2, 100)).unwrap());
        assert!(plan(50 * GIB, 0, None, None).unwrap());
        assert!(plan(40, 41, None, None).is_err());
        assert!(plan(u64::MAX, 0, drive(1, 60), drive(1, 60)).is_err());
    }
}
