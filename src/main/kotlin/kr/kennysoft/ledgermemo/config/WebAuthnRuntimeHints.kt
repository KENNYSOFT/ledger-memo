package kr.kennysoft.ledgermemo.config

import java.io.File
import java.net.JarURLConnection
import org.springframework.aot.hint.MemberCategory
import org.springframework.aot.hint.RuntimeHints
import org.springframework.aot.hint.RuntimeHintsRegistrar
import org.springframework.aot.hint.TypeReference

/**
 * 패스키(WebAuthn) 필터가 쓰는 Jackson 직렬화/역직렬화 클래스를 native image 에서 살린다.
 *
 * Spring Security 의 WebAuthn 필터는 자기 전용 `JsonMapper` 를 만들어 옵션 응답과 완료
 * 요청을 주고받는다. Spring AOT 는 이 경로를 정적 분석하지 않아 리플렉션 메타데이터를
 * 등록하지 않는다. 그 결과 native 이미지에서는 옵션 응답이 모든 필드를 잃고 `{}` 로
 * 나와 브라우저 WebAuthn 이 challenge 를 찾지 못한다 (JVM 테스트로는 잡히지 않는다).
 *
 * 대상 API 클래스뿐 아니라 Jackson 이 애노테이션을 읽는 mixin 과 커스텀 serializer /
 * deserializer 클래스도 함께 등록해야 한다.
 */
class WebAuthnRuntimeHints : RuntimeHintsRegistrar {

    override fun registerHints(hints: RuntimeHints, classLoader: ClassLoader?) {
        (WEBAUTHN_TYPES + JACKSON_TYPES + webauthn4jDataTypes(classLoader)).forEach { type ->
            hints.reflection().registerType(
                TypeReference.of(type),
                MemberCategory.INVOKE_PUBLIC_METHODS,
                MemberCategory.INVOKE_DECLARED_METHODS,
                MemberCategory.INVOKE_PUBLIC_CONSTRUCTORS,
                MemberCategory.INVOKE_DECLARED_CONSTRUCTORS,
                MemberCategory.PUBLIC_FIELDS,
                MemberCategory.DECLARED_FIELDS,
            )
        }
    }

    /**
     * WebAuthn4J 의 데이터 모델은 `@JsonCreator` 로 Jackson 이 CBOR/JSON 을 역직렬화한다.
     * attestation 형식(`fmt`)에 따라 하위 타입도 골라 만들므로 데이터 모델 전체를 등록한다.
     * 클래스 목록을 손으로 관리하지 않도록 AOT 빌드 시점에 jar 항목을 훑는다.
     */
    private fun webauthn4jDataTypes(classLoader: ClassLoader?): List<String> {
        val loader = classLoader ?: WebAuthnRuntimeHints::class.java.classLoader
        val prefix = "com/webauthn4j/data/"
        val sample = loader.getResource("${prefix}attestation/AttestationObject.class") ?: return emptyList()
        val types = sortedSetOf<String>()
        when (sample.protocol) {
            "jar" -> (sample.openConnection() as JarURLConnection).jarFile.use { jar ->
                val entries = jar.entries()
                while (entries.hasMoreElements()) {
                    val name = entries.nextElement().name
                    if (name.startsWith(prefix) && name.endsWith(".class")) {
                        types += name.removeSuffix(".class").replace('/', '.')
                    }
                }
            }
            "file" -> {
                val classesRoot = File(sample.toURI()).resolve("../../../../..").normalize()
                classesRoot.walkTopDown()
                    .filter { it.isFile && it.extension == "class" }
                    .map { it.relativeTo(classesRoot).invariantSeparatorsPath }
                    .filter { it.startsWith(prefix) }
                    .forEach { types += it.removeSuffix(".class").replace('/', '.') }
            }
        }
        return types.toList()
    }

    private companion object {
        private const val API = "org.springframework.security.web.webauthn.api"
        private const val MANAGEMENT = "org.springframework.security.web.webauthn.management"
        private const val AUTHENTICATION = "org.springframework.security.web.webauthn.authentication"
        private const val REGISTRATION = "org.springframework.security.web.webauthn.registration"
        private const val JACKSON = "org.springframework.security.web.webauthn.jackson"

        /** WebAuthn 옵션 응답과 완료 요청/응답에 쓰이는 DTO. */
        private val WEBAUTHN_TYPES = listOf(
            "$API.AttestationConveyancePreference",
            "$API.AuthenticationExtensionsClientInput",
            "$API.AuthenticationExtensionsClientInputs",
            "$API.AuthenticationExtensionsClientOutputs",
            "$API.AuthenticatorAssertionResponse",
            "$API.AuthenticatorAssertionResponse\$AuthenticatorAssertionResponseBuilder",
            "$API.AuthenticatorAttachment",
            "$API.AuthenticatorAttestationResponse",
            "$API.AuthenticatorAttestationResponse\$AuthenticatorAttestationResponseBuilder",
            "$API.AuthenticatorResponse",
            "$API.AuthenticatorSelectionCriteria",
            "$API.AuthenticatorTransport",
            "$API.Bytes",
            "$API.COSEAlgorithmIdentifier",
            "$API.CredProtectAuthenticationExtensionsClientInput",
            "$API.CredProtectAuthenticationExtensionsClientInput\$CredProtect",
            "$API.CredProtectAuthenticationExtensionsClientInput\$CredProtect\$ProtectionPolicy",
            "$API.CredentialPropertiesOutput",
            "$API.CredentialPropertiesOutput\$ExtensionOutput",
            "$API.ImmutableAuthenticationExtensionsClientInput",
            "$API.ImmutableAuthenticationExtensionsClientInputs",
            "$API.ImmutableAuthenticationExtensionsClientOutputs",
            "$API.ImmutablePublicKeyCredentialUserEntity",
            "$API.ImmutablePublicKeyCredentialUserEntity\$PublicKeyCredentialUserEntityBuilder",
            "$API.PublicKeyCredential",
            "$API.PublicKeyCredential\$PublicKeyCredentialBuilder",
            "$API.PublicKeyCredentialCreationOptions",
            "$API.PublicKeyCredentialDescriptor",
            "$API.PublicKeyCredentialParameters",
            "$API.PublicKeyCredentialRequestOptions",
            "$API.PublicKeyCredentialRpEntity",
            "$API.PublicKeyCredentialType",
            "$API.PublicKeyCredentialUserEntity",
            "$API.ResidentKeyRequirement",
            "$API.UserVerificationRequirement",
            "$MANAGEMENT.RelyingPartyPublicKey",
            "$AUTHENTICATION.WebAuthnAuthentication",
            "$REGISTRATION.WebAuthnRegistrationFilter\$WebAuthnRegistrationRequest",
            "$REGISTRATION.WebAuthnRegistrationFilter\$SuccessfulUserRegistrationResponse",
            "org.springframework.security.web.authentication.HttpMessageConverterAuthenticationSuccessHandler\$AuthenticationSuccess",
        )

        /**
         * WebauthnJacksonModule 이 등록하는 mixin 과 그 애노테이션이 가리키는 serializer /
         * deserializer. mixin 메서드는 직접 호출되지 않고 리플렉션으로만 읽히므로 따로
         * 등록하지 않으면 애노테이션이 사라진다.
         */
        private val JACKSON_TYPES = listOf(
            "$JACKSON.AttestationConveyancePreferenceMixin",
            "$JACKSON.AttestationConveyancePreferenceSerializer",
            "$JACKSON.AuthenticationExtensionsClientInputMixin",
            "$JACKSON.AuthenticationExtensionsClientInputSerializer",
            "$JACKSON.AuthenticationExtensionsClientInputsMixin",
            "$JACKSON.AuthenticationExtensionsClientInputsSerializer",
            "$JACKSON.AuthenticationExtensionsClientOutputsDeserializer",
            "$JACKSON.AuthenticationExtensionsClientOutputsMixin",
            "$JACKSON.AuthenticatorAssertionResponseMixin",
            "$JACKSON.AuthenticatorAssertionResponseMixin\$AuthenticatorAssertionResponseBuilderMixin",
            "$JACKSON.AuthenticatorAttachmentDeserializer",
            "$JACKSON.AuthenticatorAttachmentMixin",
            "$JACKSON.AuthenticatorAttachmentSerializer",
            "$JACKSON.AuthenticatorAttestationResponseMixin",
            "$JACKSON.AuthenticatorAttestationResponseMixin\$AuthenticatorAttestationResponseBuilderMixin",
            "$JACKSON.AuthenticatorSelectionCriteriaMixin",
            "$JACKSON.AuthenticatorTransportDeserializer",
            "$JACKSON.AuthenticatorTransportMixin",
            "$JACKSON.AuthenticatorTransportSerializer",
            "$JACKSON.BytesMixin",
            "$JACKSON.BytesSerializer",
            "$JACKSON.COSEAlgorithmIdentifierDeserializer",
            "$JACKSON.COSEAlgorithmIdentifierMixin",
            "$JACKSON.COSEAlgorithmIdentifierSerializer",
            "$JACKSON.CredProtectAuthenticationExtensionsClientInputMixin",
            "$JACKSON.CredProtectAuthenticationExtensionsClientInputSerializer",
            "$JACKSON.CredProtectAuthenticationExtensionsClientInputSerializer\$1",
            "$JACKSON.CredentialPropertiesOutputMixin",
            "$JACKSON.DurationSerializer",
            "$JACKSON.ImmutablePublicKeyCredentialUserEntityMixin",
            "$JACKSON.PublicKeyCredentialCreationOptionsMixin",
            "$JACKSON.PublicKeyCredentialMixin",
            "$JACKSON.PublicKeyCredentialMixin\$PublicKeyCredentialBuilderMixin",
            "$JACKSON.PublicKeyCredentialRequestOptionsMixin",
            "$JACKSON.PublicKeyCredentialTypeDeserializer",
            "$JACKSON.PublicKeyCredentialTypeMixin",
            "$JACKSON.PublicKeyCredentialTypeSerializer",
            "$JACKSON.RelyingPartyPublicKeyMixin",
            "$JACKSON.ResidentKeyRequirementMixin",
            "$JACKSON.ResidentKeyRequirementSerializer",
            "$JACKSON.UserVerificationRequirementMixin",
            "$JACKSON.UserVerificationRequirementSerializer",
            "$JACKSON.WebAuthnAuthenticationMixin",
            "$JACKSON.WebauthnJacksonModule",
        )
    }
}
