"""One-time interactive initialization of an empty production database.

Run manually after migrations: python -m app.db.bootstrap
Never pass a password as a command-line argument or print it to logs.
"""
from __future__ import annotations

import asyncio
import getpass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import app.db.registry  # noqa: F401
from app.db.session import AsyncSessionLocal
from app.modules.identity.models import User
from app.modules.identity.schemas import UserCreate
from app.modules.identity.service import create_user, seed_rbac
from app.modules.workforce.models import Organization


async def bootstrap(db: AsyncSession, name: str, code: str, email: str, password: str) -> None:
    if not name.strip() or not code.strip() or len(code.strip()) > 32:
        raise ValueError("Organization name and code (up to 32 characters) are required")
    if len(password) < 16:
        raise ValueError("Use a unique password of at least 16 characters")
    if await db.scalar(select(User.id).limit(1)) or await db.scalar(select(Organization.id).limit(1)):
        raise ValueError("Bootstrap is only allowed on an empty database")
    await seed_rbac(db)
    org = Organization(name=name.strip(), code=code.strip())
    db.add(org)
    await db.flush()
    user = await create_user(
        db, UserCreate(email=email, password=password, full_name="Administrator",
                       role_names=["Super Admin"], organization_id=org.id), actor=None
    )
    user.is_superuser = True
    await db.commit()


async def main() -> None:
    name = input("Organization name: ")
    code = input("Organization code: ")
    email = input("Administrator email: ")
    password = getpass.getpass("Administrator password (at least 16 characters): ")
    if password != getpass.getpass("Confirm password: "):
        raise SystemExit("Passwords did not match")
    async with AsyncSessionLocal() as db:
        await bootstrap(db, name, code, email, password)
    print("Organization and administrator created.")


if __name__ == "__main__":
    asyncio.run(main())
