package app.strekoza.vpn.core

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/**
 * A minimal HTTP/1.1 server for tests: one request per connection, body by Content-Length.
 * A handler that returns null makes the server drop the connection without answering.
 * (The JDK's built-in server is not on the Android unit-test compile classpath.)
 */
class TestHttpServer(ports: IntRange, private val handler: (Request) -> Response?) : AutoCloseable {
    class Request(val method: String, val path: String, val headers: Map<String, String>, val body: String)

    class Response(val status: Int, val body: String, val headers: Map<String, String> = emptyMap())

    private val socket: ServerSocket = ports.firstNotNullOfOrNull { port ->
        try {
            ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"))
        } catch (_: IOException) {
            null
        }
    } ?: error("no free port in $ports")

    private val workers = Executors.newCachedThreadPool { runnable -> Thread(runnable).apply { isDaemon = true } }

    val port: Int get() = socket.localPort

    init {
        workers.execute {
            while (!socket.isClosed) {
                val client = try {
                    socket.accept()
                } catch (_: IOException) {
                    break
                }
                workers.execute { client.use(::serve) }
            }
        }
    }

    override fun close() {
        socket.close()
        workers.shutdownNow()
    }

    private fun serve(client: Socket) {
        try {
            val input = client.getInputStream()
            val requestLine = input.readLine().split(' ')
            val headers = HashMap<String, String>()
            while (true) {
                val line = input.readLine()
                if (line.isEmpty()) break
                headers[line.substringBefore(':').trim().lowercase()] = line.substringAfter(':').trim()
            }
            val length = headers["content-length"]?.toInt() ?: 0
            val body = ByteArray(length)
            var read = 0
            while (read < length) {
                val n = input.read(body, read, length - read)
                if (n < 0) break
                read += n
            }
            val response = handler(Request(requestLine[0], requestLine[1], headers, String(body, Charsets.UTF_8))) ?: return
            val payload = response.body.toByteArray(Charsets.UTF_8)
            val head = buildString {
                append("HTTP/1.1 ${response.status} Test\r\n")
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ${payload.size}\r\n")
                append("Connection: close\r\n")
                response.headers.forEach { (name, value) -> append("$name: $value\r\n") }
                append("\r\n")
            }
            client.getOutputStream().apply {
                write(head.toByteArray(Charsets.ISO_8859_1))
                write(payload)
                flush()
            }
        } catch (_: IOException) {
            // The client went away (timeout or cancellation tests do that on purpose).
        } catch (_: InterruptedException) {
            // Server shut down while a slow handler was sleeping.
        }
    }

    private fun InputStream.readLine(): String {
        val line = ByteArrayOutputStream()
        while (true) {
            val byte = read()
            if (byte < 0 || byte == '\n'.code) break
            if (byte != '\r'.code) line.write(byte)
        }
        return line.toString("ISO-8859-1")
    }
}
