# Hospital Agent Workbench（医院 Agent 工作台）

基于「医院 Agent 工作台 · 7 天实战课程」构建的多 Agent 医疗工作台，采用严格分离的 **Python 后端（`backend/`）+ Next.js 前端（`frontend/`）** 架构，完整覆盖 **分诊 / 预约排班 / 医保 / 药品安全**、**5 层安全护栏**、**多跳 Supervisor 调度**、**多轮记忆与医疗 RAG**、**医生 HITL 审批闭环（批准 / 修改重生成 / 驳回）**、**Trace 链路观测** 及 **自动化 Eval 评测**。

## 文档索引

- [系统架构与模块说明](./docs/ARCHITECTURE.md)
- [生产级产品开发计划（Python Agent 技术路线）](./docs/PRODUCTION_ROADMAP.md)
- [PostgreSQL 18 + pgvector SQL 初始化说明](./sql/README.md)

---

## 启动方式

### 方式一：标准前后端分离运行（Python FastAPI + Next.js）

1. **初始化本地 PostgreSQL 18 + pgvector（`sql/`）**：

```bash
psql "$DATABASE_URL" -f sql/001_init_schema.sql
psql "$DATABASE_URL" -f sql/002_seed_medical_docs.sql
psql "$DATABASE_URL" -f sql/003_phase2_auth_his.sql
psql "$DATABASE_URL" -f sql/004_phase3_compliance.sql
psql "$DATABASE_URL" -f sql/005_patient_records_mdt.sql
psql "$DATABASE_URL" -f sql/006_his_and_seed_data.sql
```

2. **启动 Python 后端（`backend/`）**：

```bash
cd backend
python -m venv .venv
source .venv/bin/activate   # Windows: .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
cp ../.env.example .env     # 填写 DEEPSEEK_API_KEY、DATABASE_URL、AUTH_JWT_SECRET（及可选 DOCTOR_PASSCODE / HIS_API_BASE_URL）

# 初始化表结构、Checkpointer 并写入知识库向量（若配置了 EMBEDDING_API_KEY）
python scripts/init_db.py
python scripts/seed_knowledge.py

uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

- 接口文档：`http://127.0.0.1:8000/docs`
- 运行 CLI Eval 评测：`python backend/eval/run_eval.py`
- 运行单元测试：`pytest backend/tests/test_guardrails.py`
- 运行多 Agent 协作集成测试（分诊 → 预约 → 药品安全）：`python backend/tests/test_multi_agent_workflow.py`（或 `pytest backend/tests/test_multi_agent_workflow.py -v`）

3. **启动 Next.js 前端（`frontend/`）**：

```bash
cd frontend
npm install
npm run dev
```

- 患者工作台：`http://localhost:3000`（`frontend/next.config.ts` 默认将 `/backend/*` 代理至 `http://127.0.0.1:8000/*`）
- 独立医生审方台：`http://localhost:3000/doctor`（若 `.env` 未设置 `DOCTOR_PASSCODE`，首次访问可在页面完成一次性医生口令设置与登录）

### 方式二：在线沙箱预览（根目录一键启动）

```bash
npm install
npm run dev
```

根目录 `scripts/sandbox-dev.mjs` 会在无独立 Python 后端监听 `8000` 端口时自动拉起轻量预览适配器并启动 `frontend/`。

---

## 安全声明

本系统所有输出仅供参考，不构成临床诊疗建议或处方依据；危急情况请立即线下就医或拨打急救电话。
