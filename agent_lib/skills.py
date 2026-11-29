from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Skill:
    id: str
    name: str
    description: str
    access: str


SKILLS = (
    Skill(
        id="local-file-assistant",
        name="本地文件问答",
        description="读取用户明确选择的文本文件或文件夹，并基于内容回答问题。",
        access="只读",
    ),
    Skill(
        id="code-maintenance",
        name="代码维护",
        description="使用 Planner/Coder 工作流分析并修改所选 Python/Java 项目。",
        access="可修改代码",
    ),
)
SKILLS_BY_ID = {skill.id: skill for skill in SKILLS}


def list_skills() -> list[dict[str, str]]:
    return [asdict(skill) for skill in SKILLS]


def get_skill(skill_id: str) -> Skill:
    try:
        return SKILLS_BY_ID[skill_id]
    except KeyError as exc:
        raise ValueError(f"Unknown Agent skill: {skill_id}") from exc
