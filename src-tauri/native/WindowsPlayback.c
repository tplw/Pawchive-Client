// MFPlay dispatches its callbacks on the creating thread (Tauri's UI thread).
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <initguid.h>
#include <mfplay.h>
#include <stdint.h>

static IMFPMediaPlayer *player;
static HWND video, floating;
static uint64_t active;
static BOOL ready, ended, failed, seeking;
static double pending, rate, volume;
static const GUID timeFormat = {0};

static HRESULT STDMETHODCALLTYPE query(IMFPMediaPlayerCallback *self, REFIID iid, void **out) {
    if (!out) return E_POINTER;
    *out = NULL;
    if (!IsEqualIID(iid, &IID_IUnknown) && !IsEqualIID(iid, &IID_IMFPMediaPlayerCallback))
        return E_NOINTERFACE;
    *out = self;
    return S_OK;
}
static ULONG STDMETHODCALLTYPE reference(IMFPMediaPlayerCallback *self) {
    (void)self; return 1; // Static callback lives for the process lifetime.
}
static void STDMETHODCALLTYPE event(IMFPMediaPlayerCallback *self, MFP_EVENT_HEADER *e) {
    (void)self;
    if (!player || e->pMediaPlayer != player) return;
    if (FAILED(e->hrEvent) || e->eEventType == MFP_EVENT_TYPE_ERROR) failed = TRUE;
    if (e->eEventType == MFP_EVENT_TYPE_MEDIAITEM_SET) ready = TRUE;
    if (e->eEventType == MFP_EVENT_TYPE_POSITION_SET) seeking = FALSE;
    if (e->eEventType == MFP_EVENT_TYPE_PLAYBACK_ENDED) ended = TRUE;
}
static IMFPMediaPlayerCallbackVtbl table = {query, reference, reference, event};
static IMFPMediaPlayerCallback callback = {&table};

static void dock(void) {
    if (!floating) return;
    SetParent(video, GetWindow(floating, GW_OWNER));
    DestroyWindow(floating);
    floating = NULL;
}
static LRESULT CALLBACK picture_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_CLOSE) { dock(); return 0; }
    if (msg == WM_SIZE && video) {
        MoveWindow(video, 0, 0, LOWORD(lp), HIWORD(lp), TRUE);
        if (player) IMFPMediaPlayer_UpdateVideo(player);
    }
    return DefWindowProcW(hwnd,msg,wp,lp);
}
static void toggle(HWND host) {
    if (floating) { dock(); return; }
    WNDCLASSW wc = {0};
    wc.lpfnWndProc = picture_proc;
    wc.lpszClassName = L"PawchivePicture";
    wc.hInstance = GetModuleHandleW(NULL);
    RegisterClassW(&wc);
    floating = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, wc.lpszClassName,
        L"Pawchive", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT,
        480, 300, host, NULL, wc.hInstance, NULL);
    if (floating) {
        SetParent(video, floating);
        ShowWindow(floating, SW_SHOWNOACTIVATE);
    }
}
void paw_stop(uint64_t id) {
    if (id != active) return;
    if (player) {
        IMFPMediaPlayer_Shutdown(player);
        IMFPMediaPlayer_Release(player);
        player = NULL;
    }
    dock();
    if (video) DestroyWindow(video);
    video = NULL;
    active = 0;
}
static double seconds(BOOL duration) {
    PROPVARIANT value = {0};
    HRESULT hr = duration ? IMFPMediaPlayer_GetDuration(player, &timeFormat, &value)
                          : IMFPMediaPlayer_GetPosition(player, &timeFormat, &value);
    double result = SUCCEEDED(hr) ? value.hVal.QuadPart / 10000000.0 : 0;
    PropVariantClear(&value);
    return result;
}
int paw_update(uint64_t id, HWND host, const char *url, const double *a, double *out) {
    if (url) {
        WCHAR wide[2048];
        if (!host || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,url,-1,wide,2048)) return 0;
        paw_stop(active);
        active = id;
        ready = ended = failed = seeking = FALSE;
        pending = -1;
        rate = 0;
        volume = -1;
        video = CreateWindowExW(WS_EX_TRANSPARENT,L"STATIC",NULL,WS_CHILD | WS_DISABLED,
            0,0,1,1,host,NULL,GetModuleHandleW(NULL),NULL);
        if (!video || FAILED(MFPCreateMediaPlayer(wide,FALSE,MFP_OPTION_NONE,&callback,video,&player))) return 0;
    }
    if (active != id || !player || failed) return 0;
    if (a[2] >= 0) pending = a[2];
    out[0] = 1;
    if (!ready) return 1;
    SIZE size = {0};
    if (a[5] > 0) {
        if (FAILED(IMFPMediaPlayer_GetNativeVideoSize(player,&size,NULL)) || !size.cy) return 0;
        out[4] = size.cx; out[5] = size.cy; out[6] = 1;
        if (a[7]) toggle(host);
        if (!floating) {
            double scale = GetDpiForWindow(host) / 96.0;
            SetWindowPos(video, HWND_BOTTOM,(int)(a[3]*scale),(int)(a[4]*scale),
                (int)(a[5]*scale),(int)(a[6]*scale),SWP_NOACTIVATE|SWP_SHOWWINDOW);
        }
        IMFPMediaPlayer_UpdateVideo(player);
    }
    if (volume != a[1]) {
        if (FAILED(IMFPMediaPlayer_SetVolume(player,(float)a[1]))) return 0;
        volume = a[1];
    }
    if (pending >= 0) {
        PROPVARIANT pos = {0};
        pos.vt = VT_I8;
        pos.hVal.QuadPart = (LONGLONG)(pending * 10000000.);
        if (pending || rate) {
            if (FAILED(IMFPMediaPlayer_SetPosition(player,&timeFormat,&pos))) return 0;
            seeking = TRUE;
        }
        pending = -1;
    }
    if (rate != a[0] && !ended) {
        if (a[0] > 0 && (a[0] != 1 || rate > 0) &&
            FAILED(IMFPMediaPlayer_SetRate(player,(float)a[0]))) return 0;
        if (FAILED(a[0] ? IMFPMediaPlayer_Play(player) : IMFPMediaPlayer_Pause(player))) return 0;
        rate = a[0];
    }
    MFP_MEDIAPLAYER_STATE state;
    if (FAILED(IMFPMediaPlayer_GetState(player,&state))) return 0;
    out[2] = seconds(TRUE);
    out[1] = ended ? out[2] : seconds(FALSE);
    out[3] = -1; // MFPlay does not report contiguous buffered timestamps.
    out[0] = ended ? 3 : (!seeking && (!rate || state == MFP_MEDIAPLAYER_STATE_PLAYING) ? 2 : 1);
    return 1;
}

#include <mfapi.h>
#include <mfidl.h>

// MFPlay exposes stream selection on the media item. Reapply the item and
// restore the position after changing audio. Embedded text has no MFPlay sink.
int paw_tracks(uint64_t id, int kind, int index,
               void (*add)(void *, int, int, const char *, int), void *context) {
    if (id != active || !player || !ready || kind > 0) return 0;
    IMFPMediaItem *item = NULL;
    if (FAILED(IMFPMediaPlayer_GetMediaItem(player, &item)) || !item) return 0;
    DWORD count = 0;
    BOOL audio[256] = {0};
    int ok = 0;
    if (FAILED(IMFPMediaItem_GetNumberOfStreams(item, &count))) goto done;
    if (count > 256) count = 256;
    for (DWORD i = 0; i < count; ++i) {
        PROPVARIANT type = {0};
        if (SUCCEEDED(IMFPMediaItem_GetStreamAttribute(item, i, &MF_MT_MAJOR_TYPE, &type))
                && type.vt == VT_CLSID && type.puuid)
            audio[i] = IsEqualGUID(type.puuid, &MFMediaType_Audio);
        PropVariantClear(&type);
    }
    if (kind == 0) {
        if (index < 0 || (DWORD)index >= count || !audio[index]) goto done;
        for (DWORD i = 0; i < count; ++i)
            if (audio[i] && FAILED(IMFPMediaItem_SetStreamSelection(item,i,(int)i == index))) goto done;
        double position = seconds(FALSE);
        if (FAILED(IMFPMediaPlayer_SetMediaItem(player,item))) goto done;
        pending = position;
        rate = 0;
        ready = FALSE;
    }
    for (DWORD i = 0; i < count; ++i) {
        if (!audio[i]) continue;
        PROPVARIANT lang = {0};
        char label[128] = {0};
        BOOL selected = FALSE;
        if (SUCCEEDED(IMFPMediaItem_GetStreamAttribute(item,i,&MF_SD_LANGUAGE,&lang))
                && lang.vt == VT_LPWSTR && lang.pwszVal)
            WideCharToMultiByte(CP_UTF8,0,lang.pwszVal,-1,label,127,NULL,NULL);
        PropVariantClear(&lang);
        IMFPMediaItem_GetStreamSelection(item,i,&selected);
        add(context,0,(int)i,label,selected);
    }
    ok = 1;
done:
    IMFPMediaItem_Release(item);
    return ok;
}
