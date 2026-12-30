"""Hospital Agent Workbench FastAPI entrypoint."""
from __future__ import annotations

import logging

from dotenv import load_dotenv
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

load_dotenv()

from app.api.routes import router  # noqa: E402
from app.auth import validate_jwt_secret  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.rate_limit import RateLimitMiddleware  # noqa: E402

settings = get_settings()

logging.basicConfig(
    level=getattr(logging, settings.log_level.upper(), logging.INFO),
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger("hospital-agent")

app = FastAPI(
    title="医院 Agent 工作台",
    description=(
        "多 Agent 医院工作台：分诊/预约/保险/药品 + 5 层护栏 + "
        "LangGraph Supervisor + Postgres/pgvector + LangSmith + Eval"
    ),
    version="3.0.0",
    docs_url="/docs",
    redoc_url="/redoc",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    expose_headers=["X-RateLimit-Limit", "X-RateLimit-Remaining", "Retry-After"],
)
app.add_middleware(RateLimitMiddleware)

app.include_router(router, prefix="/api/v1", tags=["workbench"])


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    logger.exception("Unhandled error on %s: %s", request.url.path, exc)
    return JSONResponse(
        status_code=500,
        content={
            "detail": "内部服务错误，请稍后重试或联系运维。",
            "path": str(request.url.path),
        },
    )


@app.on_event("startup")
async def startup():
    validate_jwt_secret()
    logger.info(
        "starting | env=%s | model=%s | tracing=%s",
        settings.app_env,
        settings.deepseek_model,
        settings.langchain_tracing_v2,
    )
    if settings.postgres_ready:
        try:
            from app.db import init_schema, run_seed_sql

            ok = init_schema()
            seeded = run_seed_sql() if ok else False
            logger.info(
                "PostgreSQL init: schema=%s, seed=%s",
                "ok" if ok else "failed",
                "ok" if seeded else "skipped/failed",
            )
        except Exception as e:
            logger.warning("PostgreSQL schema/seed init error: %s", e)
    else:
        logger.warning("DATABASE_URL not configured; PostgreSQL persistence unavailable.")

    from app.agents.checkpointer import get_checkpointer, get_checkpointer_backend
    from app.agents.supervisor import get_hospital_graph

    get_checkpointer()
    get_hospital_graph()
    logger.info("LangGraph ready | checkpointer=%s", get_checkpointer_backend())


@app.on_event("shutdown")
async def shutdown():
    from app.db import close_pool

    close_pool()
    logger.info("shutdown | db pool released")


@app.get("/")
async def root():
    return {
        "service": "医院 Agent 工作台",
        "version": "3.0.0",
        "docs": "/docs",
        "health": "/api/v1/health",
        "health_detail": "/api/v1/health/detail",
        "chat_stream": "/api/v1/chat/stream",
        "sessions": "/api/v1/sessions",
        "hitl_pending": "/api/v1/hitl/pending",
        "metrics": "/api/v1/metrics",
        "eval": "/api/v1/eval",
        "traces": "/api/v1/traces",
    }
