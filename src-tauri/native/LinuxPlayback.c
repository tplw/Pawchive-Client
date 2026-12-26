// All GTK work runs on Tauri's main thread. GStreamer owns the decoding threads.
#include <gtk/gtk.h>
#include <gst/gst.h>
#include <stdint.h>

static GstElement *player, *sink;
static GtkWidget *web, *picture;
static uint64_t active;
static guint timer;
static gulong draw_handler;
static GdkRectangle rect;
static double pending, speed;
static gboolean prepared, seeking, ended;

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
    if (picture) gtk_widget_queue_draw(picture);
    else if (web) gtk_widget_queue_draw_area(web,rect.x,rect.y,rect.width,rect.height);
    return G_SOURCE_CONTINUE;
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
    g_signal_connect(picture,"destroy",G_CALLBACK(gtk_widget_destroyed),&picture);
    gtk_widget_show_all(picture);
}

void paw_stop(uint64_t id) {
    if (!active || active != id) return;
    if (timer) g_source_remove(timer);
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
    timer = draw_handler = active = 0;
}

static int start(uint64_t id, const char *url, gboolean video) {
    paw_stop(active);
    if (!gst_init_check(NULL,NULL,NULL)) return 0;
    active = id;
    speed = 1;
    pending = -1;
    prepared = seeking = ended = FALSE;
    player = gst_element_factory_make("playbin",NULL);
    if (!player) return 0;
    if (video) {
        GList *windows = gtk_window_list_toplevels();
        for (GList *p = windows; p && !web; p = p->next) web = find_web(p->data);
        g_list_free(windows);
        if (!web) return 0;
        g_object_add_weak_pointer(G_OBJECT(web),(gpointer *)&web);
        draw_handler = g_signal_connect(web,"draw",G_CALLBACK(paint),NULL);
        timer = g_timeout_add(16,repaint,NULL);
    }
    sink = gst_element_factory_make(video ? "gdkpixbufsink" : "fakesink",NULL);
    if (!sink) return 0;
    gst_object_ref_sink(sink);
    if (video) g_object_set(sink,"post-messages",FALSE,NULL);
    g_object_set(player,"uri",url,"video-sink",sink,NULL);
    return gst_element_set_state(player,GST_STATE_PAUSED) != GST_STATE_CHANGE_FAILURE;
}

int paw_update(uint64_t id, void *host, const char *url, const double *a, double *out) {
    (void)host;
    if (url && !start(id,url,a[5]>0)) return 0;
    if (id != active || !player || (a[5]>0 && !web)) return 0;
    if (a[2]>=0) pending = a[2];
    rect = (GdkRectangle){(int)a[3],(int)a[4],(int)a[5],(int)a[6]};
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
    g_object_set(player,"volume",a[1],NULL);
    if (!ended && gst_element_set_state(player,a[0]>0 ? GST_STATE_PLAYING : GST_STATE_PAUSED)
            == GST_STATE_CHANGE_FAILURE) return 0;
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

int paw_tracks(uint64_t id, int kind, int index,
               void (*add)(void *, int, int, const char *, int), void *context) {
    if (id != active || !player || !prepared) return 0;
    for (int k = 0; k < 2; ++k) {
        const char *current = k ? "current-text" : "current-audio";
        gint count = 0, selected = -1;
        guint flags = 0;
        g_object_get(player, k ? "n-text" : "n-audio", &count, "flags", &flags, NULL);
        if (kind == k) {
            if (index >= count) return 0;
            if (k) {
                // GstPlayFlags.TEXT controls rendering. A current-text of
                // -1 alone means auto-select, which would leave text visible.
                flags = index < 0 ? flags & ~(1u << 2) : flags | (1u << 2);
                g_object_set(player, "flags", flags, NULL);
            }
            if (index >= 0) g_object_set(player, current, index, NULL);
        }
        g_object_get(player, current, &selected, NULL);
        if (k && !(flags & (1u << 2))) selected = -1;
        for (int i = 0; i < MIN(256, count); ++i) {
            GstTagList *tags = NULL;
            gchar *label = NULL;
            g_signal_emit_by_name(player, k ? "get-text-tags" : "get-audio-tags", i, &tags);
            if (tags) {
                if (!gst_tag_list_get_string(tags, GST_TAG_TITLE, &label))
                    gst_tag_list_get_string(tags, GST_TAG_LANGUAGE_CODE, &label);
                gst_tag_list_unref(tags);
            }
            add(context, k, i, label ? label : "", i == selected);
            g_free(label);
        }
    }
    return 1;
}

void paw_preview(uint64_t id, void (*copy)(void *, const unsigned char *, size_t), void *ctx) {
    if (active != id || !sink || seeking || !web) return;
    GdkPixbuf *frame = NULL;
    g_object_get(sink,"last-pixbuf",&frame,NULL);
    if (!frame) return;
    int w = gdk_pixbuf_get_width(frame), h = gdk_pixbuf_get_height(frame);
    double ratio = MIN(144.0/w, 80.0/h);
    GdkPixbuf *thumb = gdk_pixbuf_scale_simple(frame,MAX(1,(int)(w*ratio)),
        MAX(1,(int)(h*ratio)),GDK_INTERP_BILINEAR);
    g_object_unref(frame);
    if (!thumb) return;
    gchar *data = NULL;
    gsize len = 0;
    if (gdk_pixbuf_save_to_buffer(thumb,&data,&len,"jpeg",NULL,"quality","65",NULL)) {
        copy(ctx,(const unsigned char *)data,len);
        g_free(data);
    }
    g_object_unref(thumb);
}
