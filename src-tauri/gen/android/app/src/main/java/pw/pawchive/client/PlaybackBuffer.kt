package pw.pawchive.client

/** MediaPlayer sends whole-file percentages, including late callbacks for
 * the previous seek. Only report data associated with the current position. */
internal class PlaybackBuffer {
  var seeking = false
    private set
  private var percent = 0

  fun beginSeek() {
    seeking = true
    percent = 0
  }

  fun finishSeek() {
    seeking = false
  }

  fun update(value: Int) {
    if (!seeking) percent = value.coerceIn(0, 100)
  }

  fun end(position: Double, duration: Double): Double =
    if (seeking) 0.0 else maxOf(position, duration * percent / 100)
}
