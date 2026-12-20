package cz.familyshield.agent

/** Decoded result of Native.nativeHandle: [tag][domain_len u16 BE][domain utf8][payload]. */
class Decoded(val tag: Int, val domain: String, val payload: ByteArray) {
    companion object {
        const val DROP = 0
        const val BLOCKED = 1
        const val FORWARD = 2

        fun parse(b: ByteArray?): Decoded {
            if (b == null || b.size < 3) return Decoded(DROP, "", ByteArray(0))
            val tag = b[0].toInt() and 0xFF
            val dl = ((b[1].toInt() and 0xFF) shl 8) or (b[2].toInt() and 0xFF)
            if (3 + dl > b.size || (tag != BLOCKED && tag != FORWARD)) return Decoded(DROP, "", ByteArray(0))
            return Decoded(tag, String(b, 3, dl, Charsets.UTF_8), b.copyOfRange(3 + dl, b.size))
        }
    }
}
