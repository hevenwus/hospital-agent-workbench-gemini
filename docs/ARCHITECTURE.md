# 系统架构与模块说明

本项目严格遵循**前后端目录分离**设计：`backend/` 为 Python FastAPI + LangGraph 后端，强化全链路能力；`frontend/` 为纯正的 Next.js 15 前端工作台。

---

## 一、生产级技术架构

```text
frontend/ (Next.js 15 · Port 3000)
   │  /backend/api/v1/*  ──(API_PROXY_TARGET 反向代理)──▶
   ▼
backend/ (Python 3.11+ · FastAPI + Uvicorn · Port 8000)
   │
   ├── 5 层安全护栏（app/agents/guardrails.py）
   ├── LangGraph Supervisor 状态机（app/agents/supervisor.py）
   │      ├── 分诊专家 (search_symptom_guide / medical_knowledge_search)
   │      ├── 预约专家 (query_appointment_slots / get_doctor_schedule)
   │      ├── 保险专家 (check_insurance_coverage)
   │      └── 药品安全专家 (check_drug_interaction)
   ├── 医疗知识库 RAG（app/agents/rag.py：pgvector + 双语同义词关键词检索）
   ├── 会话记忆与 HITL 审批（PostgresSaver / MemorySaver + hitl_store.py）
   ├── Trace 观测与 Mermaid 图（app/agents/traces.py）
   └── Day 7 Eval 自动化评测（app/agents/eval.py & eval/run_eval.py）
```

---

## 二、仓库目录结构

```text
.
├── backend/                        # 增强版 Python 后端源码（可独立部署/Docker构建）
│   ├── app/
│   │   ├── main.py                 # FastAPI 应用入口
│   │   ├── config.py               # Pydantic Settings 配置
│   │   ├── db.py                   # PostgreSQL + pgvector 连接池与建表
│   │   ├── hitl_store.py           # HITL 待审批工单存储（支持 approve/modify/reject）
│   │   ├── api/routes.py           # 7 个 REST API 路由
│   │   ├── models/schemas.py       # 请求/响应/Trace/Eval 数据模型
│   │   └── agents/
│   │       ├── supervisor.py       # 多跳 Supervisor StateGraph + 多轮记忆 + 规则兜底
│   │       ├── guardrails.py       # 5 层安全护栏
│   │       ├── tools.py            # 6 个医疗工具 + 权限审计执行器
│   │       ├── rag.py              # pgvector + 关键词同义词 RAG
│   │       ├── checkpointer.py     # PostgresSaver / MemorySaver
│   │       ├── llm.py              # DeepSeek 模型工厂
│   │       ├── embeddings.py       # 向量模型工厂
│   │       ├── traces.py           # 执行 Trace 缓存
│   │       └── eval.py             # 10 项评测集与三大金指标
│   ├── eval/run_eval.py            # CLI 评测脚本
│   ├── scripts/
│   │   ├── init_db.py              # 初始化数据库表结构
│   │   └── seed_knowledge.py       # 导入 knowledge/medical_docs.json 到 pgvector
│   ├── tests/test_guardrails.py    # 护栏与工具单元测试
│   ├── Dockerfile                  # Python 后端镜像
│   └── requirements.txt            # Python 依赖
├── frontend/                       # 纯前端工作台（无任何服务端业务代码）
│   ├── next.config.ts              # 将 /backend/* 反向代理至 API_PROXY_TARGET (默认 :8000)
│   ├── package.json
│   └── src/
│       ├── app/                    # layout.tsx, page.tsx, globals.css
│       ├── components/             # ChatPanel, HitlPanel, WorkbenchToolsModal 等
│       └── lib/                    # api.ts, types.ts, utils.ts
├── docs/
│   ├── ARCHITECTURE.md             # 本文档
│   └── PRODUCTION_ROADMAP.md       # 生产级演进计划
├── knowledge/medical_docs.json     # 13 条双语临床/用药/医保/排班知识
├── scripts/sandbox-dev.mjs         # 仅用于无 Python 环境的在线预览启动器
├── docker-compose.yml              # 后端服务编排
└── package.json                    # Workspace 根入口
```

---

## 三、前后端共享 API 契约

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/v1/health` | `GET` | 服务健康状态、版本、LangSmith 开关与 LLM 配置状态 |
| `/api/v1/health/detail` | `GET` | Checkpointer 后端、PostgreSQL/pgvector 状态、RAG 文档数与 Trace 数 |
| `/api/v1/chat` | `POST` | 对话入口（支持 `session_id` 多轮记忆与 `force_agent` 强制专家） |
| `/api/v1/hitl/decide` | `POST` | 医生审批决策（`action: approve \| modify \| reject`） |
| `/api/v1/sessions/:sessionId` | `GET` | 拉取 LangGraph Checkpointer 会话历史 |
| `/api/v1/traces` | `GET` | 获取近期执行 Trace 链路与 Supervisor Mermaid 架构图 |
| `/api/v1/eval` | `GET` / `POST` | 运行 10 项内置评测并返回三大金指标报告 |
