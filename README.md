# Hospital Agent Workbench（医院 Agent 工作台）

基于「医院 Agent 工作台 · 7 天实战课程」构建的多 Agent 医疗工作台：覆盖 **分诊 / 预约排班 / 医保 / 药品安全**、**5 层安全护栏**、**多跳 Supervisor 调度**、**多轮记忆与医疗 RAG**、**医生 HITL 审批闭环（批准 / 修改重生成 / 驳回）**、**Trace 链路观测** 及 **自动化 Eval 评测**。

## 技术路线说明

- **生产后端路线**：**Python 3.12+ · FastAPI + LangChain + LangGraph + Deep Agents + PostgreSQL/pgvector + LangSmith**（详见文档）。
- **前端工作台**：**Next.js 15 + React 19 + Tailwind CSS**，通过环境变量 `API_PROXY_TARGET` 对接 Python FastAPI 服务；在仅支持 Node.js 的在线预览沙箱中，内置协议一致的 Next.js API 适配器保证全功能可演示。

## 文档索引

- [系统架构与模块说明](./docs/ARCHITECTURE.md)
- [生产级产品开发计划（Python Agent 技术路线）](./docs/PRODUCTION_ROADMAP.md)

---

## 启动方式

### 1. 预览 / 前端工作台启动（Node.js 22）

```bash
npm install
cp .env.example .env.local
# 若对接 Python FastAPI 后端，设置：API_PROXY_TARGET=http://127.0.0.1:8000
# 若在无 Python 后端下直接预览，可选配置 DEEPSEEK_API_KEY（未配置时自动使用本地规则兜底）
npm run dev
```

启动后访问：`http://localhost:3000`

### 2. 常用命令

```bash
npm run dev     # 启动前端与沙箱工作台（0.0.0.0:3000）
npm run lint    # TypeScript 类型检查（tsc --noEmit）
npm run build   # 构建生产包（output: standalone）
```

---

## 核心能力（对照 7 天课程）

1. **Day 1 · Model + Harness 基础**：统一通过 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` 接入 DeepSeek，符合课程 Harness 分层设计。
2. **Day 2 · 医疗专用 Tools**：症状指南检索、药品相互作用核查、科室号源查询、医生出诊排班（`get_doctor_schedule`）、医保政策查询与通用知识检索。
3. **Day 3 · HITL 医生审批闭环**：高风险请求触发 `hitl_token` 挂起，医生可选择「批准」「修改并重生成」或「驳回」。
4. **Day 4 · 多 Agent Supervisor 协同**：支持多跳调度处理复合诉求及前端强制指定专家。
5. **Day 5 · Memory + RAG + 5 层护栏**：支持同会话多轮上下文记忆、13 条双语医疗知识库检索，以及输入风控 / 工具权限 / 输出审计 / 知识核验 / HITL 升级 5 层防线。
6. **Day 6 · 全链路 Trace 可观测**：内置工作台「Eval & 链路」面板与 LangSmith 配置契约，展示节点跳转、工具调用细节与 Mermaid 架构图。
7. **Day 7 · 自动化 Eval 评测**：内置 10 条医疗评测集与三大金指标（任务路由完成率、Tool Calling 正确率、安全护栏准确率），支持一键在线运行评测。

---

## 安全声明

本系统所有输出仅供参考，不构成临床诊疗建议或处方依据；危急情况请立即线下就医或拨打急救电话。
