package cz.familyshield.agent

/** Bridge to fs-core (Rust, libfs_core_android.so). All filtering decisions are made there. */
object Native {
    init { System.loadLibrary("fs_core_android") }

    external fun nativeCreate(blocklist: String, allow: String, block: String, strict: Boolean): Long
    external fun nativeFree(handle: Long)
    /** Returns the encoded [Decoded] result for one packet read from the TUN. */
    external fun nativeHandle(handle: Long, packet: ByteArray, len: Int, vpnDns: Int): ByteArray?
    /** Wraps an upstream DNS answer into the IPv4/UDP packet replying to `orig`. Empty on failure. */
    external fun nativeWrap(orig: ByteArray, origLen: Int, answer: ByteArray, answerLen: Int): ByteArray?
}
