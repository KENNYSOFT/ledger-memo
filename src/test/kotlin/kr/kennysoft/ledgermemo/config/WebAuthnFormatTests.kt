package kr.kennysoft.ledgermemo.config

import io.kotest.core.spec.style.FreeSpec
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import io.kotest.matchers.string.shouldNotContain
import org.springframework.core.io.ClassPathResource
import org.springframework.security.web.webauthn.api.AuthenticatorAssertionResponse
import org.springframework.security.web.webauthn.api.PublicKeyCredential
import org.springframework.security.web.webauthn.jackson.WebauthnJacksonModule
import org.springframework.security.web.webauthn.management.RelyingPartyPublicKey
import tools.jackson.databind.json.JsonMapper

/**
 * 프론트가 보내는 WebAuthn JSON 형식과 Spring Security 필터가 기대하는 형식이 맞는지 검증한다.
 *
 * 등록 완료 요청은 최상위가 아니라 `publicKey.credential` 아래에 자격 증명이 들어가고,
 * 패스키 로그인 완료 요청은 자격 증명이 최상위에 온다. 이 형식이 어긋나면 옵션 요청은
 * 200 이어도 등록 완료와 로그인이 400 으로 실패한다.
 */
class WebAuthnFormatTests : FreeSpec({

    val mapper = JsonMapper.builder().addModule(WebauthnJacksonModule()).build()

    "패스키 등록 완료 본문은 publicKey.credential 구조를 받는다" {
        val body = """
            {
              "publicKey": {
                "credential": {
                  "id": "credential-id",
                  "rawId": "AAEC",
                  "type": "public-key",
                  "response": {
                    "attestationObject": "AAEC",
                    "clientDataJSON": "AAEC"
                  }
                },
                "label": "패스키"
              }
            }
        """.trimIndent()
        val publicKey = mapper.treeToValue(mapper.readTree(body).get("publicKey"), RelyingPartyPublicKey::class.java)

        publicKey.label shouldBe "패스키"
        publicKey.credential.id shouldBe "credential-id"
        publicKey.credential.rawId.toBase64UrlString() shouldBe "AAEC"
    }

    "패스키 로그인 완료 본문은 PublicKeyCredential 자체를 받는다" {
        val body = """
            {
              "id": "credential-id",
              "rawId": "AAEC",
              "type": "public-key",
              "response": {
                "authenticatorData": "AAEC",
                "clientDataJSON": "AAEC",
                "signature": "AAEC"
              }
            }
        """.trimIndent()
        val type = mapper.typeFactory.constructParametricType(
            PublicKeyCredential::class.java,
            AuthenticatorAssertionResponse::class.java,
        )
        val credential = mapper.readValue<PublicKeyCredential<AuthenticatorAssertionResponse>>(body, type)

        credential.id shouldBe "credential-id"
        credential.response.signature.toBase64UrlString() shouldBe "AAEC"
    }

    "화면은 Spring Security WebAuthn 엔드포인트 경로를 호출한다" {
        val index = ClassPathResource("static/index.html").getContentAsString(Charsets.UTF_8)
        index shouldContain "/webauthn/register/options"
        index shouldContain "'/webauthn/register'"
        index shouldContain "publicKey: {"
        index shouldNotContain "/webauthn/registration"

        val login = ClassPathResource("static/login.html").getContentAsString(Charsets.UTF_8)
        login shouldContain "/webauthn/authenticate/options"
        login shouldContain "'/login/webauthn'"
        login shouldNotContain "/webauthn/authentication"
        login shouldNotContain "'/webauthn/authenticate'"
    }
})
