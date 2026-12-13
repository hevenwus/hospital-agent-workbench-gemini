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
   ├── JWT + RBAC 鉴权（app/auth.py：patient/doctor 角色隔离，HITL 接口强制 401/403）
   ├── PII 脱敏中间件（app/agents/pii.py：外发 LLM 与审计库零明文隐私）
   ├── 5 层安全护栏（app/agents/guardrails.py：注入拦截 / 动态工具裁剪 / Guard LLM / RAG核验 / 不可篡改审计）
   ├── LangGraph Supervisor 协同状态机（app/agents/supervisor.py：triage→appointment→drug→insurance + Handoff 共享上下文）
   │      ├── 分诊专家 (search_symptom_guide / medical_knowledge_search)
   │      ├── 预约专家 (query_appointment_slots / get_doctor_schedule / book_appointment_slot)
   │      ├── 药品安全专家 (check_drug_interaction)
   │      └── 保险专家 (check_insurance_coverage)
   ├── 弹性 HIS / 药典客户端（app/agents/his_client.py：tenacity 3次重试 + 3s超时 + 幂等防重）
   ├── 医疗知识库 Hybrid RAG（app/agents/rag.py：pgvector HNSW + PostgreSQL GIN 融合，含 source/version）
   ├── 主备模型网关（app/agents/llm.py：DeepSeek 主链路 + FALLBACK_LLM_* 自动降级）
   ├── PostgreSQL 18 持久化（sql/001 + 003 + 004：PostgresSaver + hitl_pending + staff_credentials + 不可篡改 audit_logs）
   └── 可观测指标与 Eval 评测（app/agents/observability.py & eval.py）
```

---

## 二、仓库目录结构

```text
.
├── sql/                            # PostgreSQL 18 + pgvector 数据库初始化 SQL 脚本
│   ├── 001_init_schema.sql         # 启用 vector 扩展并创建 hitl_pending / staff_credentials / medical_docs / chat_sessions / audit_logs
│   ├── 002_seed_medical_docs.sql   # 13 条临床知识幂等导入（含 source、version）
│   ├── 003_phase2_auth_his.sql     # Phase 2 增量迁移（hitl_pending SLA/tool_calls 字段 + staff_credentials 表）
│   ├── 004_phase3_compliance.sql   # Phase 3 增量迁移（PII/Handoff/护栏字段 + audit_logs 不可篡改触发器）
│   └── README.md                   # psql 与 Python 脚本初始化说明
├── backend/                        # 增强版 Python 后端源码（可独立部署/Docker构建）
│   ├── app/
│   │   ├── main.py                 # FastAPI 应用入口（含收敛后的 CORS 白名单配置）
│   │   ├── auth.py                 # scrypt 口令校验 + HS256 JWT + require_doctor_role RBAC 依赖
│   │   ├── config.py               # Pydantic Settings 配置（含 HIS、主备模型、Auth、PostgreSQL）
│   │   ├── db.py                   # PostgreSQL 18 + pgvector 连接池与 sessions / staff_credentials / audit_logs CRUD
│   │   ├── hitl_store.py           # HITL 待审批工单存储（支持 SLA 倒计时/超时计算、工具证据与历史留痕）
│   │   ├── api/routes.py           # REST + Auth + 受保护 HITL + Metrics + SSE (/chat/stream) API 路由
│   │   ├── models/schemas.py       # 请求/响应/鉴权/SLA 队列/Metrics/Trace/Eval 数据模型
│   │   └── agents/
│   │       ├── supervisor.py       # 多跳 Supervisor StateGraph + 跨 Agent Handoff 上下文 + 防循环保护
│   │       ├── pii.py              # PII 敏感信息脱敏中间件（身份证/手机/病历号/邮箱/姓名）
│   │       ├── guardrails.py       # 5 层安全护栏（含注入防御、动态工具裁剪、Guard LLM 复核与 RAG 校验）
│   │       ├── his_client.py       # HIS / 药典弹性客户端（tenacity 重试 + 3s 超时 + 幂等）
│   │       ├── tools.py            # 7 个 Pydantic v2 医疗工具 + ToolException 降级审计执行器
│   │       ├── rag.py              # pgvector HNSW + GIN 混合检索 RAG（含来源与版本引用）
│   │       ├── checkpointer.py     # PostgresSaver / MemorySaver
│   │       ├── llm.py              # 主备 LLM 工厂（DeepSeek + Fallback Gateway）
│   │       ├── embeddings.py       # 向量模型工厂
│   │       ├── traces.py           # PII 脱敏持久化 audit_logs + 内存环形缓冲
│   │       ├── observability.py    # 延迟分位（P50/P95）、拦截数与专家协同统计聚合器
│   │       └── eval.py             # 10 项评测集与三大金指标
│   ├── eval/run_eval.py            # CLI 评测脚本
│   ├── scripts/
│   │   ├── init_db.py              # 执行 sql/001 + 003 + 004 与 Checkpointer 初始化（支持 --with-seed）
│   │   └── seed_knowledge.py       # 导入 knowledge/medical_docs.json 到 pgvector（含向量生成）
│   ├── tests/
│   │   ├── test_guardrails.py            # 护栏、PII 脱敏、多 Agent Handoff、HIS 与 RBAC 单元测试
│   │   └── test_multi_agent_workflow.py  # 分诊→预约→药品安全端到端集成测试（支持 pytest 与独立运行）
│   ├── Dockerfile                  # Python 后端镜像
│   └── requirements.txt            # Python 依赖
├── frontend/                       # 纯前端工作台（无任何服务端业务代码）
│   ├── next.config.ts              # 将 /backend/* 反向代理至 API_PROXY_TARGET (默认 :8000)
│   ├── package.json
│   └── src/
│       ├── app/                    # layout.tsx（挂载 AuthProvider）, page.tsx（患者台）, doctor/page.tsx（独立医生审方台）
│       ├── contexts/AuthContext.tsx # 仅在 React 内存中持有 Bearer Token（绝不落盘浏览器存储）
│       ├── components/             # ChatPanel, HitlPanel, DoctorWorkbench, DoctorDutyBoard（值班排班看板）, WorkbenchToolsModal（实时轨迹、Recharts 统计图表与 JSON 导出）
│       └── lib/                    # api.ts（含 Auth 头与 SSE 解析）, types.ts, utils.ts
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
| `/api/v1/auth/status` | `GET` | 查询医生审方口令是否已配置或需要首次启动声明 |
| `/api/v1/auth/doctor/claim` | `POST` | 首次启动一次性声明并设置医生审方口令（仅未配置时有效，已配置返回 `409`） |
| `/api/v1/auth/doctor/login` | `POST` | 医生工号 + 口令登录换取 Bearer Token（`role=doctor`） |
| `/api/v1/auth/patient/session` | `POST` | 签发患者会话 Bearer Token（`role=patient`，无权操作审方接口） |
| `/api/v1/auth/me` | `GET` | 获取当前登录主体信息与角色 |
| `/api/v1/chat` | `POST` | 同步对话入口（支持 `session_id` 多轮记忆与 `force_agent` 强制专家） |
| `/api/v1/chat/stream` | `POST` | SSE 流式对话入口（实时推送 `stage`、`tool_call`、`final`、`done` 事件） |
| `/api/v1/hitl/pending` | `GET` | **需医生权限（401/403）**：查询待审 HITL 工单队列（含 SLA 倒计时与超时告警） |
| `/api/v1/hitl/history` | `GET` | **需医生权限（401/403）**：查询已完成审方处置的 HITL 历史留痕 |
| `/api/v1/hitl/session/:sessionId` | `GET` | **需医生权限（401/403）**：按 `thread_id` 查询完整对话历史以供审方核查 |
| `/api/v1/hitl/decide` | `POST` | **需医生权限（401/403）**：医生审批决策（`action: approve \| modify \| reject`，工号由令牌自动签注） |
| `/api/v1/sessions` | `GET` | 获取持久化会话索引列表（按 `updated_at` 倒序） |
| `/api/v1/sessions/:sessionId` | `GET` | 拉取 LangGraph Checkpointer 会话历史 |
| `/api/v1/traces` | `GET` | 获取近期执行 Audit Trace 链路（支持 `?limit=50`，含逐节点 I/O、`state_diff`、`routing_reason`、`handoff_summary`）与 Mermaid 架构图 |
| `/api/v1/traces/export` | `GET` | 一键导出全量或按条件筛选的脱敏运行日志、多 Agent 链路轨迹与聚合统计 JSON 报告（`Content-Disposition: attachment`） |
| `/api/v1/metrics` | `GET` | 获取监控聚合指标（整体成功率、各 Agent 成功率/平均与 P95 耗时、P50/P95 延迟、PII 脱敏数、拦截统计与工具报错率） |
| `/api/v1/eval` | `GET` / `POST` | 运行 10 项内置评测并返回三大金指标报告 |
| `/api/v1/doctors/schedules` | `GET` | 查询实时医生值班与会诊排班看板（支持 `?department=&status=` 过滤，辅助分诊推荐） |
| `/api/v1/doctors/:doctorId/status` | `PATCH` | **需医生权限（401/403）**：切换医生实时在岗/会诊/排班状态与诊室信息 |

