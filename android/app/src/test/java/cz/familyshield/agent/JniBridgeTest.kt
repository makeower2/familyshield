package cz.familyshield.agent

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.BeforeClass
import org.junit.Test

/** Calls the REAL Rust library (host build) through the same JNI signatures the app uses. */
class JniBridgeTest {
    companion object {
        private var loaded = false
        @BeforeClass @JvmStatic fun load() {
            loaded = try { Native.nativeCreate("", "", "", false).also { Native.nativeFree(it) }; true } catch (_: UnsatisfiedLinkError) { false }
            assumeTrue("host libfs_core_android not built (cd core-android && cargo build)", loaded)
        }
        val DNS = byteArrayOf(10, 111, 0, 1)
        const val DNS_INT = (10 shl 24) or (111 shl 16) or 1
    }

    private fun query(name: String): ByteArray {
        val q = ArrayList<Byte>()
        listOf(0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0).forEach { q.add(it.toByte()) }
        name.split('.').forEach { l -> q.add(l.length.toByte()); l.forEach { q.add(it.code.toByte()) } }
        listOf(0, 0, 1, 0, 1).forEach { q.add(it.toByte()) }
        val total = 28 + q.size
        val udp = 8 + q.size
        val h = byteArrayOf(0x45, 0, (total shr 8).toByte(), total.toByte(), 0, 0, 0x40, 0, 64, 17, 0, 0, 10, 111, 0, 2) + DNS +
            byteArrayOf(0x9C.toByte(), 0x40, 0, 53, (udp shr 8).toByte(), udp.toByte(), 0, 0)
        return h + q.toByteArray()
    }

    @Test fun blocksListedDomainAndForwardsOthers() {
        val h = Native.nativeCreate("0.0.0.0 ads.example.com\n", "", "", false)
        try {
            val blocked = query("ads.example.com")
            val d = Decoded.parse(Native.nativeHandle(h, blocked, blocked.size, DNS_INT))
            assertEquals(Decoded.BLOCKED, d.tag); assertEquals("ads.example.com", d.domain)
            assertEquals(4, (d.payload[0].toInt() and 0xFF) shr 4)          // IPv4 reply for the TUN
            assertArrayEquals(DNS, d.payload.copyOfRange(12, 16))            // from the virtual DNS server

            val ok = query("example.org")
            val f = Decoded.parse(Native.nativeHandle(h, ok, ok.size, DNS_INT))
            assertEquals(Decoded.FORWARD, f.tag); assertEquals("example.org", f.domain)
            assertEquals(ok.size - 28, f.payload.size)                       // bare DNS query for the upstream resolver

            val wrapped = Native.nativeWrap(ok, ok.size, byteArrayOf(0, 1, 0x81.toByte(), 0x80.toByte()), 4)!!
            assertTrue(wrapped.size == 32 && wrapped[9].toInt() == 17)
            assertArrayEquals(byteArrayOf(10, 111, 0, 2), wrapped.copyOfRange(16, 20))   // back to the app

            // junk and a freed/zero handle never crash
            assertEquals(Decoded.DROP, Decoded.parse(Native.nativeHandle(h, ByteArray(10), 10, DNS_INT)).tag)
            assertEquals(Decoded.DROP, Decoded.parse(Native.nativeHandle(0, ok, ok.size, DNS_INT)).tag)
        } finally { Native.nativeFree(h) }
    }

    @Test fun bundledListBlocksSelfTestDomain() {
        val list = java.io.File("src/main/assets/blocklist.txt").readText()
        val h = Native.nativeCreate(list, "", "", false)
        try {
            val q = query("selftest.familyshield.invalid")
            assertEquals(Decoded.BLOCKED, Decoded.parse(Native.nativeHandle(h, q, q.size, DNS_INT)).tag)
            val ok = query("example.org")
            assertEquals(Decoded.FORWARD, Decoded.parse(Native.nativeHandle(h, ok, ok.size, DNS_INT)).tag)
        } finally { Native.nativeFree(h) }
    }
}
