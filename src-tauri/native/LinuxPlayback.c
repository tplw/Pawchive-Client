// All GTK work runs on Tauri's main thread. GStreamer owns the decoding threads.
#include <gtk/gtk.h>
#include <gst/gst.h>
#include <stdint.h>

static GstElement *player, *sink;
static GtkWidget *web, *picture;
static uint64_t active;
static gint redraw_pending;
static gulong draw_handler;
static GdkRectangle rect;
static double pending, speed, volume;
static gboolean prepared, seeking, playing, ended;

static GtkWidget *find_web(GtkWidget *widget) {
    if (g_str_equal(G_OBJECT_TYPE_NAME(widget), "WebKitWebView")) return widget;
    if (!GTK_IS_CONTAINER(widget)) return NULL;
    GList *children = gtk_container_get_children(GTK_CONTAINER(widget));
    GtkWidget *result = NULL;
    for (GList *p = children; p && !result; p = p->next) result = find_web(p->data);
    g_list_free(children);
    return result;
}

static gboolean paint(GtkWidget *widget, cairo_t *cr, gpointer data) {
    (void)data;
    if (!sink || (picture && widget == web)) return FALSE;
    GdkPixbuf *image = NULL;
    g_object_get(sink,"last-pixbuf",&image,NULL);
    if (!image) return FALSE;
    GdkRectangle area = rect;
    if (widget != web) {
        area.x = area.y = 0;
        area.width = gtk_widget_get_allocated_width(widget);
        area.height = gtk_widget_get_allocated_height(widget);
    }
    int w = gdk_pixbuf_get_width(image), h = gdk_pixbuf_get_height(image);
    double scale = MIN((double)area.width/w, (double)area.height/h);
    cairo_save(cr);
    cairo_rectangle(cr,area.x,area.y,area.width,area.height);
    cairo_clip(cr);
    cairo_set_source_rgb(cr,0,0,0);
    cairo_paint(cr);
    if (scale > 0) {
        cairo_translate(cr,area.x+(area.width-w*scale)/2,area.y+(area.height-h*scale)/2);
        cairo_scale(cr,scale,scale);
        gdk_cairo_set_source_pixbuf(cr,image,0,0);
        cairo_paint(cr);
    }
    cairo_restore(cr);
    g_object_unref(image);
    return FALSE;
}

static gboolean repaint(gpointer data) {
    (void)data;
    g_atomic_int_set(&redraw_pending, 0);
    if (picture) gtk_widget_queue_draw(picture);
    else if (web) gtk_widget_queue_draw_area(web,rect.x,rect.y,rect.width,rect.height);
    return G_SOURCE_REMOVE;
}

// The sink can publish frames on a decoding thread. Only enqueue a single
// repaint at a time and let GTK pick up the latest frame on its UI thread.
static void frame_ready(GObject *object, GParamSpec *property, gpointer data) {
    (void)object;
    (void)property;
    (void)data;
    if (g_atomic_int_compare_and_exchange(&redraw_pending, 0, 1))
        g_idle_add_full(G_PRIORITY_HIGH_IDLE, repaint, NULL, NULL);
}

static void picture_closed(GtkWidget *widget, gpointer data) {
    (void)widget;
    (void)data;
    picture = NULL;
    if (web) gtk_widget_queue_draw_area(web,rect.x,rect.y,rect.width,rect.height);
}

static void toggle(void) {
    if (picture) { gtk_widget_destroy(picture); return; }
    picture = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(picture),"Pawchive");
    gtk_window_set_default_size(GTK_WINDOW(picture),480,270);
    gtk_window_set_keep_above(GTK_WINDOW(picture),TRUE);
    GtkWidget *area = gtk_drawing_area_new();
    gtk_container_add(GTK_CONTAINER(picture),area);
    g_signal_connect(area,"draw",G_CALLBACK(paint),NULL);
    g_signal_connect(picture,"destroy",G_CALLBACK(picture_closed),NULL);
    gtk_widget_queue_draw_area(web,rect.x,rect.y,rect.width,rect.height);
    gtk_widget_show_all(picture);
}

void paw_stop(uint64_t id) {
    if (!active || active != id) return;
    if (picture) gtk_widget_destroy(picture);
    if (web) {
        if (draw_handler) g_signal_handler_disconnect(web,draw_handler);
        g_object_remove_weak_pointer(G_OBJECT(web),(gpointer *)&web);
    }
    if (player) {
        gst_element_set_state(player,GST_STATE_NULL);
        gst_object_unref(player);
    }
    if (sink) gst_object_unref(sink);
    player = sink = NULL;
    web = NULL;
    draw_handler = active = 0;
}

static int start(uint64_t id, const char *url, gboolean video) {
    paw_stop(active);
    if (!gst_init_check(NULL,NULL,NULL)) return 0;
    active = id;
    speed = 1;
    pending = volume = -1;
    prepared = seeking = playing = ended = FALSE;
    player = gst_element_factory_make("playbin",NULL);
    if (!player) return 0;
    if (video) {
        GList *windows = gtk_window_list_toplevels();
        for (GList *p = windows; p && !web; p = p->next) web = find_web(p->data);
        g_list_free(windows);
        if (!web) return 0;
        g_object_add_weak_pointer(G_OBJECT(web),(gpointer *)&web);
        draw_handler = g_signal_connect(web,"draw",G_CALLBACK(paint),NULL);
    }
    sink = gst_element_factory_make(video ? "gdkpixbufsink" : "fakesink",NULL);
    if (!sink) return 0;
    gst_object_ref_sink(sink);
    if (video) {
        g_object_set(sink,"post-messages",FALSE,NULL);
        g_signal_connect(sink,"notify::last-pixbuf",G_CALLBACK(frame_ready),NULL);
    }
    g_object_set(player,"uri",url,"video-sink",sink,NULL);
    return gst_element_set_state(player,GST_STATE_PAUSED) != GST_STATE_CHANGE_FAILURE;
}

int paw_update(uint64_t id, void *host, const char *url, const double *a, double *out) {
    (void)host;
    if (url && !start(id,url,a[5]>0)) return 0;
    if (id != active || !player || (a[5]>0 && !web)) return 0;
    if (a[2]>=0) pending = a[2];
    GdkRectangle next = {(int)a[3],(int)a[4],(int)a[5],(int)a[6]};
    if (web && !picture && !gdk_rectangle_equal(&rect, &next)) {
        gtk_widget_queue_draw_area(web,rect.x,rect.y,rect.width,rect.height);
        gtk_widget_queue_draw_area(web,next.x,next.y,next.width,next.height);
    }
    rect = next;
    GstBus *bus = gst_element_get_bus(player);
    GstMessage *msg;
    gboolean failed = FALSE;
    while ((msg = gst_bus_pop(bus))) {
        switch (GST_MESSAGE_TYPE(msg)) {
            case GST_MESSAGE_ERROR: failed = TRUE; break;
            case GST_MESSAGE_EOS: ended = TRUE; break;
            case GST_MESSAGE_ASYNC_DONE: prepared = TRUE; seeking = FALSE; break;
            default: break;
        }
        gst_message_unref(msg);
    }
    gst_object_unref(bus);
    if (failed) return 0;
    out[0] = 1;
    if (!prepared) return 1;
    gint64 pos = 0, duration = 0;
    gst_element_query_position(player,GST_FORMAT_TIME,&pos);
    gst_element_query_duration(player,GST_FORMAT_TIME,&duration);
    if (pending > 0 || (pending == 0 && pos > 0) || (a[0]>0 && speed != a[0])) {
        if (a[0]>0) speed = a[0];
        gint64 target = pending >= 0 ? (gint64)(pending*GST_SECOND) : pos;
        if (!gst_element_seek(player,speed,GST_FORMAT_TIME,GST_SEEK_FLAG_FLUSH|GST_SEEK_FLAG_KEY_UNIT,
                GST_SEEK_TYPE_SET,target,GST_SEEK_TYPE_NONE,GST_CLOCK_TIME_NONE)) return 0;
        seeking = TRUE;
    }
    pending = -1;
    if (volume != a[1]) {
        volume = a[1];
        g_object_set(player,"volume",volume,NULL);
    }
    if (!ended && playing != (a[0] > 0)) {
        playing = a[0] > 0;
        if (gst_element_set_state(player,playing ? GST_STATE_PLAYING : GST_STATE_PAUSED)
                == GST_STATE_CHANGE_FAILURE) return 0;
    }
    if (web) {
        GdkPixbuf *image = NULL;
        g_object_get(sink,"last-pixbuf",&image,NULL);
        if (image) {
            out[4] = gdk_pixbuf_get_width(image);
            out[5] = gdk_pixbuf_get_height(image);
            out[6] = 1;
            if (a[7]) toggle();
            g_object_unref(image);
        }
    }
    out[0] = ended ? 3 : (seeking || (web && !out[4]) ? 1 : 2);
    out[1] = MAX(0,pos)/(double)GST_SECOND;
    out[3] = -1; // Unknown if the pipeline cannot supply time ranges.
    GstQuery *query = gst_query_new_buffering(GST_FORMAT_TIME);
    if (gst_element_query(player,query)) {
        for (guint i=0; i<gst_query_get_n_buffering_ranges(query); ++i) {
            gint64 from, to;
            if (gst_query_parse_nth_buffering_range(query,i,&from,&to) && from <= pos && pos < to) {
                out[3] = to/(double)GST_SECOND;
                break;
            }
        }
    }
    gst_query_unref(query);
    out[2] = MAX(0,duration)/(double)GST_SECOND;
    return 1;
}
