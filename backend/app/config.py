"""Settings via pydantic-settings. Supports DeepSeek, LangSmith, and PostgreSQL + pgvector."""
from functools import lru_cache
from typing import Any, Literal

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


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
