package pw.pawchive.client

import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Rational
import android.view.Surface
import android.view.TextureView
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/** JNI enters from the blocking pool. All player and surface work stays on the UI thread. */
object NativePlayback {
  private val main = Handler(Looper.getMainLooper())
  private var active: Session? = null
  private var retired = 0L

  fun resize(inPicture: Boolean) {
    active?.resize(inPicture)
  }

  fun destroy(activity: MainActivity) {
    if (active?.activity === activity) close()
  }

  private fun close() {
    val session = active ?: return
    active = null
    retired = maxOf(retired, session.id)
    session.release()
  }

  @JvmStatic fun update(id: Long, url: String, args: DoubleArray): DoubleArray {
    val failure = doubleArrayOf(-1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    val task = FutureTask {
      try {
        if (url == "stop") {
          retired = maxOf(retired, id)
          if (active?.id == id) close()
          return@FutureTask failure
        }
        if (id <= retired) return@FutureTask failure
        if (url.isNotEmpty()) {
          if ((active?.id ?: 0) >= id) return@FutureTask failure
          close()
          val activity = MainActivity.current ?: return@FutureTask failure
          val session = Session(id, activity)
          active = session
          session.start(url, args[5] > 0)
        }
        active?.takeIf { it.id == id }?.sync(args) ?: failure
      } catch (_: Exception) {
        if (active?.id == id) close()
        failure
      }
    }
    main.post(task)
    return try { task.get(4, TimeUnit.SECONDS) } catch (_: Exception) { failure }
  }

  @JvmStatic fun preview(id: Long): String? {
    val task = FutureTask { active?.takeIf { it.id == id }?.preview() }
    main.post(task)
    return try {
      val bitmap = task.get(1, TimeUnit.SECONDS) ?: return null
      val out = java.io.ByteArrayOutputStream()
      try {
        if (!bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 65, out)) return null
        android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
      } finally { bitmap.recycle() }
    } catch (_: Exception) { null }
  }

  @JvmStatic fun tracks(id: Long, kind: Int, index: Int): String? {
    val task = FutureTask<String?> { active?.takeIf { it.id == id }?.tracks(kind, index) }
    main.post(task)
    return try { task.get(4, TimeUnit.SECONDS) } catch (_: Exception) { null }
  }

  private class Session(val id: Long, val activity: MainActivity) : TextureView.SurfaceTextureListener {
    private val player = MediaPlayer()
    private var view: TextureView? = null
    private var surface: Surface? = null
    private var ready = false
    private var rendering = false
    private var ended = false
    private var failed = false
    private var seeking = false
    private var seek = -1.0
    private var percent = 0
    private var rate = 0f
    private var bounds = DoubleArray(9)

    private var captions: TextView? = null

    fun preview(): android.graphics.Bitmap? {
      if (!ready || !rendering || failed || seeking) return null
      val width = player.videoWidth
      val height = player.videoHeight
      if (width <= 0 || height <= 0) return null
      val scale = minOf(144.0 / width, 80.0 / height)
      return view?.getBitmap(maxOf(1, (width * scale).toInt()), maxOf(1, (height * scale).toInt()))
    }

    fun tracks(kind: Int, index: Int): String {
      check(ready && !failed)
      val audio = MediaPlayer.TrackInfo.MEDIA_TRACK_TYPE_AUDIO
      val text = MediaPlayer.TrackInfo.MEDIA_TRACK_TYPE_TIMEDTEXT
      val info = player.trackInfo
      if (kind >= 0) {
        val type = if (kind == 0) audio else text
        if (index >= 0) {
          check(info[index].trackType == type)
          player.selectTrack(index)
        } else {
          val current = player.getSelectedTrack(text)
          if (current >= 0) player.deselectTrack(current)
        }
        if (kind == 1) captions?.text = ""
      }
      val result = JSONArray()
      info.take(256).forEachIndexed { i, track ->
        val t = track.trackType
        if (t == audio || (t == text && view != null)) {
          result.put(JSONObject().put("kind", if (t == audio) "audio" else "subtitle")
            .put("index", i).put("label", track.language ?: "")
            .put("selected", player.getSelectedTrack(t) == i))
        }
      }
      return result.toString()
    }

    fun start(url: String, video: Boolean) {
      if (video) {
        val parent = activity.findViewById<ViewGroup>(android.R.id.content)
        view = TextureView(activity).also {
          it.surfaceTextureListener = this
          parent.addView(it, 0, FrameLayout.LayoutParams(1, 1))
        captions = TextView(activity).apply {
          gravity = android.view.Gravity.BOTTOM or android.view.Gravity.CENTER_HORIZONTAL
          setTextColor(android.graphics.Color.WHITE)
          setShadowLayer(4f, 0f, 2f, android.graphics.Color.BLACK)
          parent.addView(this, 1, FrameLayout.LayoutParams(1, 1))
        }
        }
      }
      player.setOnTimedTextListener { _, cue ->
        if (active === this) captions?.text = cue?.text.orEmpty()
      }
      player.setOnPreparedListener { ready = true }
      player.setOnCompletionListener { ended = true }
      player.setOnErrorListener { _, _, _ -> failed = true; true }
      player.setOnSeekCompleteListener { seeking = false }
      player.setOnBufferingUpdateListener { _, value -> percent = value }
      player.setOnInfoListener { _, what, _ ->
        if (what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) rendering = true
        false
      }
      player.setDataSource(url)
      player.prepareAsync()
    }

    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, w: Int, h: Int) {
      surface = Surface(texture)
      player.setSurface(surface)
    }
    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
      player.setSurface(null)
      surface?.release()
      surface = null
      return true
    }
    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) { rendering = true }
    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, w: Int, h: Int) {}

    fun release() {
      view?.let {
        it.surfaceTextureListener = null
        (it.parent as? ViewGroup)?.removeView(it)
      }
      captions?.let { (it.parent as? ViewGroup)?.removeView(it) }
      player.release()
      surface?.release()
    }

    fun sync(a: DoubleArray): DoubleArray {
      check(!failed)
      if (a[2] >= 0) seek = a[2]
      val w = if (ready) player.videoWidth else 0
      val h = if (ready) player.videoHeight else 0
      val pip = Build.VERSION.SDK_INT >= 26 && activity.isInPictureInPictureMode
      bounds = a
      resize(pip)
      var picture = 0.0
      if (Build.VERSION.SDK_INT >= 26 && rendering && w > 0 && h > 0 && !pip &&
          activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
        picture = 1.0
        if (a[7] != 0.0) {
          val params = PictureInPictureParams.Builder()
          if (w.toDouble()/h in 0.42..2.38) params.setAspectRatio(Rational(w,h))
          picture = if (runCatching { activity.enterPictureInPictureMode(params.build()) }.getOrDefault(false)) 1.0 else -1.0
        }
      }
      return playback(a,w,h,picture)
    }

    fun resize(pip: Boolean) {
      val a = bounds
      val w = if (ready) player.videoWidth else 0
      val h = if (ready) player.videoHeight else 0
      view?.let {
        val parent = it.parent as ViewGroup
        val density = activity.resources.displayMetrics.density
        val width = if (pip) parent.width.toDouble() else a[5] * density
        val height = if (pip) parent.height.toDouble() else a[6] * density
        val scale = if (w > 0 && h > 0) minOf(width/w, height/h) else 1.0
        val vw = if (w > 0) w * scale else width
        val vh = if (h > 0) h * scale else height
        it.x = ((if (pip) 0.0 else a[3]*density) + (width-vw)/2).toFloat()
        it.y = ((if (pip) 0.0 else a[4]*density) + (height-vh)/2).toFloat()
        if (it.width != vw.toInt() || it.height != vh.toInt())
          it.layoutParams = FrameLayout.LayoutParams(vw.toInt(), vh.toInt())
        captions?.apply {
          x = it.x
          y = it.y
          if (this.width != vw.toInt() || this.height != vh.toInt()) {
            layoutParams = FrameLayout.LayoutParams(vw.toInt(), vh.toInt())
            setPadding(0,0,0,(vh * 0.08).toInt())
            setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, (vh * 0.055).toFloat())
          }
        }
      }
    }

    private fun playback(a: DoubleArray, w: Int, h: Int, picture: Double): DoubleArray {
      if (!ready || (view != null && surface == null)) return DoubleArray(7).also { it[0]=1.0 }
      if (seek >= 0) {
        if (seek > 0 || rate != 0f || player.currentPosition > 0) {
          seeking = true
          player.seekTo((seek*1000).toInt())
        }
        seek = -1.0
      }
      val volume = a[1].toFloat()
      player.setVolume(volume, volume)
      val speed = a[0].toFloat()
      if (speed != rate && !ended) {
        if (speed == 0f) player.pause()
        else {
          player.playbackParams = player.playbackParams.setSpeed(speed)
          player.start()
        }
        rate = speed
      }
      val duration = maxOf(0,player.duration)/1000.0
      val status = when {
        ended -> 3.0
        seeking || (view != null && !rendering) || (rate > 0 && !player.isPlaying) -> 1.0
        else -> 2.0
      }
      // Some Android devices rewind before onCompletion is delivered.
      val position = if (ended && duration > 0) duration else player.currentPosition / 1000.0
      return doubleArrayOf(status, position, duration, duration * percent / 100,
        w.toDouble(), h.toDouble(), picture)
    }
  }
}
