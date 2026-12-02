"""Application settings (12-factor, env-driven, validated by pydantic-settings)."""
from __future__ import annotations

import json
from functools import lru_cache
from typing import Annotated

from pydantic import computed_field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", env_file_encoding="utf-8", extra="ignore", case_sensitive=True
    )

    # --- App ---
    PROJECT_NAME: str = "Purvi.AI"
    API_V1_PREFIX: str = "/api/v1"
    ENVIRONMENT: str = "local"  # local | staging | production
    DEBUG: bool = True

    # --- Security / Auth (consumed from Module 2) ---
    SECRET_KEY: str = "change-me-this-dev-only-secret-needs-32-bytes"
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 30
    REFRESH_TOKEN_EXPIRE_DAYS: int = 7

    # --- CORS ---
    BACKEND_CORS_ORIGINS: Annotated[list[str], NoDecode] = ["http://localhost:5173", "http://localhost:5180"]

    # --- Database ---
    # postgres for real deployments; sqlite lets the API + tests run with zero infra.
    DB_BACKEND: str = "postgres"  # postgres | sqlite
    SQLITE_PATH: str = "wfm_dev.db"
    POSTGRES_HOST: str = "localhost"
    POSTGRES_PORT: int = 5432
    POSTGRES_USER: str = "wfm"
    POSTGRES_PASSWORD: str = "wfm"
    POSTGRES_DB: str = "wfm"

    # --- Redis / Celery ---
    REDIS_URL: str = "redis://localhost:6379/0"
    # How often the Autonomy orchestrator senses & acts on its own, across every
    # org, with no one clicking "Run now" (celery beat; see autonomy/tasks.py).
    AUTONOMY_RUN_INTERVAL_SECONDS: int = 900  # 15 min

    # --- AI (optional; deterministic fallbacks are used when unset) ---
    ANTHROPIC_API_KEY: str = ""
    ANTHROPIC_MODEL: str = "claude-sonnet-5"

    # --- Public URLs (Slack/Teams approval-bridge callbacks + deep links) ---
    # API base the messaging platforms POST their button callbacks back to.
    APP_PUBLIC_URL: str = "http://localhost:8000"
    # Web app base used for deep links in Slack/Teams cards ("Open in Purvi.AI").
    APP_WEB_URL: str = "http://localhost:5173"

    # --- Email for scheduled reports (Resend API if a key is set, else SMTP) ---
    EMAIL_FROM: str = ""
    RESEND_API_KEY: str = ""
    SMTP_HOST: str = ""
    SMTP_PORT: int = 587
    SMTP_USER: str = ""
    SMTP_PASSWORD: str = ""
    SMTP_SECURITY: str = "starttls"  # starttls | ssl | none

    @field_validator("BACKEND_CORS_ORIGINS", mode="before")
    @classmethod
    def _split_origins(cls, v: str | list[str]) -> list[str]:
        if isinstance(v, str):
            if v.lstrip().startswith("["):
                return json.loads(v)
            return [o.strip() for o in v.split(",") if o.strip()]
        return v

    @model_validator(mode="after")
    def _validate_production_secret(self) -> "Settings":
        if self.is_production and (
            self.SECRET_KEY == "change-me-this-dev-only-secret-needs-32-bytes"
            or len(self.SECRET_KEY.encode("utf-8")) < 32
        ):
            raise ValueError("Production requires a unique SECRET_KEY of at least 32 bytes")
        return self

    @computed_field  # type: ignore[prop-decorator]  # async driver for the app
    @property
    def DATABASE_URL(self) -> str:
        if self.DB_BACKEND == "sqlite":
            return f"sqlite+aiosqlite:///{self.SQLITE_PATH}"
        return (
            f"postgresql+asyncpg://{self.POSTGRES_USER}:{self.POSTGRES_PASSWORD}"
            f"@{self.POSTGRES_HOST}:{self.POSTGRES_PORT}/{self.POSTGRES_DB}"
        )

    @computed_field  # type: ignore[prop-decorator]  # sync driver for Alembic
    @property
    def DATABASE_URL_SYNC(self) -> str:
        if self.DB_BACKEND == "sqlite":
            return f"sqlite:///{self.SQLITE_PATH}"
        return (
            f"postgresql+psycopg://{self.POSTGRES_USER}:{self.POSTGRES_PASSWORD}"
            f"@{self.POSTGRES_HOST}:{self.POSTGRES_PORT}/{self.POSTGRES_DB}"
        )

    @property
    def is_production(self) -> bool:
        return self.ENVIRONMENT == "production"


@lru_cache
def get_settings() -> Settings:
    """Cached singleton — import this everywhere instead of constructing Settings()."""
    return Settings()


settings = get_settings()
