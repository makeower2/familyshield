package cz.familyshield.agent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.ParcelFileDescriptor
import android.util.Log
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.util.concurrent.ConcurrentLinkedDeque
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.atomic.AtomicLong

/**
 * DNS-only VPN: only the virtual DNS address (10.111.0.1) is routed into the TUN, all other traffic
 * bypasses the VPN. Decisions are made by fs-core (Rust); this class only moves bytes.
 * NOT covered: DNS over TCP, DoT/DoH (apps/Private DNS that bypass the system resolver), IPv6-only DNS.
 */
class FsVpnService : VpnService() {
    companion object {
        const val ACTION_STOP = "cz.familyshield.agent.STOP"
        const val VPN_DNS = "10.111.0.1"
        const val FALLBACK_UPSTREAM = "1.1.1.1" // used only if the network exposes no IPv4 DNS server
        @Volatile var running = false
        @Volatile var revoked = false
        /** Human-readable reason why the last start failed (shown in the UI). */
        @Volatile var lastError: String? = null
        val blocked = AtomicLong()
        val forwarded = AtomicLong()
        val recentBlocked = ConcurrentLinkedDeque<String>()
    }

    /** Debug builds only: log every queried domain (visible via adb logcat, never stored). */
    private val debuggable by lazy { (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0 }
    private var tun: ParcelFileDescriptor? = null
    private var engine = 0L
    @Volatile private var upstream: InetAddress = InetAddress.getByName(FALLBACK_UPSTREAM)
    private var reader: Thread? = null
    private val pool = ThreadPoolExecutor(2, 16, 30, TimeUnit.SECONDS, ArrayBlockingQueue(256), ThreadPoolExecutor.DiscardPolicy())
    private var netCb: ConnectivityManager.NetworkCallback? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { stopAll(); stopSelf(); return START_NOT_STICKY }
        if (running) return START_STICKY
        lastError = null
        return try { start() } catch (t: Throwable) {
            lastError = "${t.javaClass.simpleName}: ${t.message}"
            Log.e("FsVpn", "start failed", t)
            stopAll(); stopSelf(); START_NOT_STICKY
        }
    }

    private fun start(): Int {
        Log.i("FsVpn", "starting")
        startForeground(1, notification("Ochrana běží"))
        revoked = false
        val vpnDns = InetAddress.getByName(VPN_DNS).address.fold(0) { a, b -> (a shl 8) or (b.toInt() and 0xFF) }
        val list = assets.open("blocklist.txt").bufferedReader().use { it.readText() }
        engine = Native.nativeCreate(list, "", "", false)
        watchUpstream()
        val fd = Builder().setSession("FamilyShield").setMtu(1500)
            .addAddress("10.111.0.2", 32).addDnsServer(VPN_DNS).addRoute(VPN_DNS, 32)
            .setBlocking(true).establish()
        if (fd == null) {
            lastError = "Systém nepřidělil VPN (oprávnění zrušeno nebo jiná VPN má přednost)"
            Log.e("FsVpn", lastError!!)
            stopAll(); stopSelf(); return START_NOT_STICKY
        }
        tun = fd
        running = true
        Log.i("FsVpn", "running, upstream=$upstream")
        reader = Thread({ loop(fd, vpnDns) }, "fs-tun").also { it.start() }
        return START_STICKY
    }

    /** Tracks the DNS server of the real (non-VPN) network; our own sockets are protect()ed so they skip the TUN. */
    private fun watchUpstream() {
        val cm = getSystemService(ConnectivityManager::class.java)
        fun pick(n: Network?) {
            if (n == null) return
            val caps = cm.getNetworkCapabilities(n)
            if (caps == null || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return
            cm.getLinkProperties(n)?.dnsServers?.firstOrNull { it.address.size == 4 }?.let { upstream = it }
        }
        pick(cm.activeNetwork)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onLinkPropertiesChanged(n: Network, lp: android.net.LinkProperties) { pick(n) }
            override fun onAvailable(n: Network) { pick(n) }
        }
        netCb = cb
        cm.registerDefaultNetworkCallback(cb)
    }

    private fun loop(fd: ParcelFileDescriptor, vpnDns: Int) {
        val input = FileInputStream(fd.fileDescriptor)
        val output = FileOutputStream(fd.fileDescriptor)
        val buf = ByteArray(32767)
        try {
            while (running) {
                val n = input.read(buf)
                if (n <= 0) continue
                val pkt = buf.copyOf(n)
                val d = Decoded.parse(Native.nativeHandle(engine, pkt, n, vpnDns))
                if (debuggable && d.tag != Decoded.DROP) Log.d("FsVpn", (if (d.tag == Decoded.BLOCKED) "BLOCK " else "ALLOW ") + d.domain)
                when (d.tag) {
                    Decoded.BLOCKED -> {
                        blocked.incrementAndGet(); remember(d.domain)
                        synchronized(output) { output.write(d.payload) }
                    }
                    Decoded.FORWARD -> try {
                        pool.execute { forward(pkt, n, d.payload, output) }
                    } catch (_: RejectedExecutionException) { }
                }
            }
        } catch (e: Exception) {
            if (running) Log.w("FsVpn", "tun loop ended: ${e.javaClass.simpleName}")
        }
    }

    private fun forward(orig: ByteArray, origLen: Int, query: ByteArray, output: FileOutputStream) {
        try {
            DatagramSocket().use { s ->
                if (!protect(s)) return
                s.soTimeout = 3000
                s.send(DatagramPacket(query, query.size, upstream, 53))
                val resp = ByteArray(4096)
                val p = DatagramPacket(resp, resp.size)
                s.receive(p)
                forwarded.incrementAndGet()
                val wrapped = Native.nativeWrap(orig, origLen, resp, p.length)
                if (wrapped != null && wrapped.isNotEmpty()) synchronized(output) { output.write(wrapped) }
            }
        } catch (_: Exception) { /* timeout or network change: the client retries */ }
    }

    private fun remember(domain: String) {
        recentBlocked.addFirst(domain)
        while (recentBlocked.size > 50) recentBlocked.pollLast()
    }

    /** The user (or another VPN app) took the VPN away: tell the parent-visible state instead of failing silently. */
    override fun onRevoke() {
        revoked = true
        getSystemService(NotificationManager::class.java).notify(2, notification("Ochrana byla vypnuta systémem nebo jinou VPN!"))
        stopAll(); stopSelf()
    }

    private fun stopAll() {
        running = false
        netCb?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
        netCb = null
        runCatching { tun?.close() }
        tun = null
        reader?.interrupt()
        pool.shutdownNow()
        if (engine != 0L) { Native.nativeFree(engine); engine = 0L }
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    override fun onDestroy() { if (running) stopAll(); super.onDestroy() }

    private fun notification(text: String): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("fs", "FamilyShield", NotificationManager.IMPORTANCE_LOW))
        return Notification.Builder(this, "fs").setContentTitle("FamilyShield").setContentText(text)
            .setSmallIcon(R.drawable.ic_stat_shield).setOngoing(true).build()
    }
}
