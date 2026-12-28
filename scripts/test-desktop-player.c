// Cross-platform native playback probe. Supply the URL of a silent 12 s
// H.264 file with a keyframe each second. No application data is accessed.
#ifdef _WIN32
#include "WindowsPlayback.c"
#else
#include "LinuxPlayback.c"
#include <webkit2/webkit2.h>
#endif
#include <math.h>
#include <stdio.h>

#ifndef _WIN32
// A running clock and a decoded pixbuf are insufficient. Inspect the
// actual composited window for the test pattern and a WebKit overlay.
static int visible_frame(GtkWidget *host) {
    GdkPixbuf *screen = gdk_pixbuf_get_from_window(gtk_widget_get_window(host), 0, 0, 320, 180);
    if (!screen) return 0;
    if (gdk_pixbuf_get_width(screen) < 320 || gdk_pixbuf_get_height(screen) < 180) {
        g_object_unref(screen);
        return 0;
    }
    int channels = gdk_pixbuf_get_n_channels(screen), stride = gdk_pixbuf_get_rowstride(screen);
    const guchar *pixels = gdk_pixbuf_get_pixels(screen);
    unsigned colored = 0;
    for (int y=35; y<170; y+=5) for (int x=10; x<310; x+=5) {
        const guchar *pixel = pixels + y * stride + x * channels;
        if (MAX(MAX(pixel[0],pixel[1]),pixel[2]) - MIN(MIN(pixel[0],pixel[1]),pixel[2]) > 100)
            colored++;
    }
    const guchar *label = pixels + 10 * stride + 10 * channels;
    int overlay = label[0] > 240 && label[1] > 240 && label[2] > 240;
    printf("colored pixels=%u overlay=%d\n", colored, overlay);
    g_object_unref(screen);
    return colored > 300 && overlay;
}
static unsigned draws;
static gboolean count_draws(GtkWidget *widget, cairo_t *cr, gpointer data) {
    (void)widget;
    (void)cr;
    (void)data;
    ++draws;
    return FALSE;
}
#endif

static int floating_video(void) {
#ifdef _WIN32
    return floating != NULL;
#else
    return picture != NULL;
#endif
}

static void pump(void) {
#ifdef _WIN32
    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    Sleep(100);
#else
    gint64 until = g_get_monotonic_time() + 100000;
    while (g_get_monotonic_time() < until) {
        while (gtk_events_pending()) gtk_main_iteration();
        g_usleep(2000);
    }
#endif
}

static int run_test(void *host, const char *source, uint64_t id) {
    double controls[] = {1, 0, 0, 0, 0, 320, 180, 0, 1};
#ifdef _WIN32
    if (id == 2) controls[0] = 1.5;
#endif
    int step = 0;
    int elapsed = 0;
    double position = 0;
    for (int i = 0; i < 400; ++i) {
        double out[7] = {0};
        pump();
        if (!paw_update(id, host, i == 0 ? source : NULL, controls, out)) {
            fprintf(stderr, "player failed step=%d\n", step);
            return 3;
        }
        controls[2] = -1;
        controls[7] = 0;
        ++elapsed;
        if (i % 10 == 0) printf("step=%d state=%.0f pos=%.3f duration=%.1f frame=%.0fx%.0f floating=%d\n",
            step, out[0], out[1], out[2], out[4], out[5], floating_video());
        if (out[0] == 3) return step == 7 && out[2] > 11.5 ? 0 : 4;
        if (out[0] != 2 || out[4] < 1 || out[5] < 1) continue;
        switch (step) {
            case 0:
                if (out[1] < 0.5) continue;
#ifndef _WIN32
                if (!visible_frame(host)) return 13;
#endif
                controls[7] = 1;
                break;
            case 1:
                if (!floating_video() || elapsed < 4) continue;
                controls[7] = 1;
                controls[0] = 0;
                break;
            case 2:
                if (floating_video() || elapsed < 3) continue;
                position = out[1];
#ifndef _WIN32
                draws = 0;
#endif
                break;
            case 3:
                if (elapsed < 7) continue;
                if (fabs(out[1]-position) > 0.2) return 5;
#ifndef _WIN32
                printf("draws while paused=%u\n", draws);
                if (draws > 3) return 10;
                draws = 0;
#endif
                controls[2] = 6;
                break;
            case 4:
                if (fabs(out[1]-6) > 0.6 || elapsed < 3) continue;
#ifndef _WIN32
                if (!draws) return 11;
                draws = 0;
#endif
                controls[2] = 0;
                break;
            case 5:
                if (elapsed >= 30 && out[1] > 0.3) {
                    fprintf(stderr,"paused seek to zero stayed at %.3f\n",out[1]);
                    return 6;
                }
                if (out[1] > 0.3 || elapsed < 3) continue;
#ifndef _WIN32
                if (!draws) return 11;
#endif
                controls[0] = 1;
                break;
            case 6:
                if (out[1] < 0.5) continue;
#ifdef _WIN32
                float actual = 0;
                if (FAILED(IMFPMediaPlayer_GetRate(player, &actual)) || actual != 1) {
                    fprintf(stderr, "expected normal speed after resume, got %.2f\n", actual);
                    return 12;
                }
#endif
                controls[2] = 9;
                break;
            default: continue;
        }
        ++step;
        elapsed = 0;
    }
    return 7;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    setbuf(stdout,NULL);
#ifdef _WIN32
    if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED))) return 8;
    HWND host = CreateWindowW(L"STATIC", L"Playback check", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        0, 0, 480, 300, NULL, NULL, GetModuleHandleW(NULL), NULL);
#else
    gtk_init(&argc, &argv);
    GtkWidget *host = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    GtkWidget *wk = webkit_web_view_new();
    gtk_container_add(GTK_CONTAINER(host), wk);
    gtk_window_set_default_size(GTK_WINDOW(host), 320, 180);
    g_signal_connect(wk, "draw", G_CALLBACK(count_draws), NULL);
    gtk_widget_show_all(host);
    webkit_web_view_load_html(WEBKIT_WEB_VIEW(wk),
        "<html><body style='margin:0;background:#181818'>"
        "<div style='position:fixed;inset:0 0 auto;height:24px;background:white'></div></body></html>", NULL);
    for (int i = 0; i < 50 && webkit_web_view_is_loading(WEBKIT_WEB_VIEW(wk)); ++i) pump();
    pump();
    // Match Tauri: an opaque first page, then a cutout under the controls.
    GdkRGBA transparent = {0};
    webkit_web_view_set_background_color(WEBKIT_WEB_VIEW(wk), &transparent);
    webkit_web_view_evaluate_javascript(WEBKIT_WEB_VIEW(wk),
        "document.body.style.background='transparent'", -1, NULL, NULL, NULL, NULL, NULL);
#endif
    int result = 0;
    for (int cycle = 1; cycle <= 2; ++cycle) {
        result = run_test(host,argv[1],cycle);
        paw_stop(cycle);
        if (player || floating_video()) return 9;
        printf("cycle=%d result=%d released=1\n", cycle, result);
        if (result) break;
    }
#ifdef _WIN32
    DestroyWindow(host);
    CoUninitialize();
#else
    gtk_widget_destroy(host);
#endif
    return result;
}
