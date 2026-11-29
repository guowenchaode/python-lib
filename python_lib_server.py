from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from agent_lib.web_server import STATIC_DIR, AgentWebService, create_router


def create_app(agent_service: AgentWebService | None = None) -> FastAPI:
    app = FastAPI(
        title="python-lib local backend",
        description="Local FastAPI backend for python-lib tools.",
        docs_url="/api/docs",
        redoc_url=None,
    )
    app.include_router(create_router(agent_service))
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/")
    def index() -> dict[str, object]:
        return {
            "service": "python-lib",
            "status": "ready",
            "agent_ui": "/agent/",
            "api_docs": "/api/docs",
        }

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


app = create_app()
