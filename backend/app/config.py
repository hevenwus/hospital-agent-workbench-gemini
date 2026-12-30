"""Settings via pydantic-settings. Supports DeepSeek, LangSmith, and PostgreSQL + pgvector."""
from functools import lru_cache
import os
from typing import Any, Literal
from urllib.parse import quote_plus

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def _normalize_postgres_url(raw: str | None) -> str | None:
    if not raw or not raw.strip():
        return None
    url = raw.strip()
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    return url


def _assemble_pg_env_url() -> str | None:
    host = (os.getenv("PGHOST") or "").strip()
    database = (os.getenv("PGDATABASE") or "").strip()
    if not host or not database:
        return None
    user = quote_plus((os.getenv("PGUSER") or "postgres").strip())
    password = quote_plus((os.getenv("PGPASSWORD") or "").strip())
    port = (os.getenv("PGPORT") or "5432").strip() or "5432"
    auth = f"{user}:{password}" if password else user
    return f"postgresql://{auth}@{host}:{port}/{quote_plus(database)}"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @model_validator(mode="before")
    @classmethod
    def _drop_empty_strings(cls, data: Any) -> Any:
        if isinstance(data, dict):
            return {
                k: v
                for k, v in data.items()
                if not (isinstance(v, str) and v.strip() == "")
            }
        return data

    @model_validator(mode="after")
    def _resolve_postgres_dsn(self) -> "Settings":
        resolved = (
            _normalize_postgres_url(self.database_url)
            or _normalize_postgres_url(os.getenv("POSTGRES_URL"))
            or _assemble_pg_env_url()
        )
        object.__setattr__(self, "database_url", resolved)
        return self

    deepseek_api_key: str = Field("", alias="DEEPSEEK_API_KEY")
    deepseek_base_url: str = Field("https://api.deepseek.com", alias="DEEPSEEK_BASE_URL")
    deepseek_model: str = Field("deepseek-chat", alias="DEEPSEEK_MODEL")

    fallback_llm_api_key: str | None = Field(None, alias="FALLBACK_LLM_API_KEY")
    fallback_llm_base_url: str | None = Field(None, alias="FALLBACK_LLM_BASE_URL")
    fallback_llm_model: str | None = Field(None, alias="FALLBACK_LLM_MODEL")

    langchain_tracing_v2: bool = Field(False, alias="LANGCHAIN_TRACING_V2")
    langchain_api_key: str | None = Field(None, alias="LANGCHAIN_API_KEY")
    langchain_project: str = Field("hospital-agent-workbench", alias="LANGCHAIN_PROJECT")

    app_env: Literal["development", "staging", "production"] = Field(
        "development", alias="APP_ENV"
    )
    log_level: str = Field("INFO", alias="LOG_LEVEL")
    host: str = Field("127.0.0.1", alias="HOST")
    port: int = Field(8000, alias="PORT")

    database_url: str | None = Field(None, alias="DATABASE_URL")
    use_postgres_checkpointer: bool = Field(True, alias="USE_POSTGRES_CHECKPOINTER")
    redis_url: str | None = Field(None, alias="REDIS_URL")

    use_pgvector_rag: bool = Field(True, alias="USE_PGVECTOR_RAG")
    embedding_model: str = Field("text-embedding-3-small", alias="EMBEDDING_MODEL")
    embedding_base_url: str | None = Field(None, alias="EMBEDDING_BASE_URL")
    embedding_api_key: str | None = Field(None, alias="EMBEDDING_API_KEY")
    pgvector_collection: str = Field("medical_docs", alias="PGVECTOR_COLLECTION")
    pgvector_dim: int = Field(1536, alias="PGVECTOR_DIM")

    max_message_length: int = Field(2000, alias="MAX_MESSAGE_LENGTH")
    rate_limit_per_minute: int = Field(30, alias="RATE_LIMIT_PER_MINUTE")

    hitl_enabled: bool = Field(True, alias="HITL_ENABLED")
    hitl_auto_approve: bool = Field(False, alias="HITL_AUTO_APPROVE")
    hitl_sla_minutes: int = Field(15, alias="HITL_SLA_MINUTES")

    his_api_base_url: str | None = Field(None, alias="HIS_API_BASE_URL")
    his_api_token: str | None = Field(None, alias="HIS_API_TOKEN")
    his_timeout_seconds: float = Field(3.0, alias="HIS_TIMEOUT_SECONDS")

    drug_db_api_base_url: str | None = Field(None, alias="DRUG_DB_API_BASE_URL")
    drug_db_api_key: str | None = Field(None, alias="DRUG_DB_API_KEY")

    doctor_passcode: str | None = Field(None, alias="DOCTOR_PASSCODE")
    auth_jwt_secret: str | None = Field(None, alias="AUTH_JWT_SECRET")
    cors_origins: str = Field(
        "http://localhost:3000,http://127.0.0.1:3000", alias="CORS_ORIGINS"
    )

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def his_configured(self) -> bool:
        return bool(self.his_api_base_url and self.his_api_base_url.strip())

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"

    @property
    def postgres_ready(self) -> bool:
        return bool(self.database_url and self.database_url.strip())

    @property
    def llm_configured(self) -> bool:
        return bool(
            (self.deepseek_api_key and self.deepseek_api_key.strip())
            or self.fallback_llm_configured
        )

    @property
    def fallback_llm_configured(self) -> bool:
        return bool(
            self.fallback_llm_api_key
            and self.fallback_llm_api_key.strip()
            and self.fallback_llm_base_url
            and self.fallback_llm_model
        )


@lru_cache
def get_settings() -> Settings:
    return Settings()
