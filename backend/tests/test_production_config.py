import pytest
from pydantic import ValidationError

from app.core.config import Settings


def test_cors_origins_accept_render_value_and_json(monkeypatch):
    monkeypatch.setenv("BACKEND_CORS_ORIGINS", "https://app.example.com, https://other.example.com")
    assert Settings(_env_file=None, DEBUG=False).BACKEND_CORS_ORIGINS == [
        "https://app.example.com", "https://other.example.com"
    ]
    monkeypatch.setenv("BACKEND_CORS_ORIGINS", '["https://app.example.com"]')
    assert Settings(_env_file=None, DEBUG=False).BACKEND_CORS_ORIGINS == ["https://app.example.com"]


def test_production_rejects_default_or_short_secret():
    for secret in ("change-me-this-dev-only-secret-needs-32-bytes", "short"):
        with pytest.raises(ValidationError, match="SECRET_KEY"):
            Settings(_env_file=None, ENVIRONMENT="production", DEBUG=False, SECRET_KEY=secret)
    assert Settings(_env_file=None, ENVIRONMENT="production", DEBUG=False,
                    SECRET_KEY="a" * 32).is_production
