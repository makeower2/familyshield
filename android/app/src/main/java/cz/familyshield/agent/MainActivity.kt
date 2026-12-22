package cz.familyshield.agent

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/** Minimal control screen (prototype): start/stop the DNS filter and see what it blocked. */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var toggle: Button
    private val ui = Handler(Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            val on = FsVpnService.running
            toggle.text = if (on) "Vypnout ochranu" else "Zapnout ochranu"
            status.text = (if (on) "Ochrana běží\n" else if (FsVpnService.lastError != null) "CHYBA: ${FsVpnService.lastError}\n" else if (FsVpnService.revoked) "POZOR: ochrana byla vypnuta systémem nebo jinou VPN\n" else "Ochrana je vypnutá\n") +
                "Zablokováno: ${FsVpnService.blocked.get()} · Propuštěno: ${FsVpnService.forwarded.get()}\n\n" +
                "Naposledy zablokované:\n" + FsVpnService.recentBlocked.take(15).joinToString("\n")
            ui.postDelayed(this, 1000)
        }
    }

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        toggle = Button(this).apply { setOnClickListener { onToggle() } }
        status = TextView(this).apply { textSize = 16f }
        root.addView(toggle, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        root.addView(Button(this).apply { text = "Otevřít přehrávač"; setOnClickListener { startActivity(Intent(this@MainActivity, PlayerActivity::class.java)); finish() } }, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        root.addView(status)
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }

    override fun onResume() { super.onResume(); ui.post(tick) }
    override fun onPause() { ui.removeCallbacks(tick); super.onPause() }

    private fun onToggle() {
        if (FsVpnService.running) { startService(Intent(this, FsVpnService::class.java).setAction(FsVpnService.ACTION_STOP)); return }
        val prep = VpnService.prepare(this)
        if (prep != null) startActivityForResult(prep, 7) else startVpn()
    }

    @Deprecated("prototype")
    override fun onActivityResult(req: Int, res: Int, data: Intent?) {
        if (req == 7 && res == RESULT_OK) startVpn()
        else if (req == 7) FsVpnService.lastError = "VPN oprávnění nebylo uděleno"
    }

    private fun startVpn() { startForegroundService(Intent(this, FsVpnService::class.java)) }
}
