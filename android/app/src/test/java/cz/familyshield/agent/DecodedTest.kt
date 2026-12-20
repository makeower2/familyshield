package cz.familyshield.agent

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class DecodedTest {
    @Test fun decodesBlocked() {
        val d = Decoded.parse(byteArrayOf(1, 0, 3, 'a'.code.toByte(), 'b'.code.toByte(), 'c'.code.toByte(), 9, 8))
        assertEquals(Decoded.BLOCKED, d.tag); assertEquals("abc", d.domain); assertArrayEquals(byteArrayOf(9, 8), d.payload)
    }
    @Test fun badInputIsDropped() {
        assertEquals(Decoded.DROP, Decoded.parse(null).tag)
        assertEquals(Decoded.DROP, Decoded.parse(byteArrayOf(1, 0)).tag)
        assertEquals(Decoded.DROP, Decoded.parse(byteArrayOf(2, 0, 9, 1)).tag)   // domain longer than data
        assertEquals(Decoded.DROP, Decoded.parse(byteArrayOf(0, 0, 0)).tag)       // explicit drop
        assertEquals(Decoded.DROP, Decoded.parse(byteArrayOf(7, 0, 0)).tag)       // unknown tag
    }
}
