package kr.kennysoft.ledgermemo.config

import org.springframework.stereotype.Component
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * 재시도가 중복을 만들지 않도록 짧게 기억하는 키 저장소.
 *
 * 기록 생성이나 사진 업로드가 서버에서 끝났는데 응답이 네트워크에서 유실되면, 클라이언트는
 * 실패로 보고 같은 요청을 다시 보낸다. 클라이언트가 붙인 키로 이미 만든 id 를 기억했다가
 * 같은 응답을 돌려주면 재시도가 중복 기록이나 중복 첨부를 만들지 않는다.
 *
 * 단일 인스턴스라 메모리로 충분하고, 재시작하면 사라지므로 수 분 안의 재시도만 보호한다.
 * 그보다 긴 구간의 보장이 필요해지면 이 값을 DB 에 두는 쪽으로 바꾼다.
 */
@Component
class IdempotencyStore(
    private val clock: Clock,
) {
    private data class Stored(val id: Long, val at: Instant)

    private val items = ConcurrentHashMap<String, Stored>()

    /** 키로 이미 만든 id 가 있으면 돌려주고, 없거나 만료됐으면 null 을 돌려준다. */
    fun find(prefix: String, key: String?): Long? {
        val name = name(prefix, key) ?: return null
        val stored = items[name] ?: return null
        if (stored.at.isBefore(Instant.now(clock).minus(TTL))) {
            items.remove(name)
            return null
        }
        return stored.id
    }

    /** 이 키로 만든 id 를 기억한다. 키가 비어 있으면 아무것도 하지 않는다. */
    fun remember(prefix: String, key: String?, id: Long) {
        val name = name(prefix, key) ?: return
        if (items.size >= MAX_ENTRIES) prune()
        items[name] = Stored(id, Instant.now(clock))
    }

    private fun name(prefix: String, key: String?): String? {
        val trimmed = key?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > MAX_KEY_LENGTH) return null
        return "$prefix:$trimmed"
    }

    private fun prune() {
        val cutoff = Instant.now(clock).minus(TTL)
        items.entries.removeIf { it.value.at.isBefore(cutoff) }
        if (items.size < MAX_ENTRIES) return
        // 개인용이라 이 경로는 드물다. 넘치면 오래된 것부터 버린다.
        items.entries.sortedBy { it.value.at }
            .take(items.size - MAX_ENTRIES + 1)
            .forEach { (name, _) -> items.remove(name) }
    }

    private companion object {
        /** 재시도는 몇 초 안에 오므로 분 단위면 충분하다. */
        val TTL: Duration = Duration.ofMinutes(10)

        const val MAX_ENTRIES = 1000

        /** 헤더로 들어오는 값의 상한. 비정상적으로 긴 키는 기억하지 않는다. */
        const val MAX_KEY_LENGTH = 100
    }
}
