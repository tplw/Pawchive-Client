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
    GdkRGBA transparent = {0};
    webkit_web_view_set_background_color(WEBKIT_WEB_VIEW(wk), &transparent);
    gtk_container_add(GTK_CONTAINER(host), wk);
    gtk_window_set_default_size(GTK_WINDOW(host), 320, 180);
    g_signal_connect(wk, "draw", G_CALLBACK(count_draws), NULL);
    gtk_widget_show_all(host);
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
