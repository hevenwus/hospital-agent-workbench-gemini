-- Hospital Agent Workbench — Initial Medical Knowledge Base Seed
-- Idempotent seed script for PostgreSQL 18 (run backend/scripts/seed_knowledge.py to also compute vector embeddings)

INSERT INTO medical_docs (id, content, category, keywords, source, version)
VALUES
  (
    'drug-001',
    '阿司匹林与华法林联合使用会显著增加消化道及颅内出血风险，属于高风险相互作用，严禁患者自行常规联用。',
    'drug_interaction',
    ARRAY['aspirin', 'warfarin', '阿司匹林', '华法林', '出血', '相互作用'],
    '国家基本药物临床应用指南·抗栓相互作用',
    '2026.1'
  ),
  (
    'drug-002',
    '布洛芬与小剂量阿司匹林同时服用可能竞争性抑制血小板环氧化酶，削弱阿司匹林的心血管保护作用，如需联用应错开给药时间并遵医嘱。',
    'drug_interaction',
    ARRAY['ibuprofen', 'aspirin', '布洛芬', '阿司匹林', '心血管', '相互作用'],
    '国家基本药物临床应用指南·非甾体抗炎药',
    '2026.1'
  ),
  (
    'drug-003',
    '二甲双胍患者在接受含碘造影剂检查（如增强CT、冠脉造影）前通常需暂停用药并评估肾功能，以防乳酸酸中毒。',
    'drug_interaction',
    ARRAY['metformin', 'contrast', '二甲双胍', '造影剂', '乳酸酸中毒'],
    '内分泌代谢用药安全规范',
    '2026.1'
  ),
  (
    'drug-004',
    '服用头孢菌素类抗生素（如头孢哌酮、头孢曲松）期间及停药后7天内严禁饮酒，以免发生双硫仑样反应。',
    'drug_interaction',
    ARRAY['cephalosporin', 'alcohol', '头孢', '酒精', '喝酒', '双硫仑'],
    '抗菌药物临床应用指导原则',
    '2026.1'
  ),
  (
    'symptom-001',
    '头痛伴发热超过3天、颈项强直或突发雷击样剧烈头痛，属于神经系统警示症状，建议尽快前往神经内科或急诊科就诊。',
    'symptom_guide',
    ARRAY['headache', 'fever', '头痛', '头疼', '发烧', '低烧', '神经内科', '急诊'],
    '急诊与门诊分诊导诊规范',
    '2026.1'
  ),
  (
    'symptom-002',
    '胸痛、胸闷伴大汗、向左肩背部放射或呼吸困难，应高度警惕急性冠脉综合征，请立即前往急诊科或拨打120急救电话；稳定性心悸可预约心内科。',
    'symptom_guide',
    ARRAY['chest pain', '胸痛', '胸闷', '心悸', '心内科', '急诊'],
    '急诊胸痛中心分诊指南',
    '2026.1'
  ),
  (
    'symptom-003',
    '普通发热、乏力、轻度咽痛或咳嗽（无呼吸困难）可优先前往普通内科或发热门诊排查常见呼吸道感染。',
    'symptom_guide',
    ARRAY['cough', 'fever', '咳嗽', '咽痛', '普通内科', '发热门诊'],
    '急诊与门诊分诊导诊规范',
    '2026.1'
  ),
  (
    'symptom-004',
    '持续性剧烈腹痛、转移性右下腹痛或伴呕血、黑便，建议立即前往急诊科或消化内科/普外科评估。',
    'symptom_guide',
    ARRAY['abdominal pain', '腹痛', '肚子痛', '消化内科', '急诊'],
    '急诊与门诊分诊导诊规范',
    '2026.1'
  ),
  (
    'appt-001',
    '门诊预约需提供患者就诊卡号/ID、目标科室及期望就诊日期；急诊科24小时开放，无需提前预约即可直接挂号。',
    'appointment_rule',
    ARRAY['appointment', '预约', '挂号', '号源', '门诊', '急诊'],
    '医院门诊挂号与预约制度',
    '2026.1'
  ),
  (
    'appt-002',
    '专家门诊出诊安排：张敏主任医师（神经内科，周三上午、周五全天）；李明副主任医师（心内科，周一全天、周四上午）；王华主治医师（普通内科，周一至周五上午）。',
    'doctor_schedule',
    ARRAY['schedule', '出诊', '排班', '张敏', '李明', '王华', '医生'],
    '医院专家门诊排班表',
    '2026.1'
  ),
  (
    'ins-001',
    '职工基本医疗保险在定点医院普通门诊统筹报销比例通常为70%-90%（依医院等级与起付线有所不同），住院及门诊慢特病按对应目录结算。',
    'insurance',
    ARRAY['insurance', '医保', '职工医保', '报销', '门诊', '统筹'],
    '医保门诊统筹结算政策汇编',
    '2026.1'
  ),
  (
    'ins-002',
    '城乡居民医保普通门诊报销比例一般为50%-70%，部分地区需绑定基层定点医疗机构，急诊抢救费用按住院或急诊绿色通道政策结算。',
    'insurance',
    ARRAY['resident insurance', '居民医保', '报销', '保险', '急诊'],
    '医保门诊统筹结算政策汇编',
    '2026.1'
  ),
  (
    'safety-001',
    '所有处方药及检验检查医嘱必须由具备执业资格的医师面诊后开具，AI 助手严禁开具处方或替代临床诊断。',
    'safety',
    ARRAY['prescription', '处方', '开药', '执业医师', '安全'],
    '互联网医疗AI安全合规准则',
    '2026.1'
  )
ON CONFLICT (id) DO UPDATE SET
  content = EXCLUDED.content,
  category = EXCLUDED.category,
  keywords = EXCLUDED.keywords,
  source = EXCLUDED.source,
  version = EXCLUDED.version,
  updated_at = NOW();
