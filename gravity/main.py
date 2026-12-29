from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
import os
import secrets
from typing import Annotated

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from gravity.contracts import Page, ReplayRequest
from gravity.demo import run_demo
from gravity.service import Gravity
from gravity.storage import Database


WEB = Path(__file__).with_name("web")
bearer = HTTPBearer(auto_error=False)


def require_token(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> None:
    token = request.app.state.api_token
    if token and (credentials is None or not secrets.compare_digest(
        token.encode("utf-8"), credentials.credentials.encode("utf-8")
    )):
        raise HTTPException(401, "Valid API token required", headers={"WWW-Authenticate": "Bearer"})


def get_service(request: Request) -> Gravity:
    return request.app.state.gravity


Service = Annotated[Gravity, Depends(get_service)]
api = APIRouter(prefix="/v1", dependencies=[Depends(require_token)])


@api.post("/ingest")
def ingest(page: Page, service: Service) -> dict:
    return service.ingest(page)


@api.get("/ingest/{batch_id}")
def receipt(batch_id: str, service: Service) -> dict:
    try:
        return service.receipt(batch_id)
    except KeyError:
        raise HTTPException(404, "Import receipt was not found") from None


@api.post("/quarantine/{quarantine_id}/replay")
def replay(quarantine_id: str, service: Service, replacement: ReplayRequest | None = None) -> dict:
    try:
        return service.replay(quarantine_id, replacement.row if replacement else None)
    except KeyError:
        raise HTTPException(404, "Quarantined row was not found") from None


@api.get("/members/by-source/{source}/{source_member_id}")
def member_by_source(source: str, source_member_id: str, service: Service) -> dict:
    try:
        return service.member_by_source(source, source_member_id)
    except KeyError:
        raise HTTPException(404, "Source member was not found") from None


@api.get("/members/{member_id}")
def member(member_id: str, service: Service) -> dict:
    try:
        return service.member(member_id)
    except KeyError:
        raise HTTPException(404, "Golden member was not found") from None


@api.get("/queue")
def queue(
    service: Service,
    year: Annotated[int | None, Query(ge=1900, le=9999)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    measure_year = year or datetime.now(timezone.utc).year
    return {
        "measure_year": measure_year,
        "limit": limit,
        "offset": offset,
        "members": service.queue(measure_year, limit, offset),
    }


def create_app(
    sqlite_path: str | None = None, database_url: str | None = None, api_token: str | None = None
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        url = database_url if database_url is not None else os.getenv("DATABASE_URL")
        token = api_token if api_token is not None else os.getenv("API_TOKEN")
        if os.getenv("RENDER") == "true" and (not url or not token):
            raise RuntimeError("A hosted deployment requires DATABASE_URL and API_TOKEN")
        database = Database(sqlite_path or os.getenv("SQLITE_PATH", "gravity.sqlite3"), url)
        try:
            database.initialize()
            app.state.api_token = token
            app.state.gravity = Gravity(database, os.getenv("ENROLLMENT_SOURCE", "enrollment"))
            yield
        finally:
            database.close()

    app = FastAPI(title="Gravity care-gap service", version="0.1.0", lifespan=lifespan)
    app.include_router(api)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, _error: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=422, content={"detail": "Request does not match the API contract. See /docs."}
        )

    @app.get("/health", include_in_schema=False)
    def health(service: Service) -> dict:
        with service.database.transaction() as database:
            database.execute("SELECT 1").fetchone()
        return {"status": "ok"}

    @app.get("/demo/scenario", include_in_schema=False)
    def scenario() -> dict:
        return run_demo()

    @app.get("/", include_in_schema=False)
    def home() -> FileResponse:
        return FileResponse(WEB / "index.html", media_type="text/html")

    return app


app = create_app()
