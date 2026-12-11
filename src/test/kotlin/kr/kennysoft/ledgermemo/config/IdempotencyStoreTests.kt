package kr.kennysoft.ledgermemo.config

import io.kotest.core.spec.style.FreeSpec
import io.kotest.matchers.nulls.shouldBeNull
import io.kotest.matchers.shouldBe
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

/**
 * 응답 유실 뒤 재시도가 중복을 만들지 않게 하는 키 저장소 (IdempotencyStore).
 */
class IdempotencyStoreTests : FreeSpec({

    fun store(): Pair<IdempotencyStore, MutableClock> {
        val clock = MutableClock(Instant.parse("2026-12-12T00:00:00Z"))
        return IdempotencyStore(clock) to clock
    }

    "같은 키로 다시 찾으면 같은 id 를 돌려준다" {
        // given
        val (store, _) = store()

        // when
        store.remember("entry", "k1", 7)

        // then
        store.find("entry", "k1") shouldBe 7
    }

    "기억하지 않은 키는 null 이다" {
        val (store, _) = store()
        store.find("entry", "k1").shouldBeNull()
    }

    "키가 비어 있으면 기억하지 않는다" {
        val (store, _) = store()

        store.remember("entry", null, 7)
        store.remember("entry", "   ", 8)

        store.find("entry", null).shouldBeNull()
        store.find("entry", "   ").shouldBeNull()
    }

    "접두어가 다르면 다른 키로 본다" {
        val (store, _) = store()
        store.remember("entry", "k1", 7)
        store.find("attachment", "k1").shouldBeNull()
    }

    "TTL 이 지나면 잊는다" {
        // given
        val (store, clock) = store()
        store.remember("entry", "k1", 7)

        // when - 10분 정각은 아직 유효하고, 1초 더 지나면 만료된다
        clock.instant = clock.instant.plus(Duration.ofMinutes(10))
        val stillValid = store.find("entry", "k1")
        clock.instant = clock.instant.plusSeconds(1)
        val expired = store.find("entry", "k1")

        // then
        stillValid shouldBe 7
        expired.shouldBeNull()
    }
})

/** 테스트에서 시간을 앞으로 밀기 위한 Clock. */
private class MutableClock(var instant: Instant) : Clock() {
    override fun getZone(): ZoneId = ZoneOffset.UTC

    override fun withZone(zone: ZoneId): Clock = this

    override fun instant(): Instant = instant
}
