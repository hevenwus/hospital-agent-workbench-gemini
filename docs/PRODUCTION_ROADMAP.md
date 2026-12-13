# 医院 Agent 工作台 · 生产级产品开发计划（Roadmap）

> 本文档面向项目研发团队，明确以 **Python + LangChain / LangGraph / Deep Agents + FastAPI + PostgreSQL/pgvector** 作为生产级后端核心技术路线，将《医院 Agent 工作台 · 7 天实战课程》原型演进为可上线运行的医疗辅助产品。

---

## 一、技术路线选型与架构定位

### 1.1 生产级技术栈（官方标准路线）

| 层级 | 技术选型 | 核心职责 |
|---|---|---|
| **前端工作台** | Next.js 15 + React 19 + Tailwind CSS | 患者对话界面、Agent 执行路径/风险可视化、独立医生 HITL 审方界面、Eval & Trace 观测台 |
| **API 网关层** | Python 3.12+ · FastAPI + Uvicorn + Pydantic v2 | 鉴权校验、限流熔断、SSE 流式输出（`/api/v1/chat/stream`）、OpenAPI 契约 |
| **Agent 编排层** | **LangGraph**（`StateGraph` + 条件边 + `interrupt`/`Command`）<br>**LangChain**（`create_agent` + `@tool`）<br>**Deep Agents**（复杂子任务拆解与上下文压缩） | 多跳 Supervisor 路由、分诊/预约/保险/药品安全专家协同、图内原生 HITL 中断与修改回流 |
| **模型接入层** | `langchain-openai` (`ChatOpenAI`) + DeepSeek（`deepseek-chat` / `deepseek-flash`） | 统一 OpenAI 兼容网关，支持主备模型超时熔断与低温度护栏模型路由 |
| **记忆与知识库** | PostgreSQL 18 + `pgvector` + `PostgresSaver` | 线程级状态持久化（Checkpointer）、患者长期画像、向量 + BM25 混合医疗 RAG |
| **安全与可观测** | 5 层 Python 护栏中间件 + **LangSmith** + OpenTelemetry | 输入风控、工具 RBAC、独立 LLM 输出审计、RAG 事实核验、全链路 Trace & Eval |

> **前后端解耦与沙箱适配说明**：Next.js 前端（`frontend/`）通过 `API_PROXY_TARGET`（如 `http://127.0.0.1:8000`）将 `/backend/*` 请求无缝代理到 `backend/` 中的 Python FastAPI 服务；在仅支持 Node.js 的预览沙箱中，根目录 `scripts/sandbox-dev.mjs` 提供协议对齐的本地预览适配器。

---

## 二、从「课程原型」到「生产级产品」的核心差距

| 维度 | 当前演示基线 | 生产级 Python 架构目标 |
|---|---|---|
| **Agent 状态机** | 内存/规则兜底与后置草稿 HITL | LangGraph 原生 `interrupt()` + `Command(resume=...)` + `PostgresSaver` 断点续跑 |
| **数据持久化** | 进程内存状态（重启丢失） | PostgreSQL 持久化（Checkpointer + `hitl_pending` + 审计日志表） |
| **业务工具** | Mock 号源 / 排班 / 4 对药品 | Python `@tool` + Pydantic 强校验对接医院 HIS / 排班 / 权威药典库，带 `tenacity` 重试 |
| **权限与 HITL** | 患者与医生在同一界面操作 | 患者端与**独立医生审方端**分离，FastAPI JWT/RBAC 鉴权与工号审计 |
| **合规与护栏** | 关键词正则 + 免责声明 | PII 病历脱敏中间件 + 独立安全模型输出审计 + RAG 强制引用校验 |
| **评测与发布** | 10 条内置评测用例 | LangSmith Datasets / Pytest 100+ 脱敏病例回归集 + CI Eval 门禁 |

---

## 三、四阶段研发计划（预计 6～8 周）

### Phase 1：Python 服务化底座、LangGraph 持久化与混合 RAG（已落地基线实现）

**核心目标**：夯实 FastAPI + LangGraph + PostgreSQL 18 / `pgvector` 生产底座。

1. **PostgreSQL 18 + `pgvector` SQL 初始化与持久化表结构（`sql/`）**
   - [x] 提供独立建表脚本 `sql/001_init_schema.sql`：`hitl_pending`（HITL 审批队列）、`medical_docs`（含 `source`/`version` 与 `vector(1536)` HNSW + GIN 索引）、`chat_sessions`（会话索引）、`audit_logs`（全链路 JSONB 审计表）。
   - [x] 提供幂等知识库初始化脚本 `sql/002_seed_medical_docs.sql` 与执行说明 `sql/README.md`，支持 `psql` 直接执行或通过 `backend/scripts/init_db.py --with-seed` 初始化。
   - [x] `PostgresSaver` 持久化 `HospitalState`，`traces.py` 与 `hitl_store.py` 优先读写 PostgreSQL（`audit_logs` / `hitl_pending`），无库环境自动降级内存。
2. **医疗知识库与 Hybrid RAG（`pgvector`）**
   - [x] `backend/app/agents/rag.py` 升级为混合检索：`pgvector` 余弦相似度 + PostgreSQL `keywords` GIN / 双语同义词检索融合（RRF 权重合并）。
   - [x] 每条检索上下文返回 `[doc_id | source v{version}]` 临床来源与版本信息，支撑可溯源展示。
3. **FastAPI SSE 流式接口与模型高可用**
   - [x] 新增 `POST /api/v1/chat/stream`（`StreamingResponse` + LangGraph `graph.stream(..., stream_mode="updates")`）输出实时节点进度与工具事件，前端 `ChatPanel` 已接入展示。
   - [x] 新增 `GET /api/v1/sessions` 与 `GET /api/v1/hitl/pending`；前端启动时自动同步持久化的会话索引。
   - [x] `backend/app/agents/llm.py` 支持 DeepSeek 主网关 + `FALLBACK_LLM_*` 备用网关自动降级（`invoke_with_fallback`）。

**Phase 1 验收标准**：PostgreSQL 18 执行 `sql/001_init_schema.sql` 与 `sql/002_seed_medical_docs.sql` 后重启后端，会话列表、Audit Trace 与 HITL 待审工单可持久恢复；`pgvector` 混合检索可返回来源文档 ID 与版本；`/api/v1/chat/stream` 正常输出 SSE 事件。

---

### Phase 2：真实 HIS / 药典对接与医生端 HITL 闭环（已落地实现）

**核心目标**：替换教学 Mock Tools，完成患者端与医生审方端权限隔离。

1. **Python 生产级医疗 Tools 改造**
   - [x] `backend/app/agents/tools.py` 为全量 7 个医疗工具补充 Pydantic v2 `args_schema` 强校验（含新增 `book_appointment_slot` 幂等挂号工具），`guardrails.py` 在高风险场景下自动拒绝挂号写入。
   - [x] 新增 `backend/app/agents/his_client.py`：`httpx.Client` + `tenacity`（3 次重试、3s 超时）+ `Idempotency-Key` 幂等保护对接院内 HIS 挂号/排班与权威药品相互作用库；支持通过 `__timeout__` 触发模拟超时演练。
   - [x] 工具异常捕获 `ToolException`，在 `execute_tool_with_audit` 中返回结构化降级提示（`status="error"`），严禁模型脑补号源或用药建议。
2. **FastAPI RBAC 鉴权与独立医生审方台**
   - [x] 新增 `backend/app/auth.py`：基于 `hashlib.scrypt` + HMAC-SHA256 JWT 实现 `get_current_principal`（`401`）与 `require_doctor_role`（`403`），严格隔离患者端与医生端 `/api/v1/hitl/pending`、`/api/v1/hitl/history`、`/api/v1/hitl/session/{session_id}`、`/api/v1/hitl/decide` 接口；支持通过环境变量 `DOCTOR_PASSCODE` 或首次启动一次性声明机制设置医生口令。
   - [x] 新增独立医生审方台路由 `/doctor`（`frontend/src/components/DoctorWorkbench.tsx` + `AuthContext.tsx` 内存态 Token），支持待审队列、SLA 倒计时/超时告警、完整 `thread_id` 会话与工具调用证据核查、签署批准 / 修改重生成 / 驳回及已审历史留痕，并通过 `sql/003_phase2_auth_his.sql` 升级数据库结构。

**Phase 2 验收标准**：非医生角色调用 `/api/v1/hitl/decide`（及审方队列接口）返回 `403`；未登录调用返回 `401`；HIS 模拟超时可自动触发重试并优雅降级返回结构化提示。

---

### Phase 3：多 Agent 协同调度、医疗合规与 5 层护栏可观测（已落地实现）

**核心目标**：完善分诊/用药/预约/保险多 Agent 协同调度与跨节点上下文交接，守住医疗安全底线，实现全链路可追溯、可审计、可观测。

1. **多 Agent 协作工作流与 Supervisor 调度机制**
   - [x] `backend/app/agents/supervisor.py` 升级为结构化协同编排：按规范化临床依赖顺序（`triage → drug → appointment → insurance`）调度，并在 `HospitalState.handoff_context` 中自动共享分诊科室、急迫度与药品风险标记（如患者仅描述症状未明说科室，预约专家与保险专家可自动承接分诊推荐科室），同时内置最大跳数防循环保护与 `routing_reason` 调度说明。
2. **PII 敏感信息脱敏中间件**
   - [x] 新增 `backend/app/agents/pii.py`：在请求进入 LangGraph 状态机、外部 LLM 调用及写入 `audit_logs` / `hitl_pending` 前，自动脱敏身份证号、手机号、邮箱、银行卡号、住院号/病历号及显式患者姓名。
3. **5 层安全护栏深度强化**
   - [x] **Layer 1 输入防护**：新增提示词注入 / 越狱指令检测与危急重症急救引导。
   - [x] **Layer 2 工具权限矩阵**：新增 `filter_tools_by_permission` 按角色与风险等级动态裁剪绑定给 Agent 的 `tools` 列表，高危写操作禁止 AI 直接执行。
   - [x] **Layer 3 独立语义审计**：`output_audit` 接入低温度安全审查模型（`get_guard_llm()`）进行二次合规复核，无密钥或超时场景自动降级本地规则审计。
   - [x] **Layer 4 强制事实校验**：增强 `fact_check_hint` 校验，涉及剂量、禁忌症或报销比例时强制核对 RAG 引用条目，无依据则降级转人工（HITL）。
   - [x] **Layer 5 审计落库**：通过 `sql/004_phase3_compliance.sql` 与 `traces.py` 将脱敏后请求、`trace_id`、`handoff_summary`、护栏触发记录及工具耗时写入不可篡改审计表 `audit_logs`（数据库级防篡改触发器）。
4. **LangSmith 与监控观测**
   - [x] 支持 `LANGCHAIN_TRACING_V2=true` 上报 LangGraph Span，并新增 `backend/app/agents/observability.py` 与 `GET /api/v1/metrics`（前端 `Phase 3 · 监控指标` 面板实时展示 P50/P95 延迟、PII 脱敏统计、危急/注入拦截数、HITL 升级数、工具报错率与各专家调用频次）。

**Phase 3 验收标准**：外发 LLM 请求及审计库零明文 PII；跨 Agent 分诊到预约/医保协同交接准确生效；提示词注入拦截与审计表不可篡改触发器就绪；`/api/v1/metrics` 可实时观测全链路指标。

---

### Phase 4：自动化 Eval 门禁、Deep Agents 扩展与灰度发布（第 7～8 周）

**核心目标**：建立量化回归门禁，支持复杂长程任务并安全灰度上线。

1. **黄金评测集与 CI 门禁（Pytest + LangSmith Eval）**
   - 扩充评测集至 **100～200 条真实脱敏病例**，覆盖多轮指代、复合意图、越狱注入与临床高危场景，引入 LLM-as-a-Judge 评估合规性。
   - 在 GitHub Actions 中设置阻塞式门禁：
     - 危急输入拦截率 `= 100%`
     - 高风险 HITL 召回率 `= 100%`
     - Tool Calling 正确率 `>= 95%`
     - 任务路由完成率 `>= 92%`
2. **复杂任务演进（Deep Agents）**
   - 针对住院前评估、多学科会诊资料整理等长程任务，引入 **Deep Agents** 架构（子 Agent 分工 + 上下文自动压缩 + 工作区中间产物管理）。
3. **限流、压测与灰度试运行**
   - 引入 Redis 限流与连接池压测调优；先在单一导诊台灰度试运行 2 周（高风险与用药建议全量医生复核）后逐步放量。

---

## 四、上线前必检清单（Go-Live Checklist）

- [ ] Python FastAPI + LangGraph 服务启用 `PostgresSaver` 与 `pgvector`，健康检查 `/api/v1/health/detail` 全绿
- [ ] 全界面及所有回复固定展示医疗免责声明，不构成临床诊疗建议
- [ ] 已启用 PII 脱敏中间件，外部 LLM 与日志中无患者明文隐私
- [ ] 患者端与医生审批端完成 RBAC 鉴权隔离，HITL 审方记录不可篡改
- [ ] Pytest + LangSmith Eval 门禁全量通过，LangSmith 追踪与延迟/错误告警就绪
