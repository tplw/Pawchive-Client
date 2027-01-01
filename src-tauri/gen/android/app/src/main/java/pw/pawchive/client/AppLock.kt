package pw.pawchive.client

import android.animation.ObjectAnimator
import android.app.Dialog
import android.animation.ArgbEvaluator
import android.animation.ValueAnimator
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.SpannableStringBuilder
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.util.AtomicFile
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey

// Only a keyed verifier is stored in the app container. The HMAC key stays
// inside Android Keystore and the record is excluded from device backups.
private class LockStore(activity: MainActivity) {
  private val file = AtomicFile(File(activity.noBackupFilesDir, "app-lock"))
  private val alias = "pawchive.app-lock.v1"

  fun read(): JSONObject? {
    if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return null
    return JSONObject(String(file.readFully(), Charsets.UTF_8)).also {
      it.getString("tag")
      it.getString("salt")
      it.getInt("delay")
    }
  }

  fun save(record: JSONObject?) {
    if (record == null) {
      file.delete()
      check(read() == null)
      return
    }
    val out = file.startWrite()
    try {
      out.write(record.toString().toByteArray())
      file.finishWrite(out)
    } catch (error: Exception) {
      file.failWrite(out)
      throw error
    }
    check(read().toString() == record.toString())
  }

  fun tag(pin: String, salt: String, create: Boolean): ByteArray {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val key = store.getKey(alias, null) as? SecretKey ?: run {
      check(create)
      KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN).build())
        generateKey()
      }
    }
    return Mac.getInstance("HmacSHA256").run {
      init(key)
      update(Base64.decode(salt, Base64.NO_WRAP))
      doFinal(pin.toByteArray())
    }
  }
}

// Show the pressed state on touch down. Only animate the release so a
// short tap remains visible and a repeat tap can interrupt the fade.
private class DigitKey(activity: MainActivity, private val accent: Int) : Button(activity) {
  private val normal = Color.rgb(40, 42, 47)
  private val pressedFill = Color.rgb(153, 88, 82)
  private val outline = Color.rgb(70, 75, 84)
  private val stroke = resources.displayMetrics.density.toInt().coerceAtLeast(1)
  private val circle = GradientDrawable().apply {
    shape = GradientDrawable.OVAL
    setColor(normal)
    setStroke(stroke, outline)
  }
  private val release = ValueAnimator.ofObject(ArgbEvaluator(), pressedFill, normal).apply {
    duration = 200
    addUpdateListener {
      circle.setColor(it.animatedValue as Int)
      scaleX = 0.91f + 0.09f * it.animatedFraction
      scaleY = scaleX
    }
  }

  init {
    background = circle
    stateListAnimator = null
  }

  override fun setPressed(pressed: Boolean) {
    if (pressed == isPressed) return
    super.setPressed(pressed)
    release.cancel()
    circle.setStroke(stroke, if (pressed) accent else outline)
    val animate = Build.VERSION.SDK_INT < 26 || ValueAnimator.areAnimatorsEnabled()
    if (pressed) {
      circle.setColor(pressedFill)
      scaleX = if (animate) 0.91f else 1f
      scaleY = scaleX
    } else if (animate) {
      release.start()
    } else {
      circle.setColor(normal)
      scaleX = 1f
      scaleY = 1f
    }
  }
}

class AppLock(private val activity: MainActivity) {
  private val store = LockStore(activity)
  // Match the default Pawchive palette before the WebView loads its styles.
  private val panelColor = Color.rgb(23, 25, 26)
  private val accent = Color.rgb(214, 174, 168)
  private val cover = View(activity).apply {
    setBackgroundColor(panelColor)
    isClickable = true
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    contentDescription = "Locked"
  }
  private val delays = linkedMapOf(0 to "Immediately", 30 to "30 seconds", 60 to "1 minute",
    300 to "5 minutes", 900 to "15 minutes")
  private var record: JSONObject? = null
  private var locked = true
  private var active = false
  private var leftAt: Long? = null
  private var dialog: Dialog? = null
  private var unavailable = false

  fun install() {
    try {
      record = store.read()
      locked = record != null
    } catch (_: Exception) {
      unavailable = true
    }
    protect()
  }

  private fun protect() {
    val secure = unavailable || record != null
    if (secure) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    if (Build.VERSION.SDK_INT >= 33) activity.setRecentsScreenshotEnabled(!secure)
    val root = activity.findViewById<ViewGroup>(android.R.id.content)
    if (secure && (!active || locked)) {
      if (cover.parent == null) root.addView(cover, -1, -1)
      cover.bringToFront()
    } else root.removeView(cover)
  }

  fun pause() {
    active = false
    if (record != null && leftAt == null) leftAt = SystemClock.elapsedRealtime()
    protect()
    destroy()
  }

  fun resume() {
    active = true
    val elapsed = leftAt?.let { SystemClock.elapsedRealtime() - it }
    leftAt = null
    val current = record
    if (current != null && elapsed != null && elapsed >= current.getInt("delay") * 1000L) locked = true
    protect()
    if (unavailable) retry()
    else if (locked) authenticate(false)
  }

  fun destroy() {
    dialog?.dismiss()
    dialog = null
  }

  fun settings() {
    if (!active || locked || dialog != null) return
    if (record == null) setup() else authenticate(true)
  }

  private fun close() {
    destroy()
    protect()
  }

  private fun retry() {
    locked = true
    unavailable = true
    protect()
    screen("App lock unavailable", "Unlock your device and try again.") {
      action("Retry") {
        unavailable = false
        install()
        destroy()
        resume()
      }
    }
  }

  private fun commit(next: JSONObject?, then: () -> Unit) {
    try {
      store.save(next)
    } catch (_: Exception) {
      retry()
      return
    }
    record = next
    protect()
    then()
  }

  private fun authenticate(manage: Boolean) {
    entry(if (manage) "Current Passcode" else "Enter Passcode", "", showFailures = true) { pin, message ->
      // A wrong code leaves this dialog open and replaces the saved record.
      val saved = record ?: return@entry retry()
      val now = System.currentTimeMillis()
      val remaining = saved.optLong("until") - now
      if (remaining > 0) {
        message.text = "Try again in ${(remaining + 999) / 1000} seconds."
        return@entry
      }
      val valid = MessageDigest.isEqual(
        store.tag(pin, saved.getString("salt"), false),
        Base64.decode(saved.getString("tag"), Base64.NO_WRAP)
      )
      val failures = if (valid) 0 else saved.optInt("failures") + 1
      val until = if (failures >= 5) now + 30000L else 0L
      val next = JSONObject(saved.toString()).put("failures", failures).put("until", until)
      commit(next) {
        if (!valid) {
          message.text = if (until > 0) "Try again in 30 seconds." else "Incorrect passcode. Try again."
        } else if (manage) menu()
        else {
          locked = false
          close()
        }
      }
    }
  }

  private fun setup() {
    entry("Create Passcode", "Choose six digits. A forgotten passcode cannot be recovered.") { first, _ ->
      entry("Confirm Passcode", "") confirm@{ pin, message ->
        if (pin != first) {
          message.text = "Passcodes do not match. Try again."
          return@confirm
        }
        val salt = Base64.encodeToString(SecureRandom().generateSeed(16), Base64.NO_WRAP)
        val tag = Base64.encodeToString(store.tag(pin, salt, true), Base64.NO_WRAP)
        commit(JSONObject().put("salt", salt).put("tag", tag).put("delay", record?.getInt("delay") ?: 0)) { menu() }
      }
    }
  }

  private fun menu() {
    val saved = record ?: return
    screen("App lock", "Lock after leaving Pawchive. A fresh launch always locks. App previews are hidden.") {
      for ((seconds, name) in delays) {
        action(if (saved.getInt("delay") == seconds) "✓  $name" else name) {
          commit(JSONObject(saved.toString()).put("delay", seconds)) { menu() }
        }
      }
      action("Lock now") { locked = true; protect(); authenticate(false) }
      action("Change passcode") { setup() }
      action("Turn off app lock") {
        screen("Turn off app lock?", "Pawchive will open without a passcode and show app previews.") {
          action("Turn off") { commit(null) { close() } }
          action("Cancel") { menu() }
        }
      }
      action("Done") { close() }
    }
  }

  private fun entry(
    title: String,
    hint: String,
    showFailures: Boolean = false,
    accept: (String, TextView) -> Unit,
  ) {
    screen(title, hint, keypad = true) {
      val density = resources.displayMetrics.density
      fun dp(value: Int) = (value * density).toInt()
      val shortSide = minOf(resources.configuration.screenWidthDp, resources.configuration.screenHeightDp)
      val size = ((shortSide - 80) / 4).coerceIn(60, 80)
      val code = StringBuilder(6)
      val dots = LinearLayout(activity).apply {
        gravity = Gravity.CENTER
        layoutDirection = View.LAYOUT_DIRECTION_LTR
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
      }
      repeat(6) {
        dots.addView(View(activity), LinearLayout.LayoutParams(dp(12), dp(12)).apply {
          setMargins(dp(11), dp(12), dp(11), dp(12))
        })
      }
      addView(dots)
      // Reserve the line so the keypad stays still after an incorrect code.
      val counter = if (showFailures) text("", 14f).apply {
        setTextColor(accent)
        minLines = 1
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
      } else null
      val message = text("", 15f).apply {
        minLines = 1
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
      }
      val erase = Button(activity).apply {
        text = "Delete"
        isAllCaps = false
        setTextColor(Color.WHITE)
        setBackgroundColor(Color.TRANSPARENT)
        setPadding(0, 0, 0, 0)
      }

      fun update() {
        counter?.text = when (val count = record?.optInt("failures") ?: 0) {
          0 -> ""
          1 -> "1 failed attempt"
          else -> "$count failed attempts"
        }
        dots.contentDescription = "Passcode, ${code.length} of 6 digits"
        erase.isEnabled = code.isNotEmpty()
        erase.alpha = if (erase.isEnabled) 1f else 0.4f
        for (index in 0 until 6) {
          dots.getChildAt(index).background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setStroke(dp(2), accent)
            setColor(if (index < code.length) accent else Color.TRANSPARENT)
          }
        }
      }

      fun press(digit: Int) {
        if (!active || !dots.isAttachedToWindow) return
        message.text = ""
        dots.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        if (digit < 0) {
          if (code.isNotEmpty()) code.deleteCharAt(code.lastIndex)
        } else code.append(digit)
        update()
        if (code.length == 6) {
          val pin = code.toString()
          code.clear()
          try { accept(pin, message) } catch (_: Exception) { retry() }
          if (message.text.isNotEmpty()) {
            update()
            if (Build.VERSION.SDK_INT >= 30) dots.performHapticFeedback(HapticFeedbackConstants.REJECT)
            ObjectAnimator.ofFloat(dots, View.TRANSLATION_X, 0f, -10*density, 9*density,
              -7*density, 5*density, 0f).setDuration(320).start()
          }
        } else if (digit >= 0) {
          val dot = dots.getChildAt(code.lastIndex)
          ObjectAnimator.ofFloat(dot, View.ALPHA, 0.4f, 1f).setDuration(100).start()
        }
      }

      erase.setOnClickListener { press(-1) }
      update()
      val letters = listOf("", "", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ")
      for (row in 0..3) {
        val keys = LinearLayout(activity).apply {
          gravity = Gravity.CENTER
          layoutDirection = View.LAYOUT_DIRECTION_LTR
        }
        for (col in 0..2) {
          val key = when {
            row == 3 && col == 0 -> if (locked) View(activity) else Button(activity).apply {
              text = "Cancel"
              isAllCaps = false
              setTextColor(Color.WHITE)
              setBackgroundColor(Color.TRANSPARENT)
              setPadding(0, 0, 0, 0)
              setOnClickListener { close() }
            }
            row == 3 && col == 2 -> erase
            else -> {
              val digit = if (row == 3) 0 else row * 3 + col + 1
              DigitKey(activity, accent).apply {
                val label = SpannableStringBuilder(digit.toString())
                if (letters[digit].isNotEmpty()) {
                  label.append("\n").append(letters[digit].toCharArray().joinToString(" "))
                  label.setSpan(RelativeSizeSpan(0.30f), 1, label.length, 0)
                  label.setSpan(StyleSpan(Typeface.BOLD), 2, label.length, 0)
                }
                isAllCaps = false
                textSize = size * 0.44f
                text = label
                contentDescription = digit.toString()
                setTextColor(Color.WHITE)
                setPadding(0, 0, 0, 0)
                setOnClickListener { press(digit) }
              }
            }
          }
          keys.addView(key, LinearLayout.LayoutParams(dp(size), dp(size)).apply {
            if (col == 1) setMargins(dp(size * 3 / 10), 0, dp(size * 3 / 10), 0)
          })
        }
        addView(keys, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) })
      }
      dialog?.setOnKeyListener { _, key, event ->
        val digit = event.number.digitToIntOrNull()
        if (key != KeyEvent.KEYCODE_DEL && digit == null) false else {
          if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) press(digit ?: -1)
          true
        }
      }
    }
  }

  private fun LinearLayout.text(value: String, size: Float) = TextView(activity).apply {
    text = value
    textSize = size
    gravity = Gravity.CENTER
    setTextColor(Color.WHITE)
    setPadding(0, 12, 0, 16)
    addView(this)
  }

  private fun LinearLayout.action(label: String, run: () -> Unit) {
    addView(Button(activity).apply {
      text = label
      isAllCaps = false
      setOnClickListener { if (active && isAttachedToWindow) run() }
    })
  }

  private fun screen(title: String, hint: String, keypad: Boolean = false, build: LinearLayout.() -> Unit) {
    destroy()
    if (!active) return
    val panel = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      val pad = (24 * resources.displayMetrics.density).toInt()
      setPadding(pad, pad, pad, pad)
      if (keypad) text("Pawchive", 17f).apply {
        setTextColor(accent)
        setTypeface(typeface, Typeface.BOLD)
      }
      text(title, 24f)
      if (hint.isNotEmpty()) text(hint, 16f)
    }
    dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar).apply {
      setCancelable(!locked)
      setOnCancelListener { if (dialog === it) close() }
      window?.apply {
        addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setBackgroundDrawable(ColorDrawable(panelColor))
      }
      setContentView(object : ScrollView(activity) {
        override fun shouldDelayChildPressedState() = !keypad
      }.apply { isFillViewport = true; addView(panel) })
      show()
    }
    panel.build()
  }
}
