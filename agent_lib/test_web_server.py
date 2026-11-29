import json
import os
import re
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from python_lib_server import create_app
from agent_lib.client import create_model, model_timeout
from agent_lib.orchestrator import AgentCancelled
from agent_lib.web_server import (
    AgentChatRequest,
    AgentPlanRequest,
    AgentRetryRequest,
    AgentRunRequest,
    AgentWebService,
)


class FakeAgentService:
    def __init__(self) -> None:
        self.started_jobs = []
        self.job = {
            "id": "job-1",
            "thread_id": "thread-1",
            "status": "succeeded",
            "changed_files": ["sample.py"],
            "error": None,
        }
        self.chat_sessions = {}
        self.agent_chat_sessions = {}
        self.agent_history = []

    def list_models(self, provider="ollama") -> list[str]:
        if provider == "deepseek":
            return ["deepseek-chat", "deepseek-reasoner"]
        return ["deepseek-r1:8b", "qwen2.5-coder:1.5b"]

    def test_model(self, model_name: str, provider="ollama") -> str:
        return f"{provider}:{model_name} replied"

    def queue_agent(self, request, client_ip="testclient") -> dict[str, str]:
        self.started_jobs.append(request.task)
        self.agent_history = [
            {
                "id": "job-1",
                "thread_id": "thread-1",
                "task": request.task,
                "status": "queued",
                "client_ip": client_ip,
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-01T00:00:00+00:00",
                "changed_files": [],
                "error": None,
            }
        ]
        return {"job_id": "job-1", "thread_id": "thread-1", "status": "queued"}

    def run_job(self, job_id: str) -> None:
        self.job["status"] = "succeeded"

    def get_job(self, job_id: str):
        return self.job if job_id == "job-1" else None

    def status(self):
        return {
            "process_running": True,
            "executable": "C:\\Ollama\\ollama.exe",
            "api_reachable": True,
            "version": "0.1.0",
            "base_url": "http://localhost:11434",
            "error": None,
        }

    def list_sessions(self, limit: int = 50):
        summaries = []
        for session in self.chat_sessions.values():
            summaries.append(
                {key: value for key, value in session.items() if key != "messages"}
            )
        return summaries[:limit]

    def get_session(self, session_id: str):
        return self.chat_sessions.get(session_id)

    def chat(
        self, session_id, model_name: str, message: str, client_ip="testclient",
        provider="ollama",
    ):
        session_id = session_id or "chat-1"
        session = self.chat_sessions.setdefault(
            session_id,
            {
                "id": session_id,
                "title": message,
                "model": model_name,
                "provider": provider,
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": "2026-01-01T00:00:00+00:00",
                "client_ip": client_ip,
                "messages": [],
            },
        )
        session["messages"].extend(
            [
                {"role": "user", "content": message, "created_at": "now", "client_ip": client_ip},
                {"role": "assistant", "content": "test reply", "created_at": "now", "client_ip": client_ip},
            ]
        )
        return {"session_id": session_id, "model": model_name, "reply": "test reply"}

    def list_agent_history(self, limit=50):
        return self.agent_history[:limit]

    def list_agent_chat_sessions(self, limit=50):
        return list(self.agent_chat_sessions.values())[:limit]

    def get_agent_chat_session(self, session_id):
        return self.agent_chat_sessions.get(session_id)

    def agent_chat(self, request, client_ip):
        session_id = request.session_id or "agent-chat-1"
        session = self.agent_chat_sessions.setdefault(
            session_id,
            {
                "id": session_id,
                "title": request.message,
                "skill_id": request.skill_id,
                "client_ip": client_ip,
                "messages": [],
            },
        )
        session["messages"].extend(
            [
                {"role": "user", "content": request.message},
                {"role": "assistant", "content": "Agent reply"},
            ]
        )
        return {
            "session_id": session_id,
            "thread_id": "thread-agent-1",
            "skill_id": request.skill_id,
            "reply": "Agent reply",
        }


class WebServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = FakeAgentService()
        app = create_app(self.service)
        self.client = TestClient(app)

    def test_root_advertises_agent_ui_and_api_docs(self) -> None:
        response = self.client.get("/")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["agent_ui"], "/agent/")
        self.assertEqual(response.json()["api_docs"], "/api/docs")

    def test_agent_page_loads(self) -> None:
        response = self.client.get("/agent/")

        self.assertEqual(response.status_code, 200)
        self.assertIn('id="root"', response.text)
        self.assertIn("/static/ui/assets/", response.text)
        bundle_path = re.search(r'src="([^"]+\.js)"', response.text).group(1)
        bundle = self.client.get(bundle_path)
        self.assertEqual(bundle.status_code, 200)

    def test_agent_and_ollama_use_the_same_react_app(self) -> None:
        agent = self.client.get("/agent/")
        ollama = self.client.get("/ollama/")

        self.assertEqual(agent.status_code, 200)
        self.assertEqual(ollama.status_code, 200)
        self.assertEqual(agent.text, ollama.text)

    def test_model_and_agent_routes(self) -> None:
        models = self.client.get("/api/agent/models")
        model_test = self.client.post(
            "/api/agent/test-model", json={"model": "qwen2.5-coder:1.5b"}
        )
        run = self.client.post(
            "/api/agent/run",
            json={
                "workspace": ".",
                "task": "Add a test",
                "planner_provider": "deepseek",
                "planner_model": "deepseek-chat",
                "coder_model": "qwen2.5-coder:1.5b",
            },
        )
        job = self.client.get("/api/agent/jobs/job-1")
        history = self.client.get("/api/agent/history")
        remote_models = self.client.get("/api/agent/models?provider=deepseek")

        self.assertEqual(models.status_code, 200)
        self.assertEqual(len(models.json()["models"]), 2)
        self.assertEqual(model_test.json()["reply"], "ollama:qwen2.5-coder:1.5b replied")
        self.assertEqual(remote_models.json()["models"][0], "deepseek-chat")
        self.assertEqual(run.status_code, 200)
        self.assertEqual(job.json()["status"], "succeeded")
        self.assertEqual(history.json()["sessions"][0]["client_ip"], "testclient")

    def test_ollama_status_chat_and_session_history_routes(self) -> None:
        status = self.client.get("/api/ollama/status")
        chat = self.client.post(
            "/api/ollama/chat",
            json={"model": "qwen2.5-coder:1.5b", "message": "Hello"},
        )
        sessions = self.client.get("/api/ollama/sessions")
        session = self.client.get(
            f"/api/ollama/sessions/{chat.json()['session_id']}"
        )
        agent_history = self.client.get("/api/agent/history")

        self.assertTrue(status.json()["api_reachable"])
        self.assertEqual(chat.status_code, 200)
        self.assertEqual(sessions.json()["sessions"][0]["id"], "chat-1")
        self.assertEqual(len(session.json()["messages"]), 2)
        self.assertEqual(session.json()["client_ip"], "testclient")
        self.assertEqual(session.json()["messages"][0]["client_ip"], "testclient")
        self.assertEqual(agent_history.json()["sessions"], [])

    def test_agent_skills_and_chat_history_routes(self) -> None:
        skills = self.client.get("/api/agent/skills")
        response = self.client.post(
            "/api/agent/chat",
            json={
                "skill_id": "local-file-assistant",
                "provider": "ollama",
                "model": "qwen2.5-coder:1.5b",
                "message": "Summarize these files",
                "attachments": [],
            },
        )
        sessions = self.client.get("/api/agent/chat-sessions")
        session = self.client.get(
            f"/api/agent/chat-sessions/{response.json()['session_id']}"
        )

        self.assertEqual(len(skills.json()["skills"]), 2)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(sessions.json()["sessions"][0]["client_ip"], "testclient")
        self.assertEqual(len(session.json()["messages"]), 2)

    def test_folder_picker_route_returns_selected_path(self) -> None:
        with patch(
            "agent_lib.web_server.choose_workspace_folder",
            return_value="D:\\workspace",
        ):
            response = self.client.post("/api/agent/pick-folder", json={})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["workspace"], "D:\\workspace")

    def test_unknown_job_returns_not_found(self) -> None:
        response = self.client.get("/api/agent/jobs/missing")

        self.assertEqual(response.status_code, 404)
class OllamaChatServiceTests(unittest.TestCase):
    def test_chat_reuses_session_history_and_persists_it(self) -> None:
        with TemporaryDirectory() as directory:
            database = Path(directory) / "chat.sqlite3"
            service = AgentWebService(chat_db_path=database)
            fake_model = Mock()
            fake_model.invoke.side_effect = [
                Mock(content="first answer"),
                Mock(content="second answer"),
            ]

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.create_model", return_value=fake_model),
            ):
                first = service.chat(
                    None, "small-model", "first question", "192.0.2.10"
                )
                second = service.chat(
                    first["session_id"], "small-model", "follow-up", "192.0.2.10"
                )

            self.assertEqual(second["reply"], "second answer")
            sent_messages = fake_model.invoke.call_args_list[1].args[0]
            self.assertEqual(
                [item.content for item in sent_messages[-3:]],
                ["first question", "first answer", "follow-up"],
            )

            reloaded = AgentWebService(chat_db_path=database)
            stored = reloaded.get_session(first["session_id"])
            self.assertEqual(len(stored["messages"]), 4)
            self.assertEqual(stored["client_ip"], "192.0.2.10")
            self.assertTrue(all(item["client_ip"] == "192.0.2.10" for item in stored["messages"]))

    def test_file_assistant_reads_selected_text_and_persists_agent_chat(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            attachment = root / "notes.txt"
            attachment.write_text("A local project note.", encoding="utf-8")
            service = AgentWebService(chat_db_path=root / "history.sqlite3")
            fake_model = Mock()
            fake_model.invoke.return_value = Mock(content="The note describes a local project.")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                provider="ollama",
                model="small-model",
                message="What is in this note?",
                attachments=[str(attachment)],
            )

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.create_model", return_value=fake_model),
            ):
                result = service.agent_chat(request, "192.0.2.20")

            sent_messages = fake_model.invoke.call_args.args[0]
            self.assertIn("A local project note.", sent_messages[0].content)
            session = service.get_agent_chat_session(result["session_id"])
            execution = service.get_job(result["execution_id"])
            self.assertEqual(session["client_ip"], "192.0.2.20")
            self.assertEqual(session["attachments"], [str(attachment)])
            self.assertEqual(session["last_execution_id"], result["execution_id"])
            self.assertTrue(session["messages"][0]["created_at"])
            self.assertEqual(execution["status"], "succeeded")
            self.assertEqual(execution["action_steps"][0]["actor"], "Chat model")
            self.assertEqual(execution["action_steps"][0]["status"], "completed")

    def test_open_file_slices_are_quick_add_context_and_persist(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = root / "workspace"
            source = workspace / "src" / "main.py"
            source.parent.mkdir(parents=True)
            source.write_text(
                "def first():\n"
                "    return 'first-body'\n\n\n"
                "class Reader:\n"
                "    def read(self):\n"
                "        return 'selected-method'\n",
                encoding="utf-8",
            )
            database = root / "history.sqlite3"
            service = AgentWebService(chat_db_path=database)
            metadata = service.workspace_file_slices(
                str(workspace), "src/main.py"
            )
            fake_model = Mock()
            fake_model.invoke.return_value = Mock(content="The second function returns a value.")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                provider="ollama",
                model="small-model",
                message="Explain the selected function.",
                workspace=str(workspace),
                current_file="src/main.py",
                context_slices=[
                    {"path": "src/main.py", "symbol": "Reader.read", "line": 6}
                ],
            )

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.create_model", return_value=fake_model),
            ):
                result = service.agent_chat(request, "192.0.2.21")

            sent_messages = fake_model.invoke.call_args.args[0]
            session = service.get_agent_chat_session(result["session_id"])
            system_content = sent_messages[0].content
            self.assertEqual(
                [item["symbol"] for item in metadata["slices"]],
                ["first", "Reader", "Reader.read"],
            )
            self.assertIn("Top-level declarations:", metadata["overview"])
            self.assertIn("return 'selected-method'", system_content)
            self.assertNotIn("return 'first-body'", system_content)
            self.assertEqual(session["current_file"], "src/main.py")
            self.assertEqual(session["attachments"], [])
            self.assertEqual(
                session["context_slices"],
                [{"path": "src/main.py", "symbol": "Reader.read", "line": 6}],
            )
            self.assertEqual(
                service.list_agent_chat_sessions()[0]["current_file"], "src/main.py"
            )

            reloaded = AgentWebService(chat_db_path=database)
            stored = reloaded.get_agent_chat_session(result["session_id"])
            self.assertEqual(stored["current_file"], "src/main.py")
            self.assertEqual(stored["attachments"], [])
            self.assertEqual(
                stored["context_slices"],
                [{"path": "src/main.py", "symbol": "Reader.read", "line": 6}],
            )

    def test_chat_includes_plan_from_online_planner(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            fake_model = Mock()
            fake_model.invoke.return_value = Mock(content="planned answer")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                provider="ollama",
                model="small-model",
                message="List the skills",
                plan='{"summary":"inspect skills.py","tasks":[{"step":"read skills.py"}]}',
            )
            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.create_model", return_value=fake_model),
            ):
                service.agent_chat(request, "192.0.2.70")

        system_content = fake_model.invoke.call_args.args[0][0].content
        self.assertIn("Online execution plan", system_content)
        self.assertIn("read skills.py", system_content)

    def test_chat_includes_full_current_file_when_no_slices(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = root / "workspace"
            source = workspace / "src" / "main.py"
            source.parent.mkdir(parents=True)
            source.write_text(
                "def first():\n"
                "    return 'first-body'\n\n\n"
                "class Reader:\n"
                "    def read(self):\n"
                "        return 'selected-method'\n",
                encoding="utf-8",
            )
            service = AgentWebService(chat_db_path=root / "history.sqlite3")
            fake_model = Mock()
            fake_model.invoke.return_value = Mock(content="The file defines two functions.")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                provider="ollama",
                model="small-model",
                message="Explain this file.",
                workspace=str(workspace),
                current_file="src/main.py",
            )

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.create_model", return_value=fake_model),
            ):
                service.agent_chat(request, "192.0.2.23")

            system_content = fake_model.invoke.call_args.args[0][0].content
            self.assertIn("File content:", system_content)
            self.assertIn("return 'first-body'", system_content)
            self.assertIn("return 'selected-method'", system_content)
            self.assertIn("never ask the user to paste", system_content)

    def test_current_open_file_cannot_escape_workspace(self) -> None:
        with TemporaryDirectory() as directory:
            workspace = Path(directory) / "workspace"
            workspace.mkdir()
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                provider="ollama",
                model="small-model",
                message="Read this file.",
                workspace=str(workspace),
                current_file="../outside.txt",
            )

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                self.assertRaisesRegex(ValueError, "must stay inside"),
            ):
                service.agent_chat(request, "192.0.2.22")

    def test_attachment_reader_rejects_binary_files(self) -> None:
        with TemporaryDirectory() as directory:
            binary_file = Path(directory) / "binary.dat"
            binary_file.write_bytes(b"\x00\x01")

            with self.assertRaisesRegex(ValueError, "Binary attachments"):
                AgentWebService._read_attachments([str(binary_file)])

    def test_deepseek_agent_planner_provider_is_persisted_and_used(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Update a module",
                planner_provider="deepseek",
                planner_model="deepseek-chat",
                coder_model="qwen2.5-coder:1.5b",
            )
            list_models = Mock(side_effect=[
                ["deepseek-chat", "deepseek-reasoner"],
                ["qwen2.5-coder:1.5b"],
            ])
            with (
                patch.object(service, "list_models", list_models),
                patch.dict(os.environ, {"DEEPSEEK_API_KEY_CP": "test-key"}),
                patch("agent_lib.web_server.run_agent", return_value=["module.py"]) as run_agent,
            ):
                job = service.queue_agent(request, "192.0.2.11")
                service.run_job(job["job_id"])

            run_agent.assert_called_once()
            self.assertEqual(
                run_agent.call_args.kwargs["planner_provider"], "deepseek"
            )
            history = service.list_agent_history()
            self.assertEqual(history[0]["planner_provider"], "deepseek")
            self.assertEqual(history[0]["coder_provider"], "ollama")
            self.assertEqual(history[0]["client_ip"], "192.0.2.11")
            self.assertEqual(history[0]["changed_files"], ["module.py"])

    def test_deepseek_agent_coder_provider_is_persisted_and_used(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Update a module",
                planner_provider="ollama",
                planner_model="deepseek-r1:8b",
                coder_provider="deepseek",
                coder_model="deepseek-chat",
            )
            list_models = Mock(side_effect=[
                ["deepseek-r1:8b"],
                ["deepseek-chat", "deepseek-reasoner"],
            ])
            with (
                patch.object(service, "list_models", list_models),
                patch.dict(os.environ, {"DEEPSEEK_API_KEY_CP": "test-key"}),
                patch("agent_lib.web_server.run_agent", return_value=["module.py"]) as run_agent,
            ):
                job = service.queue_agent(request, "192.0.2.12")
                service.run_job(job["job_id"])

            run_agent.assert_called_once()
            self.assertEqual(run_agent.call_args.kwargs["coder_provider"], "deepseek")
            self.assertEqual(run_agent.call_args.kwargs["planner_provider"], "ollama")
            history = service.list_agent_history()
            self.assertEqual(history[0]["planner_provider"], "ollama")
            self.assertEqual(history[0]["coder_provider"], "deepseek")
            self.assertEqual(history[0]["coder_model"], "deepseek-chat")

    def test_deepseek_coder_requires_api_key(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Update a module",
                planner_provider="ollama",
                planner_model="deepseek-r1:8b",
                coder_provider="deepseek",
                coder_model="deepseek-chat",
            )
            list_models = Mock(side_effect=[
                ["deepseek-r1:8b"],
                ["deepseek-chat", "deepseek-reasoner"],
            ])
            with (
                patch.object(service, "list_models", list_models),
                patch.dict(os.environ, {"DEEPSEEK_API_KEY_CP": ""}),
            ):
                with self.assertRaisesRegex(ValueError, "DEEPSEEK_API_KEY_CP"):
                    service.queue_agent(request, "192.0.2.13")

    def test_agent_action_steps_are_live_and_persisted_for_history(self) -> None:
        with TemporaryDirectory() as directory:
            database = Path(directory) / "history.sqlite3"
            service = AgentWebService(chat_db_path=database)
            request = AgentRunRequest(
                workspace=directory,
                task="Update a module",
                planner_model="planner-model",
                coder_model="coder-model",
            )

            def fake_run_agent(root, task, log, thread_id, **kwargs):
                log.write(
                    "action_step",
                    step_id="planner-1",
                    status="running",
                    title="Planner 分析并制定计划",
                    actor="Planner",
                    action="分析任务并选择目标。",
                    model="ollama:planner-model",
                    details={"task_count": 1},
                )
                log.write(
                    "action_step",
                    step_id="planner-1",
                    status="completed",
                    title="Planner 分析并制定计划",
                    actor="Planner",
                    action="计划已验证。",
                    model="ollama:planner-model",
                    details={"tasks": [{"file": "module.py"}]},
                )
                return ["module.py"]

            with (
                patch.object(service, "list_models", return_value=["planner-model", "coder-model"]),
                patch("agent_lib.web_server.run_agent", side_effect=fake_run_agent),
            ):
                queued = service.queue_agent(request, "192.0.2.30")
                service.run_job(queued["job_id"])

            job = service.get_job(queued["job_id"])
            reloaded = AgentWebService(chat_db_path=database)
            history = reloaded.list_agent_history()

            self.assertEqual(job["status"], "succeeded")
            self.assertEqual(job["changed_files"], ["module.py"])
            self.assertEqual(len(job["action_steps"]), 1)
            self.assertEqual(job["action_steps"][0]["status"], "completed")
            self.assertEqual(job["action_steps"][0]["model"], "ollama:planner-model")
            self.assertEqual(history[0]["action_steps"], job["action_steps"])
            self.assertEqual(reloaded.get_job(queued["job_id"])["status"], "succeeded")

    def test_agent_run_api_finishes_automatically_with_action_steps(self) -> None:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            service = AgentWebService(chat_db_path=root / "history.sqlite3")
            client = TestClient(create_app(service))

            def fake_run_agent(workspace, task, log, thread_id, **kwargs):
                log.write(
                    "action_step",
                    step_id="index-1",
                    status="running",
                    title="索引工作区",
                    actor="Agent",
                    action="索引源码",
                    details={},
                )
                log.write(
                    "action_step",
                    step_id="index-1",
                    status="completed",
                    title="索引工作区",
                    actor="Agent",
                    action="索引完成",
                    details={"indexed_characters": 100},
                )
                return []

            with (
                patch.object(service, "list_models", return_value=["small-model"]),
                patch("agent_lib.web_server.run_agent", side_effect=fake_run_agent),
            ):
                response = client.post(
                    "/api/agent/run",
                    json={
                        "workspace": directory,
                        "task": "Check the sample workspace",
                        "planner_model": "small-model",
                        "coder_model": "small-model",
                    },
                )
                self.assertEqual(response.status_code, 200)
                job = client.get(
                    f"/api/agent/jobs/{response.json()['job_id']}"
                ).json()

            self.assertEqual(job["status"], "succeeded")
            self.assertIsNone(job["current_action"])
            self.assertEqual(job["action_steps"][0]["status"], "completed")
            self.assertTrue(job["updated_at"])

    def test_workspace_tree_and_file_preview_are_scoped_and_read_only(self) -> None:
        with TemporaryDirectory() as directory:
            base = Path(directory)
            workspace = base / "workspace"
            (workspace / "src").mkdir(parents=True)
            (workspace / "src" / "module.py").write_text(
                "def greet():\n    return 'hello'\n",
                encoding="utf-8",
            )
            (workspace / ".env").write_text("SECRET=value", encoding="utf-8")
            outside = base / "outside.txt"
            outside.write_text("outside", encoding="utf-8")
            service = AgentWebService(chat_db_path=base / "history.sqlite3")
            client = TestClient(create_app(service))

            tree = client.get(
                "/api/agent/workspace/tree",
                params={"workspace": str(workspace), "path": "."},
            )
            preview = client.get(
                "/api/agent/workspace/file",
                params={"workspace": str(workspace), "path": "src/module.py"},
            )
            slices = client.get(
                "/api/agent/workspace/slices",
                params={"workspace": str(workspace), "path": "src/module.py"},
            )
            traversal = client.get(
                "/api/agent/workspace/file",
                params={"workspace": str(workspace), "path": "../outside.txt"},
            )
            hidden = client.get(
                "/api/agent/workspace/file",
                params={"workspace": str(workspace), "path": ".env"},
            )

            self.assertEqual(tree.status_code, 200)
            self.assertEqual(tree.json()["entries"][0]["name"], "src")
            self.assertEqual(preview.status_code, 200)
            self.assertIn("def greet()", preview.json()["content"])
            self.assertEqual(slices.status_code, 200)
            self.assertEqual(slices.json()["slices"][0]["symbol"], "greet")
            self.assertEqual(traversal.status_code, 400)
            self.assertEqual(hidden.status_code, 400)

    def test_command_runner_allows_checks_and_rejects_shell(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            result = service.execute_command(directory, "python --version")

            self.assertEqual(result["exit_code"], 0)
            with self.assertRaisesRegex(ValueError, "Allowed commands"):
                service.execute_command(directory, "python -c print(1)")
            with self.assertRaisesRegex(ValueError, "Only one simple"):
                service.execute_command(directory, "python --version & whoami")

    def test_command_api_rejects_non_allowlisted_shell(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            client = TestClient(create_app(service))
            response = client.post(
                "/api/agent/execute-command",
                json={"workspace": directory, "command": "python -c print(1)"},
            )

        self.assertEqual(response.status_code, 400)
        self.assertIn("Allowed commands", response.json()["detail"])

    def test_deepseek_client_requires_environment_key(self) -> None:
        with patch.dict(os.environ, {"DEEPSEEK_API_KEY_CP": ""}):
            with self.assertRaisesRegex(RuntimeError, "DEEPSEEK_API_KEY_CP"):
                create_model("deepseek-chat", provider="deepseek")

    def test_model_timeouts_have_generous_defaults_and_env_overrides(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            for name in ("OLLAMA_TIMEOUT", "DEEPSEEK_TIMEOUT", "MODEL_CONNECT_TIMEOUT"):
                os.environ.pop(name, None)
            self.assertEqual(model_timeout("ollama").read, 900.0)
            self.assertEqual(model_timeout("deepseek").read, 300.0)
            self.assertEqual(model_timeout("ollama").connect, 10.0)

        with patch.dict(
            os.environ,
            {"OLLAMA_TIMEOUT": "3600", "MODEL_CONNECT_TIMEOUT": "5"},
        ):
            local_timeout = model_timeout("ollama")
            self.assertEqual(local_timeout.read, 3600.0)
            self.assertEqual(local_timeout.connect, 5.0)

    def test_local_model_client_uses_long_timeout_and_retries(self) -> None:
        with patch.dict(
            os.environ,
            {"OLLAMA_TIMEOUT": "1800", "MODEL_MAX_RETRIES": "3", "MODEL_MAX_TOKENS": "4096"},
        ):
            chat = create_model("llama3.1:8b", provider="ollama")

        self.assertEqual(chat.request_timeout.read, 1800.0)
        self.assertEqual(chat.max_retries, 3)
        self.assertEqual(chat.max_tokens, 4096)

    def test_cancel_marks_job_cancelled_before_it_starts(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Long task",
                planner_model="planner-model",
                coder_model="coder-model",
            )

            def fake_run_agent(*_args, **kwargs):
                if kwargs["should_cancel"]():
                    raise AgentCancelled("任务已被用户停止")
                return []

            with (
                patch.object(service, "list_models", return_value=["planner-model", "coder-model"]),
                patch("agent_lib.web_server.run_agent", side_effect=fake_run_agent),
            ):
                queued = service.queue_agent(request, "192.0.2.40")
                service.request_cancel(queued["job_id"])
                service.run_job(queued["job_id"])

            job = service.get_job(queued["job_id"])
            self.assertEqual(job["status"], "cancelled")
            self.assertIn("停止", job["error"])
            self.assertEqual(job["action_steps"][-1]["status"], "cancelled")

            with self.assertRaisesRegex(ValueError, "already finished"):
                service.request_cancel(queued["job_id"])

    def test_usage_parsing_and_estimation(self) -> None:
        from agent_lib.client import estimate_tokens, usage_from_response

        modern = SimpleNamespace(
            usage_metadata={
                "input_tokens": 10,
                "output_tokens": 5,
                "total_tokens": 15,
            }
        )
        self.assertEqual(usage_from_response(modern)["total_tokens"], 15)
        self.assertFalse(usage_from_response(modern)["estimated"])

        legacy = SimpleNamespace(
            response_metadata={
                "token_usage": {"prompt_tokens": 7, "completion_tokens": 3}
            }
        )
        self.assertEqual(usage_from_response(legacy)["total_tokens"], 10)
        self.assertIsNone(usage_from_response(SimpleNamespace()))
        self.assertGreaterEqual(estimate_tokens("abcdefgh" * 8), 1)

    def test_job_usage_groups_calls_by_model(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            service._record_llm_call(
                "job-usage",
                {
                    "id": "call-1",
                    "role": "planner",
                    "provider": "ollama",
                    "model": "local-model",
                    "prompt_tokens": 100,
                    "completion_tokens": 50,
                    "total_tokens": 150,
                    "estimated": False,
                },
            )
            service._record_llm_call(
                "job-usage",
                {
                    "id": "call-2",
                    "role": "coder",
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "prompt_tokens": 80,
                    "completion_tokens": 70,
                    "total_tokens": 150,
                    "estimated": False,
                },
            )

            usage = service.job_usage("job-usage")

            self.assertEqual(usage["total_tokens"], 300)
            self.assertEqual(len(usage["by_model"]), 2)
            online = [item for item in usage["by_model"] if item["online"]]
            self.assertEqual(len(online), 1)
            self.assertEqual(online[0]["model"], "deepseek-chat")

    def test_agent_logs_live_in_workspace_al_ai(self) -> None:
        with TemporaryDirectory() as directory:
            workspace = Path(directory) / "repo"
            workspace.mkdir()
            service = AgentWebService(
                chat_db_path=Path(directory) / "history.sqlite3"
            )
            log_path = service._agent_log_path(workspace)
            chat_path = service._agent_log_path(None)

            self.assertEqual(log_path, workspace / ".al_ai" / "agent.jsonl")
            self.assertEqual(chat_path.parent.name, "agent_logs")
            self.assertIn("cache", chat_path.parts)

    def test_retry_requeues_failed_task(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Retry me",
                planner_model="planner-model",
                coder_model="coder-model",
            )
            with (
                patch.object(service, "list_models", return_value=["planner-model", "coder-model"]),
                patch("agent_lib.web_server.run_agent", side_effect=RuntimeError("boom")),
            ):
                first = service.queue_agent(request, "192.0.2.50")
                service.run_job(first["job_id"])
                retried = service.queue_retry(first["job_id"], "192.0.2.50")

            self.assertNotEqual(first["job_id"], retried["job_id"])
            retried_job = service.get_job(retried["job_id"])
            self.assertEqual(retried_job["status"], "queued")
            self.assertEqual(retried_job["task"], "Retry me")
            self.assertEqual(retried_job["planner_model"], "planner-model")
            self.assertEqual(retried_job["coder_model"], "coder-model")
            self.assertEqual(service.get_job(first["job_id"])["status"], "failed")

            with self.assertRaisesRegex(ValueError, "Only failed or cancelled"):
                service.queue_retry(retried["job_id"])

    def test_retry_accepts_prompt_and_model_overrides(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Old task",
                planner_model="planner-model",
                coder_model="coder-model",
            )
            with (
                patch.object(
                    service,
                    "list_models",
                    return_value=["planner-model", "coder-model", "other-model"],
                ),
                patch("agent_lib.web_server.run_agent", side_effect=RuntimeError("boom")),
            ):
                first = service.queue_agent(request, "192.0.2.51")
                service.run_job(first["job_id"])
                retried = service.queue_retry(
                    first["job_id"],
                    "192.0.2.51",
                    AgentRetryRequest(
                        task="Updated task",
                        planner_model="other-model",
                        coder_model="coder-model",
                    ),
                )
                with self.assertRaisesRegex(ValueError, "not available"):
                    service.queue_retry(
                        first["job_id"],
                        "192.0.2.51",
                        AgentRetryRequest(task="Another", planner_model="missing-model"),
                    )

            retried_job = service.get_job(retried["job_id"])
            self.assertEqual(retried_job["task"], "Updated task")
            self.assertEqual(retried_job["planner_model"], "other-model")
            self.assertEqual(retried_job["coder_model"], "coder-model")

    def test_action_steps_record_started_at_and_keep_it_on_update(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentRunRequest(
                workspace=directory,
                task="Timing",
                planner_model="planner-model",
                coder_model="coder-model",
            )
            with patch.object(service, "list_models", return_value=["planner-model", "coder-model"]):
                queued = service.queue_agent(request, "192.0.2.51")

            base_event = {
                "event": "action_step",
                "step_id": "step-1",
                "title": "Slow step",
                "actor": "Agent",
                "action": "working",
            }
            service._record_agent_event(
                queued["job_id"],
                {
                    **base_event,
                    "status": "running",
                    "timestamp": "2026-01-01T00:00:00+00:00",
                },
            )
            service._record_agent_event(
                queued["job_id"],
                {
                    **base_event,
                    "status": "completed",
                    "action": "done",
                    "timestamp": "2026-01-01T00:00:05+00:00",
                },
            )

            step = service.get_job(queued["job_id"])["action_steps"][0]
            self.assertEqual(step["started_at"], "2026-01-01T00:00:00+00:00")
            self.assertEqual(step["updated_at"], "2026-01-01T00:00:05+00:00")
            self.assertEqual(step["status"], "completed")

    def test_workspace_search_files_skips_generated_and_hidden(self) -> None:
        with TemporaryDirectory() as directory:
            base = Path(directory)
            root = base / "repo"
            (root / "pkg").mkdir(parents=True)
            (root / "src").mkdir()
            (root / "node_modules").mkdir()
            (root / ".git").mkdir()
            (root / "build").mkdir()
            (root / "a.py").write_text("x = 1\n", encoding="utf-8")
            (root / "App.java").write_text("class App {}\n", encoding="utf-8")
            (root / "App.class").write_bytes(b"\xca\xfe")
            (root / "pkg" / "b.py").write_text("y = 1\n", encoding="utf-8")
            (root / "src" / "Plan.java").write_text("class Plan {}\n", encoding="utf-8")
            (root / "build" / "Plan.java").write_text("class Plan {}\n", encoding="utf-8")
            (root / "node_modules" / "x.js").write_text("", encoding="utf-8")
            (root / ".git" / "config").write_text("", encoding="utf-8")
            (root / ".hidden.py").write_text("", encoding="utf-8")
            service = AgentWebService(chat_db_path=base / "db" / "history.sqlite3")

            result = service.workspace_search_files(str(root))
            files = set(result["files"])

            self.assertIn("a.py", files)
            self.assertIn("App.java", files)
            self.assertIn("pkg/b.py", files)
            self.assertIn("src/Plan.java", files)
            self.assertNotIn("App.class", files)
            self.assertNotIn("build/Plan.java", files)
            self.assertNotIn("node_modules/x.js", files)
            self.assertFalse(result["truncated"])

            with patch("agent_lib.web_server.MAX_WORKSPACE_SEARCH_FILES", 1):
                truncated = service.workspace_search_files(str(root))
            self.assertEqual(len(truncated["files"]), 1)
            self.assertTrue(truncated["truncated"])

    def test_ui_state_roundtrip_and_auto_updates(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")

            self.assertEqual(service.get_ui_state()["workspace"], "")
            service.save_ui_state(workspace="D:\\repo", session_id="session-1")
            state = service.get_ui_state()
            self.assertEqual(state["workspace"], "D:\\repo")
            self.assertEqual(state["session_id"], "session-1")

            service.save_ui_state(session_id="")
            cleared = service.get_ui_state()
            self.assertEqual(cleared["session_id"], "")
            self.assertEqual(cleared["workspace"], "D:\\repo")

            workspace = str(Path(directory).resolve())
            request = AgentRunRequest(
                workspace=workspace,
                task="Persist workspace",
                planner_model="planner-model",
                coder_model="coder-model",
            )
            with patch.object(
                service, "list_models", return_value=["planner-model", "coder-model"]
            ):
                service.queue_agent(request, "192.0.2.60")
            self.assertEqual(service.get_ui_state()["workspace"], workspace)

    def test_draft_plan_forces_online_model_and_filters_files(self) -> None:
        with TemporaryDirectory() as directory:
            base = Path(directory)
            workspace = base / "repo"
            (workspace / "src").mkdir(parents=True)
            (workspace / "src" / "app.py").write_text("x = 1\n", encoding="utf-8")
            service = AgentWebService(chat_db_path=base / "history.sqlite3")
            plan_json = json.dumps(
                {
                    "summary": "Add validation",
                    "needs_context": True,
                    "context_files": [
                        "src/app.py",
                        "../outside.py",
                        "missing.py",
                    ],
                    "tasks": [
                        {"step": "Read app.py", "files": ["src/app.py"]},
                        {"step": "Add a check", "files": ["src/app.py", "nope.py"]},
                    ],
                }
            )
            with (
                patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test-key"}),
                patch(
                    "agent_lib.web_server.complete_with_usage",
                    return_value=(
                        plan_json,
                        {
                            "prompt_tokens": 10,
                            "completion_tokens": 5,
                            "total_tokens": 15,
                            "estimated": False,
                        },
                    ),
                ) as complete_mock,
            ):
                plan = service.draft_execution_plan(
                    AgentPlanRequest(
                        workspace=str(workspace),
                        task="Add validation to app.py",
                        provider="ollama",
                        model="qwen2.5:1.5b",
                    )
                )

        self.assertEqual(plan["model"], "deepseek-chat")
        self.assertEqual(plan["context_files"], ["src/app.py"])
        self.assertTrue(plan["needs_context"])
        self.assertEqual(plan["tasks"][0]["step"], "Read app.py")
        self.assertEqual(plan["tasks"][1]["files"], ["src/app.py"])
        prompt = complete_mock.call_args.args[2]
        self.assertIn("src/app.py", prompt)
        self.assertNotIn("x = 1", prompt)  # planning never sends file contents

    def test_optimize_prompt_uses_online_model(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            with (
                patch.dict(os.environ, {"DEEPSEEK_API_KEY": "test-key"}),
                patch(
                    "agent_lib.web_server.complete_with_usage",
                    return_value=(
                        "更清晰的输入",
                        {
                            "prompt_tokens": 20,
                            "completion_tokens": 10,
                            "total_tokens": 30,
                            "estimated": False,
                        },
                    ),
                ) as complete_mock,
            ):
                result = service.optimize_prompt("draft input", "task")

        self.assertEqual(result["text"], "更清晰的输入")
        self.assertEqual(result["model"], "deepseek-chat")
        self.assertEqual(complete_mock.call_args.kwargs["provider"], "deepseek")
        self.assertIn("code-change task", complete_mock.call_args.args[1])

    def test_optimize_prompt_requires_key_and_text(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            with patch.dict(
                os.environ, {"DEEPSEEK_API_KEY": "", "DEEPSEEK_API_KEY_CP": ""}
            ):
                with self.assertRaisesRegex(ValueError, "DEEPSEEK_API_KEY"):
                    service.optimize_prompt("draft")
            with self.assertRaisesRegex(ValueError, "请先输入"):
                service.optimize_prompt("   ")

    def test_session_rename_delete_and_llm_call_recording(self) -> None:
        with TemporaryDirectory() as directory:
            service = AgentWebService(chat_db_path=Path(directory) / "history.sqlite3")
            request = AgentChatRequest(
                skill_id="local-file-assistant",
                message="hello model",
                provider="ollama",
                model="chat-model",
                coder_provider="ollama",
                coder_model="coder-model",
            )
            with (
                patch.object(service, "list_models", return_value=["chat-model", "coder-model"]),
                patch(
                    "agent_lib.web_server.invoke_with_usage",
                    return_value=(
                        SimpleNamespace(content="hello reply"),
                        "hello reply",
                        {
                            "prompt_tokens": 120,
                            "completion_tokens": 8,
                            "total_tokens": 128,
                            "estimated": False,
                        },
                    ),
                ),
            ):
                result = service.agent_chat(request, "192.0.2.41")

            calls = service.list_job_calls(result["execution_id"])
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["role"], "chat")
            self.assertEqual(calls[0]["model"], "chat-model")
            self.assertEqual(calls[0]["total_tokens"], 128)
            self.assertTrue(calls[0]["response_chars"] > 0)

            session = service.get_agent_chat_session(result["session_id"])
            self.assertEqual(session["usage"]["total_tokens"], 128)
            self.assertEqual(
                session["usage"]["by_model"][0]["provider"], "ollama"
            )
            self.assertEqual(session["messages"][1]["total_tokens"], 128)
            self.assertEqual(session["messages"][1]["model"], "chat-model")
            self.assertFalse(session["messages"][1]["online"])

            detail = service.get_job_call(result["execution_id"], calls[0]["id"])
            self.assertIn("hello model", detail["user_prompt"])
            self.assertEqual(detail["response"], "hello reply")

            renamed = service.rename_agent_chat_session(
                result["session_id"], "  Renamed session  "
            )
            self.assertEqual(renamed["title"], "Renamed session")
            self.assertEqual(
                service.get_agent_chat_session(result["session_id"])["title"],
                "Renamed session",
            )

            service.delete_agent_chat_session(result["session_id"])
            self.assertIsNone(service.get_agent_chat_session(result["session_id"]))

            with self.assertRaisesRegex(ValueError, "was not found"):
                service.delete_agent_chat_session(result["session_id"])


if __name__ == "__main__":
    unittest.main()
