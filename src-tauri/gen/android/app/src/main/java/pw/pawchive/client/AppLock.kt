package pw.pawchive.client

import android.app.Dialog
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.InputFilter
import android.text.InputType
import android.util.AtomicFile
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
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

class AppLock(private val activity: MainActivity) {
  private val store = LockStore(activity)
  private val panelColor = Color.rgb(23, 25, 26)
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
    entry(if (manage) "Current passcode" else "Pawchive locked", "Enter your six-digit passcode.",
      if (manage) "Continue" else "Unlock") { pin, message ->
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
    entry("Create passcode", "Choose six digits. A forgotten passcode cannot be recovered.", "Continue") { first, _ ->
      entry("Confirm passcode", "Enter the same six digits again.", "Save passcode") confirm@{ pin, message ->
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

  private fun entry(title: String, hint: String, submit: String, accept: (String, TextView) -> Unit) {
    screen(title, hint) {
      val field = EditText(activity).apply {
        inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
        filters = arrayOf(InputFilter.LengthFilter(6))
        setTextColor(Color.WHITE)
        setHintTextColor(Color.LTGRAY)
        this.hint = "Passcode"
        gravity = Gravity.CENTER
        isSaveEnabled = false
        if (Build.VERSION.SDK_INT >= 26) importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
      }
      addView(field)
      val message = text("", 15f).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
      fun checkPin() {
        val pin = field.text.toString()
        field.text.clear()
        if (!pin.matches(Regex("[0-9]{6}"))) message.text = "Enter six digits."
        else try { accept(pin, message) } catch (_: Exception) { retry() }
      }
      action(submit) { checkPin() }
      if (!locked) action("Cancel") { close() }
      field.setOnEditorActionListener { _, action, event ->
        if (action != EditorInfo.IME_ACTION_DONE && event?.keyCode != android.view.KeyEvent.KEYCODE_ENTER) {
          false
        } else {
          if (event == null || event.action == android.view.KeyEvent.ACTION_DOWN) checkPin()
          true
        }
      }
      field.requestFocus()
      field.post { if (field.isAttachedToWindow) activity.getSystemService(InputMethodManager::class.java).showSoftInput(field, 0) }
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

  private fun screen(title: String, hint: String, build: LinearLayout.() -> Unit) {
    destroy()
    if (!active) return
    val panel = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      val pad = (24 * resources.displayMetrics.density).toInt()
      setPadding(pad, pad, pad, pad)
      text(title, 24f)
      text(hint, 16f)
    }
    dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar).apply {
      setCancelable(!locked)
      setOnCancelListener { if (dialog === it) close() }
      window?.apply {
        addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setBackgroundDrawable(ColorDrawable(panelColor))
        setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
      }
      setContentView(ScrollView(activity).apply { isFillViewport = true; addView(panel) })
      show()
    }
    panel.build()
  }
}
