# Hospital Agent Workbench

生产级医院多 Agent 工作台：分诊 / 预约 / 保险 / 药品安全，5 层护栏、LangGraph Supervisor、FastAPI、PostgreSQL 18 + pgvector、Next.js 前端。

## 开发环境（不用 Docker）

| 项 | 选择 |
|----|------|
| OS | Windows 11 |
| Python | 3.12+（3.14 若包未适配可降） |
| DB | PostgreSQL 18 + pgvector |
| 容器 | 开发期不用 |

## 后端启动

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
copy .env.example .env
# 编辑 DEEPSEEK_API_KEY 与 DATABASE_URL

# 建库后：
python scripts/init_db.py
python scripts/seed_knowledge.py

uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

- Docs: http://127.0.0.1:8000/docs
- 状态: http://127.0.0.1:8000/api/v1/health/detail

## 前端

```powershell
cd frontend
npm install
npm run dev
```

http://localhost:3000

## 能力

- 会话持久化：PostgresSaver（失败回退 MemorySaver）
- 知识库：medical_docs + 可选 embedding / 关键词
- HITL：hitl_pending 表
- 多 Agent：分诊 / 预约 / 保险 / 药品

## 安全声明

仅供参考，不构成诊疗建议。
