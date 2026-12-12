# 系统架构与模块说明

本文档说明「医院 Agent 工作台」的**生产目标架构（Python Agent 后端 + Next.js 前端）**以及当前**沙箱运行环境结构**，随代码与方案演进同步维护。

---

## 一、生产级技术路线架构

生产环境采用 **前后端分离** 架构，后端以 **Python 生态 Agent 框架**为核心：

```text
Next.js 15 前端工作台 (Port 3000)
   │  /backend/api/v1/*  ──(API_PROXY_TARGET 反向代理)──▶
   ▼
Python FastAPI 服务 (Port 8000 · Uvicorn)
   │
   ├── 5 层安全护栏（输入风控 / 工具权限 / 独立输出审计 / RAG 事实核验 / HITL 升级）
   ├── LangGraph Supervisor 状态机（StateGraph + 条件边 + interrupt/Command）
   │      ├── 分诊专家 Agent (LangChain + 症状指南工具)
   │      ├── 预约专家 Agent (LangChain + 号源/医生排班工具)
   │      ├── 保险专家 Agent (LangChain + 医保政策工具)
   │      └── 药品安全专家 Agent (LangChain + 药品相互作用工具)
   ├── Deep Agents 扩展层（复杂多阶段会诊资料整理与上下文压缩）
   ├── PostgreSQL 18 + pgvector（PostgresSaver 状态持久化 / 混合 RAG / hitl_pending / 审计日志）
   └── LangSmith（全链路 Trace 观测 + 自动化 Eval 评估）
```

### 前端与后端对接机制

`next.config.ts` 内置了条件反向代理：
- 当配置环境变量 `API_PROXY_TARGET=http://127.0.0.1:8000`（生产或本地联合部署）时，前端发往 `/backend/api/v1/*` 的所有请求会自动转发至 Python FastAPI 后端。
- 当未配置 `API_PROXY_TARGET`（例如当前仅提供 Node.js 22 运行时的在线预览沙箱）时，请求由 Next.js App Router（`src/app/backend/api/v1/*`）内置的等效 TypeScript 适配器接管，保持完全一致的 HTTP API 契约与界面体验。

---

## 二、当前工作区目录结构

```text
.
├── docs/
│   ├── ARCHITECTURE.md           # 系统架构与模块说明（本文档）
│   └── PRODUCTION_ROADMAP.md     # Python 技术路线的生产级开发计划
├── knowledge/
│   └── medical_docs.json         # 医疗知识库条目（13 条双语临床/用药/医保/排班知识）
├── src/
│   ├── app/
│   │   ├── page.tsx              # 工作台主界面（会话列表、聊天面板、Eval & 链路弹窗）
│   │   └── backend/api/v1/       # 沙箱运行时 API 适配器（契约与 FastAPI 路由完全对齐）
│   ├── components/
│   │   ├── ChatPanel.tsx         # 对话输入、推荐语、强制路由选择器
│   │   ├── MessageBubble.tsx     # 消息气泡、工具审计展开、风险与路径展示
│   │   ├── HitlPanel.tsx         # 医生审批面板（批准 / 修改重生成 / 驳回）
│   │   ├── WorkbenchToolsModal.tsx # Eval 评测、Trace 追踪、Mermaid 架构图弹窗
│   │   ├── AgentPath.tsx         # Supervisor 调度路径徽章
│   │   ├── RiskBadge.tsx         # 风险等级徽章
│   │   ├── HealthStatus.tsx      # 后端健康状态轮询指示
│   │   └── SessionSidebar.tsx    # 会话侧边栏
│   └── lib/
│       ├── api.ts                # 前端 API 客户端
│       ├── types.ts              # 前后端共享 TypeScript 类型契约
│       ├── utils.ts              # 通用工具函数与 Agent 中文映射
│       └── server/               # 当前沙箱内等效实现（supervisor / guardrails / tools / rag / eval）
├── Dockerfile                    # Python 3.11+ FastAPI 生产镜像模板
├── docker-compose.yml            # 容器编排配置
├── next.config.ts                # 含 API_PROXY_TARGET 代理配置
└── package.json
```

---

## 三、前后端共享 API 契约（FastAPI & 前端对齐）

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/v1/health` | `GET` | 服务存活状态、环境、LangSmith 追踪与模型配置状态 |
| `/api/v1/health/detail` | `GET` | Checkpointer 后端、PostgreSQL/pgvector 状态、知识库条目数与会话统计 |
| `/api/v1/chat` | `POST` | 对话主入口（支持 `session_id` 短期记忆与 `force_agent` 强制路由） |
| `/api/v1/hitl/decide` | `POST` | 医生 HITL 审批决策（支持 `approve` / `modify` / `reject`） |
| `/api/v1/sessions/:sessionId` | `GET` | 从 Checkpointer / 会话存储拉取指定会话历史 |
| `/api/v1/traces` | `GET` | 返回近期执行 Trace 链路与 Supervisor Mermaid 架构图 |
| `/api/v1/eval` | `GET` / `POST` | 运行内置医疗评测集并返回三大金指标报告 |
