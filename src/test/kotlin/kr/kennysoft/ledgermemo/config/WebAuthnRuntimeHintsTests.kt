package kr.kennysoft.ledgermemo.config

import io.kotest.core.spec.style.FreeSpec
import io.kotest.matchers.collections.shouldContain
import io.kotest.matchers.nulls.shouldNotBeNull
import org.springframework.aot.hint.MemberCategory
import org.springframework.aot.hint.RuntimeHints
import org.springframework.aot.hint.TypeReference
import org.springframework.security.web.webauthn.api.PublicKeyCredentialRequestOptions

/**
 * native 이미지에서 WebAuthn 옵션 응답이 `{}` 로 나오지 않도록 필요한 리플렉션 힌트가
 * 등록되는지 확인한다.
 */
class WebAuthnRuntimeHintsTests : FreeSpec({

    "패스키 옵션 DTO와 Jackson mixin, WebAuthn4J 데이터 모델을 리플렉션에 등록한다" {
        val hints = RuntimeHints()
        WebAuthnRuntimeHints().registerHints(hints, javaClass.classLoader)

        val optionsHint = hints.reflection().getTypeHint(PublicKeyCredentialRequestOptions::class.java)
        optionsHint.shouldNotBeNull()
        optionsHint.memberCategories shouldContain MemberCategory.INVOKE_PUBLIC_METHODS
        optionsHint.memberCategories shouldContain MemberCategory.INVOKE_DECLARED_CONSTRUCTORS

        val mixinHint = hints.reflection().getTypeHint(
            TypeReference.of("org.springframework.security.web.webauthn.jackson.PublicKeyCredentialRequestOptionsMixin"),
        )
        mixinHint.shouldNotBeNull()
        mixinHint.memberCategories shouldContain MemberCategory.INVOKE_DECLARED_METHODS

        val registrationRequestHint = hints.reflection().getTypeHint(
            TypeReference.of("org.springframework.security.web.webauthn.registration.WebAuthnRegistrationFilter\$WebAuthnRegistrationRequest"),
        )
        registrationRequestHint.shouldNotBeNull()

        val webauthn4jHint = hints.reflection().getTypeHint(
            TypeReference.of("com.webauthn4j.data.attestation.AttestationObject"),
        )
        webauthn4jHint.shouldNotBeNull()
    }
})
