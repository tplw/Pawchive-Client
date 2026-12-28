// Only query the two directories involved in a transfer. No enumeration.
#include <stdint.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

// NTFS may give a replacement the creation time of the old file.
// Read the identity from the handle we intend to write through.
int pawchive_file_id(HANDLE handle, uint64_t *volume, uint64_t *index) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(handle, &info)) return 0;
    *volume = info.dwVolumeSerialNumber;
    *index = ((uint64_t)info.nFileIndexHigh << 32) | info.nFileIndexLow;
    return 1;
}

int pawchive_space(const wchar_t *path, uint64_t *available, uint64_t *volume) {
    ULARGE_INTEGER free_bytes;
    if (!GetDiskFreeSpaceExW(path, &free_bytes, NULL, NULL)) return 0;
    *available = free_bytes.QuadPart;
    wchar_t root[MAX_PATH + 1];
    DWORD serial = 0;
    if (GetVolumePathNameW(path, root, MAX_PATH + 1))
        GetVolumeInformationW(root, NULL, 0, &serial, NULL, NULL, NULL, 0);
    *volume = serial;
    return 1;
}
#else
#include <sys/statvfs.h>

int pawchive_space(const char *path, uint64_t *available, uint64_t *volume) {
    struct statvfs stats;
    if (statvfs(path, &stats) != 0) return 0;
    const uint64_t unit = stats.f_frsize ? stats.f_frsize : stats.f_bsize;
    const uint64_t blocks = stats.f_bavail;
    if (!unit || blocks > UINT64_MAX / unit) return 0;
    *available = unit * blocks;
    *volume = stats.f_fsid;
    return 1;
}
#endif

#if defined(__APPLE__)
#include <TargetConditionals.h>
#if TARGET_OS_OSX
#include <sys/attr.h>
#include <string.h>
#include <unistd.h>

// Device numbers can change across eject and remount. Prefer a persistent
// volume UUID for the local reconnect check when the filesystem provides it.
int pawchive_volume_uuid(const char *path, uint8_t *result) {
    struct attrlist attributes = {0};
    attributes.bitmapcount = ATTR_BIT_MAP_COUNT;
    attributes.volattr = ATTR_VOL_INFO | ATTR_VOL_UUID;
    struct { uint32_t length; uint8_t uuid[16]; } buffer = {0};
    if (getattrlist(path, &attributes, &buffer, sizeof(buffer), 0) != 0 ||
        buffer.length != sizeof(buffer)) return 0;
    memcpy(result, buffer.uuid, sizeof(buffer.uuid));
    return 1;
}
#endif
#endif
