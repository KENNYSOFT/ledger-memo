package kr.kennysoft.ledgermemo.config

import io.kotest.core.extensions.ApplyExtension
import io.kotest.core.spec.style.FreeSpec
import io.kotest.extensions.spring.SpringExtension
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf
import org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.get
import org.springframework.test.web.servlet.post
import javax.sql.DataSource

/**
 * 로그인 화면과 이미 로그인한 상태의 재로그인 동작 검증.
 *
 * DB 없이 웹 보안 필터 체인만 띄운다. 기억하기 토큰 저장소가 DataSource 를 요구하므로
 * 연결하지 않는 더미 DataSource 를 준다.
 */
@WebMvcTest(RootPageController::class)
@Import(SecurityConfig::class, LoginAttemptService::class, TimeConfig::class, LoginTestDataSourceConfig::class)
@EnableConfigurationProperties(AuthProperties::class)
@TestPropertySource(
    properties = [
        "ledger.auth.username=tester",
        "ledger.auth.password-hash={noop}test-password",
        "ledger.auth.remember-me-key=test-remember-me-key",
    ],
)
@ApplyExtension(SpringExtension::class)
class LoginFlowTests(mockMvc: MockMvc) : FreeSpec({

    val loggedIn = user("tester")

    "로그아웃 상태에서" - {
        "로그인 페이지를 볼 수 있다" {
            mockMvc.get("/login.html").andExpect { status { isOk() } }
        }

        "올바른 비밀번호로 로그인하면 첫 화면으로 간다" {
            mockMvc.post("/login") {
                param("username", "tester")
                param("password", "test-password")
                with(csrf())
            }.andExpect {
                status { is3xxRedirection() }
                redirectedUrl("/")
            }
        }

        "잘못된 CSRF 토큰으로 로그인하면 거부된다" {
            mockMvc.post("/login") {
                param("username", "tester")
                param("password", "test-password")
                with(csrf().useInvalidToken())
            }.andExpect {
                status { is4xxClientError() }
            }
        }
    }

    "로그인한 상태에서" - {
        "로그인 페이지에 들어가면 첫 화면으로 돌려보낸다" {
            mockMvc.get("/login.html") {
                with(loggedIn)
            }.andExpect {
                status { is3xxRedirection() }
                redirectedUrl("/")
            }
        }

        "같은 비밀번호로 다시 로그인하면 첫 화면으로 보낸다" {
            mockMvc.post("/login") {
                param("username", "tester")
                param("password", "test-password")
                with(loggedIn)
                with(csrf())
            }.andExpect {
                status { is3xxRedirection() }
                redirectedUrl("/")
            }
        }

        "예전 CSRF 토큰으로 다시 로그인해도 오류 없이 첫 화면으로 보낸다" {
            mockMvc.post("/login") {
                param("username", "tester")
                param("password", "test-password")
                with(loggedIn)
                with(csrf().useInvalidToken())
            }.andExpect {
                status { is3xxRedirection() }
                redirectedUrl("/")
            }
        }
    }
})

@TestConfiguration
class LoginTestDataSourceConfig {
    @Bean
    fun dataSource(): DataSource = DriverManagerDataSource()
}
