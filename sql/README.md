# 数据库初始化脚本（PostgreSQL 18 + pgvector）

本目录存放用于生产/本地 **PostgreSQL 18 + `pgvector`** 数据库的幂等 SQL 初始化脚本。所有静态基础数据（医生排班、科室号源、药品相互作用、医保政策、患者电子病历、MDT 会诊记录、医疗知识库与评测集）均直接建表并保存在 PostgreSQL 中。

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
5. `005_patient_records_mdt.sql`（病历档案与 MDT 会诊表）：
   - 创建 `patient_records` 患者电子病历档案表与 `mdt_invitations` 多学科会诊邀请及纪要表
6. `006_his_and_seed_data.sql`（HIS 主数据与初始种子迁移）：
   - 创建 `his_doctor_schedules`、`his_department_slots`（含 `time_period` / `total_quota` / `booked_count` 挂号负载字段）、`his_drug_interactions`、`his_insurance_policies`、`his_appointments`、`eval_cases` 表
   - 幂等写入医生排班（6 名）、科室号源（13 条，含上下午/24小时号源容量与已挂数）、初始挂号记录（3 条）、药品相互作用（4 条）、医保报销政策（3 条）、初始患者病历（3 条）、MDT 会诊记录（2 条）与自动化评测集（10 条）

## 执行方式

### 方式一：使用 `psql` 直接执行

```bash
psql "$DATABASE_URL" -f sql/001_init_schema.sql
psql "$DATABASE_URL" -f sql/002_seed_medical_docs.sql
psql "$DATABASE_URL" -f sql/003_phase2_auth_his.sql
psql "$DATABASE_URL" -f sql/004_phase3_compliance.sql
psql "$DATABASE_URL" -f sql/005_patient_records_mdt.sql
psql "$DATABASE_URL" -f sql/006_his_and_seed_data.sql
```

### 方式二：通过 Python 脚本执行（推荐，可同时生成向量 Embedding 与 LangGraph Checkpoint 表）

```bash
cd backend
python scripts/init_db.py --with-seed
python scripts/seed_knowledge.py
```
