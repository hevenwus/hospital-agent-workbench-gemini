# 数据库初始化脚本（PostgreSQL 18 + pgvector）

本目录存放用于生产/本地 PostgreSQL 18 + `pgvector` 数据库的幂等 SQL 初始化脚本。

## 脚本说明

1. `001_init_schema.sql`：
   - 启用 `vector` 扩展
   - 创建核心业务表与索引：
     - `hitl_pending`：HITL 医生审批工单表（支持 `pending` / `approved` / `rejected` / `modified`）
     - `medical_docs`：医疗知识库表（含 `vector(1536)` HNSW 向量索引 + `keywords` GIN 索引 + `source` / `version` 溯源字段）
     - `chat_sessions`：持久化会话列表索引（配合 LangGraph `PostgresSaver` 使用）
     - `audit_logs`：全链路执行与 5 层护栏审计日志表
2. `002_seed_medical_docs.sql`：
   - 幂等导入 13 条标准医疗知识条目（含 `source` 与 `version`）
3. `003_phase2_auth_his.sql`（Phase 2 增量脚本）：
   - 为 `hitl_pending` 幂等新增 `sla_deadline`、`tool_calls`（JSONB）与 `updated_at`
   - 创建 `staff_credentials` 表用于安全存储医生审方口令 `scrypt` 哈希
4. `004_phase3_compliance.sql`（Phase 3 增量脚本）：
   - 为 `audit_logs` 新增 `pii_redacted_count`、`routing_reason`、`handoff_summary`、`prompt_injection_blocked`、`guard_llm_checked` 字段
   - 新增 `prevent_audit_log_mutation()` 触发器，确保 `audit_logs` 仅支持追加写入、禁止篡改或删除

## 执行方式

### 方式一：使用 `psql` 直接执行

```bash
psql "$DATABASE_URL" -f sql/001_init_schema.sql
psql "$DATABASE_URL" -f sql/002_seed_medical_docs.sql
psql "$DATABASE_URL" -f sql/003_phase2_auth_his.sql
psql "$DATABASE_URL" -f sql/004_phase3_compliance.sql
```

### 方式二：通过 Python 初始化脚本执行（推荐，可同时生成向量 Embedding 与 LangGraph Checkpoint 表）

```bash
cd backend
python scripts/init_db.py
python scripts/seed_knowledge.py
```
