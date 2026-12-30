package pw.pawchive.client

import android.app.Notification
import android.app.Service
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.IBinder
import java.lang.ref.WeakReference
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

private const val playbackId = 5127

class PlaybackService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val notification = NativePlayback.notification
    if (notification == null) stopSelf()
    else startForeground(playbackId, notification)
    return START_NOT_STICKY
  }
}

/** JNI enters from the blocking pool. All player and surface work stays on the UI thread. */
object NativePlayback {
  private val main = Handler(Looper.getMainLooper())
  private var active: Session? = null
  private class Standby(val url: String) {
    val player = MediaPlayer()
    var ready = false
  }
  private var standby: Standby? = null

  private fun discardStandby() {
    standby?.player?.release()
    standby = null
  }

  private fun prepareAudio(url: String) {
    if (standby?.url == url) return
    discardStandby()
    val pending = Standby(url)
    standby = pending
    try {
      pending.player.setOnPreparedListener { pending.ready = true }
      pending.player.setOnErrorListener { _, _, _ ->
        if (standby === pending) discardStandby()
        true
      }
      pending.player.setDataSource(url)
      pending.player.prepareAsync()
      main.postDelayed({ if (standby === pending) discardStandby() }, 25000)
    } catch (_: Exception) {
      discardStandby()
    }
  }
  private var host = WeakReference<MainActivity>(null)
  var notification: Notification? = null
    private set
  private val stopPlayback = Runnable {
    if (active == null) {
      notification = null
      host.get()?.let { it.stopService(Intent(it, PlaybackService::class.java)) }
    }
  }
  private var retired = 0L

  fun resize(inPicture: Boolean) {
    active?.resize(inPicture)
  }

  fun destroy(activity: MainActivity) {
    if (active?.activity === activity) close()
    if (host.get() === activity) {
      discardStandby()
      main.removeCallbacks(stopPlayback)
      stopPlayback.run()
      host.clear()
    }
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
        when (intent.action) {
          "next" -> session.skip = 16
          "previous" -> session.skip = 32
          "play", "pause" -> session.remotePlayback(intent.action == "play")
        }
      }
    }
  }

  @JvmStatic fun update(id: Long, url: String, args: DoubleArray, title: String, artist: String, artwork: ByteArray, nextAudio: String): DoubleArray {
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
          val activity = MainActivity.current ?: host.get() ?: return@FutureTask failure
          host = WeakReference(activity)
          main.removeCallbacks(stopPlayback)
          val prepared = standby?.takeIf { it.url == url && it.ready && args[5] == 0.0 }
          if (prepared != null) standby = null else discardStandby()
          val session = Session(id, activity, title.ifBlank { "Pawchive" }, artist, prepared?.player)
          active = session
          session.start(url, args[5] > 0)
        }
        val session = active?.takeIf { it.id == id } ?: return@FutureTask failure
        if (nextAudio.isNotEmpty()) prepareAudio(nextAudio)
        if (artwork.isNotEmpty()) session.loadArtwork(artwork)
        session.sync(args)
      } catch (_: Exception) {
        if (active?.id == id) close()
        failure
      }
    }
    main.post(task)
    return try { task.get(4, TimeUnit.SECONDS) } catch (_: Exception) { failure }
  }

  private class Session(val id: Long, val activity: MainActivity, val title: String, val artist: String, prepared: MediaPlayer?) : TextureView.SurfaceTextureListener {
    private val player = prepared ?: MediaPlayer()
    private var view: TextureView? = null
    private var surface: Surface? = null
    private var ready = prepared != null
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
    var skip = 0
    private var cover: Bitmap? = null
    private var resumeOnGain = false
    private var hasFocus = false
    private val audio = activity.getSystemService(AudioManager::class.java)
    private val noisy = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) remotePlayback(false)
      }
    }
    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
      if (active === this && ready && !failed && !ended) {
        hasFocus = change == AudioManager.AUDIOFOCUS_GAIN
        if (hasFocus) {
          if (resumeOnGain) remotePlayback(true)
        } else {
          resumeOnGain = change != AudioManager.AUDIOFOCUS_LOSS && (resumeOnGain || rate > 0)
          remotePending = true
          setRate(0f)
        }
      }
    }
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
      .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
    private val focus = if (Build.VERSION.SDK_INT >= 26) AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
      .setAudioAttributes(attributes).setWillPauseWhenDucked(true)
      .setOnAudioFocusChangeListener(focusListener, main).build() else null

    @Suppress("DEPRECATION")
    private fun acquireFocus(): Boolean {
      if (!hasFocus) {
        val result = if (Build.VERSION.SDK_INT >= 26 && focus != null) audio.requestAudioFocus(focus)
          else audio.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
        hasFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      }
      return hasFocus
    }

    private fun publishMetadata() {
      val metadata = MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, player.duration.toLong())
      cover?.let { metadata.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
      media.setMetadata(metadata.build())
    }

    fun loadArtwork(bytes: ByteArray) {
      Thread {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        bounds.inJustDecodeBounds = false
        bounds.inSampleSize = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / bounds.inSampleSize > 512) bounds.inSampleSize *= 2
        val image = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds) ?: return@Thread
        main.post {
          if (active === this && !failed && !ended) {
            cover = image
            if (ready) { publishMetadata(); publishState() }
          }
        }
      }.start()
    }
    private val channel = "playback"
    private var resumeRate = 1f
    private var remotePending = false

    private fun publishState() {
      val playing = rate > 0
      val state = if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
      media.setPlaybackState(PlaybackState.Builder()
        .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
          PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO or
          PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_SKIP_TO_NEXT)
        .setState(state, player.currentPosition.toLong(), rate).build())
      val action = if (playing) "pause" else "play"
      val icon = if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
      fun button(command: String): PendingIntent {
        val intent = Intent(activity, TransportReceiver::class.java).setAction(command).putExtra("session", id)
        return PendingIntent.getBroadcast(activity, id.toInt(), intent, PendingIntent.FLAG_IMMUTABLE)
      }
      val open = PendingIntent.getActivity(activity, 0, Intent(activity, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
      @Suppress("DEPRECATION")
      val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(activity, channel)
        else Notification.Builder(activity)
      @Suppress("DEPRECATION")
      val updated = builder.setSmallIcon(android.R.drawable.ic_media_play)
        .setContentTitle(title).setContentText(artist).setContentIntent(open)
        .setOnlyAlertOnce(true).setOngoing(playing).setShowWhen(false)
        .setLargeIcon(cover)
        .addAction(android.R.drawable.ic_media_previous, "Previous", button("previous"))
        .addAction(icon, if (playing) "Pause" else "Play", button(action))
        .addAction(android.R.drawable.ic_media_next, "Next", button("next"))
        .setStyle(Notification.MediaStyle().setMediaSession(media.sessionToken).setShowActionsInCompactView(0, 1, 2))
        .build()
      val start = notification == null
      notification = updated
      if (start) {
        val service = Intent(activity, PlaybackService::class.java)
        runCatching {
          if (Build.VERSION.SDK_INT >= 26) activity.startForegroundService(service)
          else activity.startService(service)
        }.onFailure { notification = null }
      }
      runCatching { notifications.notify(playbackId, updated) }
    }

    private fun setRate(speed: Float) {
      if (speed == 0f) player.pause()
      else {
        if (!acquireFocus()) {
          remotePending = true
          player.pause()
          rate = 0f
          publishState()
          return
        }
        resumeRate = speed
        player.playbackParams = player.playbackParams.setSpeed(speed)
        player.start()
      }
      rate = speed
      publishState()
    }

    fun remotePlayback(play: Boolean) {
      if (active !== this || !ready || ended || failed) return
      resumeOnGain = false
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
      if (!ready) player.setAudioAttributes(attributes)
      val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
      if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(noisy, filter, Context.RECEIVER_NOT_EXPORTED)
      else activity.registerReceiver(noisy, filter)
      media.setCallback(object : MediaSession.Callback() {
        override fun onSkipToNext() { skip = 16 }
        override fun onSkipToPrevious() { skip = 32 }
        override fun onPlay() = remotePlayback(true)
        override fun onPause() = remotePlayback(false)
        override fun onSeekTo(pos: Long) {
          if (active === this@Session && ready && !ended && !failed) seekTo(pos.coerceAtLeast(0) / 1000.0)
        }
      }, main)
      player.setOnPreparedListener {
        if (active === this && !failed) {
          ready = true
          publishMetadata()
          media.isActive = true
          if (view == null) runCatching { playback(bounds, 0, 0, 0.0) }.onFailure { failed = true }
        }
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
      if (ready) {
        publishMetadata()
        media.isActive = true
      } else {
        player.setDataSource(url)
        player.prepareAsync()
      }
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
      runCatching { activity.unregisterReceiver(noisy) }
      @Suppress("DEPRECATION")
      if (Build.VERSION.SDK_INT >= 26 && focus != null) audio.abandonAudioFocusRequest(focus)
      else audio.abandonAudioFocus(focusListener)
      // Keep the foreground service across a queue transition.
      main.postDelayed(stopPlayback, 10000)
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
      val command = skip
      skip = 0
      return doubleArrayOf(status + remote + command, position, duration, buffer.end(position, duration),
        w.toDouble(), h.toDouble(), picture)
    }
  }
}
