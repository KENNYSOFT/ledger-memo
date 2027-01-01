package kr.kennysoft.ledgermemo.config

import io.kotest.core.extensions.ApplyExtension
import io.kotest.core.spec.style.FreeSpec
import io.kotest.extensions.spring.SpringExtension
import kr.kennysoft.ledgermemo.TEST_ATTACHMENT_ROOT
import kr.kennysoft.ledgermemo.TEST_PASSWORD_HASH
import kr.kennysoft.ledgermemo.TEST_REMEMBER_ME_KEY
import kr.kennysoft.ledgermemo.TEST_USERNAME
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc
import org.springframework.http.MediaType
import org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf
import org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.post
import org.springframework.transaction.annotation.Transactional

/**
 * 패스키(WebAuthn) 옵션 엔드포인트와 패스키 로그인 실패 제한 검증.
 *
 * MySQL 이 필요하므로 CI 에서 돌아간다. 옵션 요청이 Spring Security JDBC 저장소의
 * 스키마(V3)와 맞는지도 함께 확인한다.
 */
@SpringBootTest(properties = [TEST_USERNAME, TEST_PASSWORD_HASH, TEST_REMEMBER_ME_KEY, TEST_ATTACHMENT_ROOT])
@AutoConfigureMockMvc
@Transactional
@ApplyExtension(SpringExtension::class)
class WebAuthnApiTests(mockMvc: MockMvc) : FreeSpec({

    val loggedIn = user("tester")

    "패스키 로그인 옵션은 로그인 전에도 요청할 수 있다" {
        mockMvc.post("/webauthn/authenticate/options") {
            with(csrf())
        }.andExpect {
            status { isOk() }
            jsonPath("$.challenge") { isString() }
            jsonPath("$.rpId") { value("memo.kennysoft.kr") }
            jsonPath("$.allowCredentials.length()") { value(0) }
        }
    }

    "로그인한 상태에서 패스키 등록 옵션을 요청할 수 있다" {
        mockMvc.post("/webauthn/register/options") {
            with(loggedIn)
            with(csrf())
        }.andExpect {
            status { isOk() }
            jsonPath("$.challenge") { isString() }
            jsonPath("$.rp.id") { value("memo.kennysoft.kr") }
            jsonPath("$.user.name") { value("tester") }
            jsonPath("$.user.id") { isString() }
            jsonPath("$.pubKeyCredParams.length()") { value(3) }
        }
    }

    "로그인하지 않고 패스키 등록 옵션을 요청하면 거부된다" {
        mockMvc.post("/webauthn/register/options") {
            with(csrf())
        }.andExpect {
            status { is4xxClientError() }
        }
    }

    "패스키 로그인은 잘못된 자격 증명이 5회 쌓이면 429 로 막힌다" {
        repeat(5) {
            mockMvc.post("/login/webauthn") {
                contentType = MediaType.APPLICATION_JSON
                content = """{"id":"cred","rawId":"AAEC","type":"public-key","response":{"authenticatorData":"AAEC","clientDataJSON":"AAEC","signature":"AAEC"}}"""
                with(csrf())
            }.andExpect {
                status { isUnauthorized() }
            }
        }
        mockMvc.post("/login/webauthn") {
            contentType = MediaType.APPLICATION_JSON
            content = """{"id":"cred","rawId":"AAEC","type":"public-key","response":{"authenticatorData":"AAEC","clientDataJSON":"AAEC","signature":"AAEC"}}"""
            with(csrf())
        }.andExpect {
            status { isTooManyRequests() }
        }
    }
})
