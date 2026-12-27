package pw.pawchive.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackBufferTest {
  @Test fun rewindDropsTheOldRangeAndLateUpdates() {
    val buffer = PlaybackBuffer()
    buffer.update(43)
    assertEquals(2703.74, buffer.end(2700.29, 6287.77), 0.01)
    buffer.beginSeek()
    assertTrue(buffer.seeking)
    buffer.update(44)
    assertEquals(0.0, buffer.end(2700.29, 6287.77), 0.0)
    buffer.finishSeek()
    assertFalse(buffer.seeking)
    assertEquals(0.23, buffer.end(0.23, 6287.77), 0.0)
    buffer.update(1)
    assertEquals(62.8777, buffer.end(1.5, 6287.77), 0.0001)
  }

  @Test fun coarsePercentagesNeverLagBehindTheCurrentFrame() {
    val buffer = PlaybackBuffer()
    buffer.update(0)
    assertEquals(4.96, buffer.end(4.96, 6287.77), 0.0)
    buffer.update(99)
    assertEquals(6274.15, buffer.end(6274.15, 6287.77), 0.0)
    buffer.update(100)
    assertEquals(6287.77, buffer.end(6274.15, 6287.77), 0.001)
  }
}
