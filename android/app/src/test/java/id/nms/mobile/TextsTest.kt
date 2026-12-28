package id.nms.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Every text of the app has an Indonesian translation with the same placeholders. */
class TextsTest {
    private val texts = File("src/main/res/raw/id.txt").useLines(block = Lang::parse)
    private val used = File("src/main/java/id/nms/mobile").listFiles()!!.flatMap { f ->
        Regex("\\btr\\(\"((?:[^\"\\\\]|\\\\.)*)\"").findAll(f.readText()).map { it.groupValues[1] } + Regex("const val (?:NO_ANSWER|LOST) = \"(.*)\"").findAll(f.readText()).map { it.groupValues[1] }
    }.toSet()

    @Test fun nothingIsMissing() {
        assertTrue(used.size > 400)
        assertEquals(emptySet<String>(), used - texts.keys)
        assertEquals("not used any more", emptySet<String>(), texts.keys - used)
    }

    @Test fun samePlaceholders() {
        val holder = Regex("%[ds]")
        for ((en, id) in texts) assertEquals(en, holder.findAll(en).map { it.value }.toList(), holder.findAll(id).map { it.value }.toList())
    }
}
