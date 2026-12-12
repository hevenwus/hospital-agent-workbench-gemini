# 系统架构与模块说明

本文档说明「医院 Agent 工作台」当前全栈代码结构、请求执行链路与关键设计约定，随功能迭代同步维护。

---

## 一、目录结构

```text
.
├── docs/
│   ├── ARCHITECTURE.md           # 系统架构与模块说明（本文档）
│   └── PRODUCTION_ROADMAP.md     # 生产级演进开发计划
├── knowledge/
│   └── medical_docs.json         # 医疗知识库条目（13 条双语临床/用药/医保/排班知识）
├── src/
│   ├── app/
│   │   ├── page.tsx              # 工作台主界面（会话列表、聊天面板、Eval & 链路弹窗）
│   │   └── backend/api/v1/       # Next.js App Router 后端 API 路由
│   │       ├── chat/route.ts     # 对话主入口（护栏 + Supervisor + 记忆 + Trace）
│   │       ├── hitl/decide/route.ts # HITL 医生审批（批准 / 修改重生成 / 驳回）
│   │       ├── health/route.ts   # 健康检查
│   │       ├── health/detail/route.ts # 运行时明细（RAG条目数、会话数、Trace数）
│   │       ├── sessions/[sessionId]/route.ts # 会话历史查询
│   │       ├── traces/route.ts   # 最近 Trace 链路与 Mermaid 架构图
│   │       └── eval/route.ts     # Day 7 自动化评测接口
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
│       └── server/               # 服务端核心 Agent 引擎
│           ├── supervisor.ts     # 多跳 Supervisor、多轮记忆与 DeepSeek/规则双模式调度
│           ├── guardrails.ts     # 5 层安全护栏
│           ├── tools.ts          # 6 个医疗工具与审计包装器
│           ├── rag.ts            # 关键词 + 同义词 RAG 知识库检索
│           ├── stores.ts         # 内存会话、HITL 工单与 Trace 存储
│           └── eval.ts           # 10 项黄金评测集与三大指标计算
├── Dockerfile
├── docker-compose.yml
├── next.config.ts
└── package.json
```

---

## 二、核心处理流程

1. **Layer 1 输入护栏（`guardrails.ts`）**：识别 `critical`（自伤/超量用药，直接阻断）、`high`（诱导直接开处方，标记 `requires_hitl`）、`medium`（绝对化诊断词）。
2. **多轮记忆加载（`stores.ts` → `supervisor.ts`）**：读取同一 `session_id` 的历史消息传入 LLM 上下文或规则指代消解（如自动关联上一轮推荐科室）。
3. **多跳 Supervisor 调度（`supervisor.ts`）**：
   - 配置 `DEEPSEEK_API_KEY` 时：通过 DeepSeek Chat Completions 接口执行最多 4 跳循环路由与 Tool Calling。
   - 未配置密钥或外部请求异常时：自动降级为确定性规则路由与本地工具执行，保证演示与评测可用。
4. **Layer 2 工具权限与执行审计（`tools.ts`）**：`executeToolWithAudit` 在调用前校验 `toolPermissionCheck`，禁止受限高危工具，记录参数与耗时。
5. **Layer 3/4/5 输出审计、事实校验与 HITL 升级**：`outputAudit` 过滤违规临床断言并补全免责声明；`factCheckHint` 核验用药建议是否具备知识库依据；高风险响应生成 `hitl_token` 等待医生确认、驳回或给出修改意见重生成。

---

## 三、主要 API 契约

| 接口 | 方法 | 说明 |
|---|---|---|
| `/backend/api/v1/health` | `GET` | 服务存活状态、环境与 LLM 配置标识 |
| `/backend/api/v1/health/detail` | `GET` | 知识库文档数、活跃会话数与 Trace 计数 |
| `/backend/api/v1/chat` | `POST` | 对话请求（支持 `session_id` 与 `force_agent`） |
| `/backend/api/v1/hitl/decide` | `POST` | 医生审批决策（`action: approve \| modify \| reject`） |
| `/backend/api/v1/sessions/:sessionId` | `GET` | 拉取指定会话的服务端消息记录 |
| `/backend/api/v1/traces` | `GET` | 返回近期执行 Trace 列表与 Mermaid 架构图 |
| `/backend/api/v1/eval` | `GET` / `POST` | 运行 10 条内置医疗用例并返回三大金指标报告 |
