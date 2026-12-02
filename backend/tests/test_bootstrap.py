import pytest
from sqlalchemy import select

from app.db.bootstrap import bootstrap
from app.modules.identity.models import User
from tests.conftest import TestSession


async def test_bootstrap_creates_admin_once(client):
    async with TestSession() as db:
        await bootstrap(db, "Example", "EXAMPLE", "admin@example.com", "a long unique password")
        user = await db.scalar(select(User).where(User.email == "admin@example.com"))
        assert user is not None and user.is_superuser
        with pytest.raises(ValueError, match="empty database"):
            await bootstrap(db, "Other", "OTHER", "other@example.com", "another long password")


async def test_bootstrap_rejects_short_password(client):
    async with TestSession() as db:
        with pytest.raises(ValueError, match="16 characters"):
            await bootstrap(db, "Example", "EXAMPLE", "admin@example.com", "short")
