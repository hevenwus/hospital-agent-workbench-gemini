# 系统架构与模块说明

本项目严格遵循**前后端目录分离**设计：`backend/` 为 Python FastAPI + LangGraph 后端，`sql/` 为 PostgreSQL 18 + pgvector 初始化脚本，`frontend/` 为纯正的 Next.js 15 前端工作台。

---

## 一、生产级技术架构

```text
frontend/ (Next.js 15 · Port 3000)
   │  /backend/api/v1/*  ──(API_PROXY_TARGET 反向代理 & SSE 流式传输)──▶
   ▼
backend/ (Python 3.11+ · FastAPI + Uvicorn · Port 8000)
   │
   ├── 5 层安全护栏（app/agents/guardrails.py）
   ├── LangGraph Supervisor 状态机（app/agents/supervisor.py：invoke + stream）
   │      ├── 分诊专家 (search_symptom_guide / medical_knowledge_search)
   │      ├── 预约专家 (query_appointment_slots / get_doctor_schedule)
   │      ├── 保险专家 (check_insurance_coverage)
   │      └── 药品安全专家 (check_drug_interaction)
   ├── 医疗知识库 Hybrid RAG（app/agents/rag.py：pgvector HNSW + PostgreSQL GIN 融合，含 source/version）
   ├── 主备模型网关（app/agents/llm.py：DeepSeek 主链路 + FALLBACK_LLM_* 自动降级）
   ├── PostgreSQL 18 持久化（sql/001_init_schema.sql：PostgresSaver + hitl_pending + chat_sessions + audit_logs）
   └── Day 7 Eval 自动化评测（app/agents/eval.py & eval/run_eval.py）
```

---

## 二、仓库目录结构

```text
.
├── sql/                            # PostgreSQL 18 + pgvector 数据库初始化 SQL 脚本
│   ├── 001_init_schema.sql         # 启用 vector 扩展并创建 hitl_pending / medical_docs / chat_sessions / audit_logs
│   ├── 002_seed_medical_docs.sql   # 13 条临床知识幂等导入（含 source、version）
│   └── README.md                   # psql 与 Python 脚本初始化说明
├── backend/                        # 增强版 Python 后端源码（可独立部署/Docker构建）
│   ├── app/
│   │   ├── main.py                 # FastAPI 应用入口
│   │   ├── config.py               # Pydantic Settings 配置（含主备模型、PostgreSQL）
│   │   ├── db.py                   # PostgreSQL 18 + pgvector 连接池与 sessions / audit_logs CRUD
│   │   ├── hitl_store.py           # HITL 待审批工单存储（支持 approve/modify/reject 与待审列表）
│   │   ├── api/routes.py           # REST + SSE (/chat/stream) API 路由
│   │   ├── models/schemas.py       # 请求/响应/会话/Trace/Eval 数据模型
│   │   └── agents/
│   │       ├── supervisor.py       # 多跳 Supervisor StateGraph + 流式节点进度 + 规则兜底
│   │       ├── guardrails.py       # 5 层安全护栏
│   │       ├── tools.py            # 6 个医疗工具 + 权限审计执行器
│   │       ├── rag.py              # pgvector HNSW + GIN 混合检索 RAG（含来源与版本引用）
│   │       ├── checkpointer.py     # PostgresSaver / MemorySaver
│   │       ├── llm.py              # 主备 LLM 工厂（DeepSeek + Fallback Gateway）
│   │       ├── embeddings.py       # 向量模型工厂
│   │       ├── traces.py           # 持久化 audit_logs + 内存环形缓冲
│   │       └── eval.py             # 10 项评测集与三大金指标
│   ├── eval/run_eval.py            # CLI 评测脚本
│   ├── scripts/
│   │   ├── init_db.py              # 执行 sql/001_init_schema.sql 与 Checkpointer 初始化（支持 --with-seed）
│   │   └── seed_knowledge.py       # 导入 knowledge/medical_docs.json 到 pgvector（含向量生成）
│   ├── tests/test_guardrails.py    # 护栏与工具单元测试
│   ├── Dockerfile                  # Python 后端镜像
│   └── requirements.txt            # Python 依赖
├── frontend/                       # 纯前端工作台（无任何服务端业务代码）
│   ├── next.config.ts              # 将 /backend/* 反向代理至 API_PROXY_TARGET (默认 :8000)
│   ├── package.json
│   └── src/
│       ├── app/                    # layout.tsx, page.tsx（支持服务端会话列表同步）, globals.css
│       ├── components/             # ChatPanel（SSE 实时阶段展示）, HitlPanel, WorkbenchToolsModal 等
│       └── lib/                    # api.ts（含 postChatStream SSE 解析）, types.ts, utils.ts
├── docs/
│   ├── ARCHITECTURE.md             # 本文档
│   └── PRODUCTION_ROADMAP.md       # 生产级演进计划
├── knowledge/medical_docs.json     # 13 条双语临床/用药/医保/排班知识（含 source 与 version）
├── scripts/sandbox-dev.mjs         # 仅用于无 Python 环境的在线预览启动器
├── docker-compose.yml              # 后端服务编排
└── package.json                    # Workspace 根入口
```

---

## 三、前后端共享 API 契约

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/v1/health` | `GET` | 服务健康状态、版本、LangSmith 开关与 LLM 配置状态 |
| `/api/v1/health/detail` | `GET` | Checkpointer 后端、PostgreSQL/pgvector 状态、备用模型状态、RAG 文档数与 Trace 数 |
| `/api/v1/chat` | `POST` | 同步对话入口（支持 `session_id` 多轮记忆与 `force_agent` 强制专家） |
| `/api/v1/chat/stream` | `POST` | SSE 流式对话入口（实时推送 `stage`、`tool_call`、`final`、`done` 事件） |
| `/api/v1/hitl/pending` | `GET` | 查询待医生审批的 HITL 工单列表 |
| `/api/v1/hitl/decide` | `POST` | 医生审批决策（`action: approve \| modify \| reject`） |
| `/api/v1/sessions` | `GET` | 获取持久化会话索引列表（按 `updated_at` 倒序） |
| `/api/v1/sessions/:sessionId` | `GET` | 拉取 LangGraph Checkpointer 会话历史 |
| `/api/v1/traces` | `GET` | 获取近期执行 Audit Trace 链路与 Supervisor Mermaid 架构图 |
| `/api/v1/eval` | `GET` / `POST` | 运行 10 项内置评测并返回三大金指标报告 |
