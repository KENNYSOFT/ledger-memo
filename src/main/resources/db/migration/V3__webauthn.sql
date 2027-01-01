-- WebAuthn (패스키) credential 저장소 (DESIGN.md 6).
-- Spring Security 7 의 JdbcPublicKeyCredentialUserEntityRepository /
-- JdbcUserCredentialRepository 가 기대하는 스키마이다.
-- Spring Security 가 DDL 을 제공하지 않으므로 (spring-security-web 의 schema sql 은
-- HSQLDB 기준) MySQL 8.4 에 맞게 옮겼다.

CREATE TABLE ledger_memo.user_entities
(
    id           VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name         VARCHAR(255) NOT NULL,
    display_name VARCHAR(255) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_name (name)
) ENGINE = InnoDB;

CREATE TABLE ledger_memo.user_credentials
(
    credential_id                VARCHAR(1024) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_entity_user_id          VARCHAR(255)  CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    public_key                   MEDIUMBLOB    NOT NULL,
    signature_count              BIGINT,
    uv_initialized               BOOLEAN,
    backup_eligible              BOOLEAN       NOT NULL DEFAULT FALSE,
    authenticator_transports     VARCHAR(1000),
    public_key_credential_type   VARCHAR(100)  NOT NULL DEFAULT 'public-key',
    backup_state                 BOOLEAN       NOT NULL DEFAULT FALSE,
    attestation_object           MEDIUMBLOB,
    attestation_client_data_json MEDIUMBLOB,
    created                      TIMESTAMP     NULL,
    last_used                    TIMESTAMP     NULL,
    label                        VARCHAR(1000) NOT NULL,
    PRIMARY KEY (credential_id),
    KEY idx_user_entity_user_id (user_entity_user_id),
    CONSTRAINT fk_user_credentials_user_entity
        FOREIGN KEY (user_entity_user_id) REFERENCES ledger_memo.user_entities (id)
) ENGINE = InnoDB;