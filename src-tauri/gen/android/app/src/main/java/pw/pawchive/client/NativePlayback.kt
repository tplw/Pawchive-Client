package pw.pawchive.client

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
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

  class TransportReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val session = active ?: return
      if (session.id == intent.getLongExtra("session", -1)) {
        session.remotePlayback(intent.action == "play")
      }
    }
  }

  @JvmStatic fun update(id: Long, url: String, args: DoubleArray, title: String, artist: String): DoubleArray {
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
          val session = Session(id, activity, title.ifBlank { "Pawchive" }, artist)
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

  private class Session(val id: Long, val activity: MainActivity, val title: String, val artist: String) : TextureView.SurfaceTextureListener {
    private val player = MediaPlayer()
    private var view: TextureView? = null
    private var surface: Surface? = null
    private var ready = false
    private var rendering = false
    private var ended = false
    private var failed = false
    private val buffer = PlaybackBuffer()
    private var seek = -1.0
    private var rate = 0f
    private var volume = -1f
    private var bounds = DoubleArray(9)

    private val media = MediaSession(activity, "Pawchive")
    private val notifications = activity.getSystemService(NotificationManager::class.java)
    private val notificationId = 5127
    private val channel = "playback"
    private var resumeRate = 1f
    private var remotePending = false

    private fun publishState() {
      val playing = rate > 0
      val state = if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
      media.setPlaybackState(PlaybackState.Builder()
        .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
          PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO)
        .setState(state, player.currentPosition.toLong(), rate).build())
      val action = if (playing) "pause" else "play"
      val icon = if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
      val intent = Intent(activity, TransportReceiver::class.java).setAction(action).putExtra("session", id)
      val button = PendingIntent.getBroadcast(activity, id.toInt(), intent, PendingIntent.FLAG_IMMUTABLE)
      val open = PendingIntent.getActivity(activity, 0, Intent(activity, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
      @Suppress("DEPRECATION")
      val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(activity, channel)
        else Notification.Builder(activity)
      @Suppress("DEPRECATION")
      val notification = builder.setSmallIcon(android.R.drawable.ic_media_play)
        .setContentTitle(title).setContentText(artist).setContentIntent(open)
        .setOnlyAlertOnce(true).setOngoing(playing).setShowWhen(false)
        .addAction(icon, if (playing) "Pause" else "Play", button)
        .setStyle(Notification.MediaStyle().setMediaSession(media.sessionToken).setShowActionsInCompactView(0))
        .build()
      runCatching { notifications.notify(notificationId, notification) }
    }

    private fun setRate(speed: Float) {
      if (speed == 0f) player.pause()
      else {
        resumeRate = speed
        player.playbackParams = player.playbackParams.setSpeed(speed)
        player.start()
      }
      rate = speed
      publishState()
    }

    fun remotePlayback(play: Boolean) {
      if (active !== this || !ready || ended || failed) return
      remotePending = true
      setRate(if (play) resumeRate else 0f)
    }

    private fun seekTo(time: Double) {
      seek = time
      if (buffer.seeking) return
      buffer.beginSeek()
      player.seekTo((time * 1000).toInt())
      seek = -1.0
    }

    fun start(url: String, video: Boolean) {
      if (video) {
        val parent = activity.findViewById<ViewGroup>(android.R.id.content)
        view = TextureView(activity).also {
          it.surfaceTextureListener = this
          parent.addView(it, 0, FrameLayout.LayoutParams(1, 1))
        }
      }
      if (Build.VERSION.SDK_INT >= 26) {
        notifications.createNotificationChannel(NotificationChannel(channel, "Playback", NotificationManager.IMPORTANCE_LOW))
      }
      media.setCallback(object : MediaSession.Callback() {
        override fun onPlay() = remotePlayback(true)
        override fun onPause() = remotePlayback(false)
        override fun onSeekTo(pos: Long) {
          if (active === this@Session && ready && !ended && !failed) seekTo(pos.coerceAtLeast(0) / 1000.0)
        }
      }, main)
      player.setOnPreparedListener {
        ready = true
        media.setMetadata(MediaMetadata.Builder()
          .putString(MediaMetadata.METADATA_KEY_TITLE, title)
          .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
          .putLong(MediaMetadata.METADATA_KEY_DURATION, player.duration.toLong()).build())
        media.isActive = true
      }
      player.setOnCompletionListener { ended = true }
      player.setOnErrorListener { _, _, _ -> failed = true; true }
      player.setOnSeekCompleteListener {
        buffer.finishSeek()
        if (active === this && !ended && !failed) {
          if (seek >= 0) seekTo(seek) else publishState()
        }
      }
      player.setOnBufferingUpdateListener { _, value -> buffer.update(value) }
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
      media.release()
      notifications.cancel(notificationId)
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
        val x = ((if (pip) 0.0 else a[3]*density) + (width-vw)/2).toFloat()
        val y = ((if (pip) 0.0 else a[4]*density) + (height-vh)/2).toFloat()
        if (it.x != x) it.x = x
        if (it.y != y) it.y = y
        if (it.width != vw.toInt() || it.height != vh.toInt())
          it.layoutParams = FrameLayout.LayoutParams(vw.toInt(), vh.toInt())
      }
    }

    private fun playback(a: DoubleArray, w: Int, h: Int, picture: Double): DoubleArray {
      if (!ready || (view != null && surface == null)) return DoubleArray(7).also { it[0]=1.0 }
      // The completion callback has no request id. Keep the newest pending
      // target until the current seek completes instead of overlapping seeks.
      if (seek >= 0 && !buffer.seeking) {
        if (seek > 0 || rate != 0f || player.currentPosition > 0) {
          seekTo(seek)
        }
        seek = -1.0
      }
      if (volume != a[1].toFloat()) {
        volume = a[1].toFloat()
        player.setVolume(volume, volume)
      }
      val speed = a[0].toFloat()
      if (remotePending && (speed > 0) == (rate > 0)) remotePending = false
      if (!remotePending && speed != rate && !ended) setRate(speed)
      val duration = maxOf(0,player.duration)/1000.0
      val status = when {
        ended -> 3.0
        buffer.seeking || (view != null && !rendering) || (rate > 0 && !player.isPlaying) -> 1.0
        else -> 2.0
      }
      // Some Android devices rewind before onCompletion is delivered.
      val position = if (ended && duration > 0) duration else player.currentPosition / 1000.0
      val remote = if (!remotePending) 0.0 else if (rate > 0) 8.0 else 4.0
      return doubleArrayOf(status + remote, position, duration, buffer.end(position, duration),
        w.toDouble(), h.toDouble(), picture)
    }
  }
}
