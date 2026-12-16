package io.github.miaowfisherspeaker.meownotebook

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@TauriPlugin
class NotebookPlugin(private val activity: Activity) : Plugin(activity) {
    private val prefs = activity.getSharedPreferences("credentials", Activity.MODE_PRIVATE)
    private val key by lazy {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = "meownotebook.ssh"
        store.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
    }

    @Command
    fun saved(invoke: Invoke) = invoke.resolveObject(prefs.all.keys.toList())

    @Command
    fun read(invoke: Invoke) {
        val id = invoke.getArgs().getString("id")
        val stored = prefs.getString(id, null) ?: return invoke.resolve()
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(id.toByteArray())
        invoke.resolveObject(cipher.doFinal(bytes, 12, bytes.size - 12).toString(Charsets.UTF_8))
    }

    @Command
    fun write(invoke: Invoke) {
        val args = invoke.getArgs()
        val id = args.getString("id")
        val editor = prefs.edit()
        if (args.isNull("data")) {
            editor.remove(id)
        } else {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            cipher.updateAAD(id.toByteArray())
            val bytes = cipher.iv + cipher.doFinal(args.getString("data").toByteArray())
            editor.putString(id, Base64.encodeToString(bytes, Base64.NO_WRAP))
        }
        if (editor.commit()) invoke.resolve() else invoke.reject("保存凭据失败")
    }

    @Command
    fun foreground(invoke: Invoke) {
        val intent = Intent(activity, TunnelService::class.java)
        if (invoke.getArgs().getBoolean("active")) {
            ContextCompat.startForegroundService(activity, intent)
        } else {
            activity.stopService(intent)
        }
        invoke.resolve()
    }

    @Command
    fun requestLan(invoke: Invoke) {
        val permission = "android.permission.ACCESS_LOCAL_NETWORK"
        if (Build.VERSION.SDK_INT < 37 || activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
            return invoke.resolve()
        }
        activity.runOnUiThread {
            (activity as MainActivity).requestPermissions(arrayOf(permission)) { granted ->
                if (granted == true) invoke.resolve() else invoke.reject("未允许访问局域网")
            }
        }
    }
}
