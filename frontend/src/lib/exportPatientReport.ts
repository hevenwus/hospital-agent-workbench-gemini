import type { PatientReportExport } from "./types";

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileStamp(iso: string) {
  return iso.replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
}

function safeMrn(mrn: string, fallback: string) {
  return mrn.replace(/[^a-zA-Z0-9_-]/g, "") || fallback;
}

export function downloadStructuredPatientJson(report: PatientReportExport) {
  const stamp = safeFileStamp(report.exported_at);
  const mrn = safeMrn(report.patient.mrn, report.patient.patient_id);
  const blob = new Blob([JSON.stringify(report, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  triggerDownload(blob, `patient-emr-${mrn}-${stamp}.json`);
}

export function downloadStructuredPatientMarkdown(report: PatientReportExport) {
  const stamp = safeFileStamp(report.exported_at);
  const mrn = safeMrn(report.patient.mrn, report.patient.patient_id);
  const blob = new Blob([report.markdown_summary], {
    type: "text/markdown;charset=utf-8",
  });
  triggerDownload(blob, `patient-emr-${mrn}-${stamp}.md`);
}

/**
 * Render a clean multi-page A4 PDF binary directly in the browser without
 * window.open() or external font bundles, preserving crisp CJK medical text.
 */
function buildPdfFromCanvasJpegs(
  pages: Array<{ bytes: Uint8Array; width: number; height: number }>
): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let offset = 0;

  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const pushStr = (s: string) => pushBytes(enc.encode(s));

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  const offsets: number[] = [];
  const nextObjNum = () => offsets.length + 1;
  const startObj = (id: number) => {
    offsets[id - 1] = offset;
    pushStr(`${id} 0 obj\n`);
  };

  // Obj 1: Catalog, Obj 2: Pages
  startObj(1);
  pushStr("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Reserve Obj 2 slot; write pages first starting at Obj 3
  offsets.push(0);
  const pageObjIds: number[] = [];

  for (const pg of pages) {
    const imgId = nextObjNum();
    startObj(imgId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${pg.width} /Height ${pg.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.bytes.length} >>\nstream\n`
    );
    pushBytes(pg.bytes);
    pushStr("\nendstream\nendobj\n");

    const contentStream = `q\n595.28 0 0 841.89 0 0 cm\n/Im0 Do\nQ\n`;
    const contentId = nextObjNum();
    startObj(contentId);
    pushStr(`<< /Length ${contentStream.length} >>\nstream\n${contentStream}endstream\nendobj\n`);

    const pageId = nextObjNum();
    pageObjIds.push(pageId);
    startObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
  }

  // Write Obj 2 (Pages) at end of objects list (offset recorded at index 1)
  offsets[1] = offset;
  pushStr(
    `2 0 obj\n<< /Type /Pages /Count ${pageObjIds.length} /Kids [${pageObjIds
      .map((id) => `${id} 0 R`)
      .join(" ")}] >>\nendobj\n`
  );

  const xrefOffset = offset;
  const totalObjects = offsets.length;
  pushStr(`xref\n0 ${totalObjects + 1}\n`);
  pushStr("0000000000 65535 f \n");
  for (const off of offsets) {
    pushStr(`${String(off).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`
  );

  const blobParts: BlobPart[] = chunks.map((c) => c.slice().buffer);
  return new Blob(blobParts, { type: "application/pdf" });
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.split(",")[1] || "";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const clean = String(text || "").replace(/\r/g, "");
  const paragraphs = clean.split("\n");
  const lines: string[] = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const ch of para) {
      const candidate = current + ch;
      if (ctx.measureText(candidate).width > maxWidth && current) {
        lines.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

const MDT_STATUS_CN: Record<string, string> = {
  pending: "待响应",
  accepted: "已接收会诊",
  completed: "已完成会诊",
  declined: "已婉拒",
};

export function downloadPatientSummaryPdf(report: PatientReportExport) {
  const W = 1240;
  const H = 1754;
  const MARGIN = 84;
  const CONTENT_W = W - MARGIN * 2;
  const BOTTOM_LIMIT = H - 96;
  const FONT_FAMILY =
    '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif';

  const canvases: HTMLCanvasElement[] = [];

  const createPage = (pageNum: number) => {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器 Canvas 上下文不可用");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);

    // Subtle top bar on every page
    ctx.fillStyle = "#0f766e";
    ctx.fillRect(0, 0, W, 14);

    // Footer
    ctx.fillStyle = "#94a3b8";
    ctx.font = `20px ${FONT_FAMILY}`;
    ctx.fillText(
      `医院 Agent 工作台 · 患者病历与诊疗摘要 (${report.patient.mrn})`,
      MARGIN,
      H - 42
    );
    const pageLabel = `第 ${pageNum} 页`;
    const pw = ctx.measureText(pageLabel).width;
    ctx.fillText(pageLabel, W - MARGIN - pw, H - 42);

    canvases.push(canvas);
    return { canvas, ctx };
  };

  let pageNum = 1;
  let { ctx } = createPage(pageNum);
  let y = 76;

  const ensureSpace = (needed: number) => {
    if (y + needed > BOTTOM_LIMIT) {
      pageNum += 1;
      const next = createPage(pageNum);
      ctx = next.ctx;
      y = 76;
    }
  };

  const drawTextBlock = (
    text: string,
    opts: {
      fontSize?: number;
      bold?: boolean;
      color?: string;
      indent?: number;
      lineHeight?: number;
      gapAfter?: number;
    } = {}
  ) => {
    const size = opts.fontSize ?? 24;
    const lh = opts.lineHeight ?? Math.round(size * 1.48);
    const indent = opts.indent ?? 0;
    ctx.font = `${opts.bold ? "700 " : "400 "}${size}px ${FONT_FAMILY}`;
    ctx.fillStyle = opts.color ?? "#1e293b";
    const lines = wrapTextLines(ctx, text, CONTENT_W - indent);
    for (const line of lines) {
      ensureSpace(lh);
      if (line) ctx.fillText(line, MARGIN + indent, y);
      y += lh;
    }
    y += opts.gapAfter ?? 8;
  };

  const drawSectionHeading = (title: string) => {
    ensureSpace(64);
    y += 12;
    ctx.fillStyle = "#0f172a";
    ctx.font = `700 28px ${FONT_FAMILY}`;
    ctx.fillText(title, MARGIN, y);
    y += 14;
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(MARGIN, y);
    ctx.lineTo(W - MARGIN, y);
    ctx.stroke();
    y += 30;
  };

  // Document Header
  drawTextBlock("患者电子病历与诊疗摘要报告", {
    fontSize: 38,
    bold: true,
    color: "#0f172a",
    gapAfter: 6,
  });
  drawTextBlock(
    `报告编号：${report.report_id}   |   导出时间：${new Date(
      report.exported_at
    ).toLocaleString("zh-CN")}`,
    { fontSize: 20, color: "#64748b", gapAfter: 20 }
  );

  // Patient Demographics Box
  ensureSpace(136);
  ctx.fillStyle = "#f8fafc";
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 2;
  ctx.fillRect(MARGIN, y, CONTENT_W, 118);
  ctx.strokeRect(MARGIN, y, CONTENT_W, 118);
  const boxY = y;
  y = boxY + 38;
  drawTextBlock(
    `姓名：${report.patient.name}    性别：${report.patient.gender}    年龄：${report.patient.age}岁    病历号：${report.patient.mrn}`,
    { fontSize: 25, bold: true, color: "#0f172a", indent: 22, gapAfter: 6 }
  );
  drawTextBlock(
    `患者编号：${report.patient.patient_id}    就诊记录：${report.summary.total_visits} 条    关联 MDT 会诊：${report.summary.related_mdt_count} 条`,
    { fontSize: 21, color: "#475569", indent: 22, gapAfter: 0 }
  );
  y = boxY + 140;

  // Allergy Alert Banner
  ensureSpace(90);
  const hasAllergy = report.summary.has_allergies;
  ctx.fillStyle = hasAllergy ? "#fff1f2" : "#f0fdf4";
  ctx.strokeStyle = hasAllergy ? "#fecdd3" : "#bbf7d0";
  ctx.lineWidth = 2;
  ctx.fillRect(MARGIN, y, CONTENT_W, 64);
  ctx.strokeRect(MARGIN, y, CONTENT_W, 64);
  ctx.fillStyle = hasAllergy ? "#9f1239" : "#166534";
  ctx.font = `700 22px ${FONT_FAMILY}`;
  ctx.fillText(`过敏史警示：${report.summary.allergy_alert}`, MARGIN + 20, y + 40);
  y += 88;

  // Section 1: Medical History & Notes
  drawSectionHeading("一、既往病史与临床备注");
  drawTextBlock(
    `既往病史：${
      report.patient.medical_history.length > 0
        ? report.patient.medical_history.join(" / ")
        : "暂无记录"
    }`,
    { fontSize: 23, color: "#1e293b", gapAfter: 8 }
  );
  if (report.patient.notes) {
    drawTextBlock(`临床备注：${report.patient.notes}`, {
      fontSize: 22,
      color: "#475569",
      gapAfter: 10,
    });
  }

  // Section 2: Visits
  drawSectionHeading(`二、既往诊疗记录（${report.patient.visits.length} 条）`);
  if (report.patient.visits.length === 0) {
    drawTextBlock("暂无既往诊疗记录。", { fontSize: 22, color: "#64748b" });
  } else {
    report.patient.visits.forEach((v, idx) => {
      drawTextBlock(
        `${idx + 1}. ${v.visit_date} · ${v.department}（接诊医师：${v.doctor_name}）`,
        { fontSize: 24, bold: true, color: "#0f766e", gapAfter: 4 }
      );
      drawTextBlock(`主诉：${v.chief_complaint}`, {
        fontSize: 22,
        indent: 20,
        color: "#334155",
        gapAfter: 2,
      });
      drawTextBlock(`诊断：${v.diagnosis}`, {
        fontSize: 22,
        bold: true,
        indent: 20,
        color: "#0f172a",
        gapAfter: 2,
      });
      if (v.treatment_plan) {
        drawTextBlock(`处置与用药：${v.treatment_plan}`, {
          fontSize: 22,
          indent: 20,
          color: "#475569",
          gapAfter: 14,
        });
      } else {
        y += 10;
      }
    });
  }

  // Section 3: MDT Consultations
  drawSectionHeading(
    `三、院内多学科会诊（MDT）记录（${report.mdt_consultations.length} 条）`
  );
  if (report.mdt_consultations.length === 0) {
    drawTextBlock("暂未发起关联该患者的 MDT 多学科会诊。", {
      fontSize: 22,
      color: "#64748b",
    });
  } else {
    report.mdt_consultations.forEach((inv, idx) => {
      const stLabel = MDT_STATUS_CN[inv.status] || inv.status;
      drawTextBlock(
        `${idx + 1}. ${inv.invite_id} · ${inv.doctor_name}（${inv.department}） · 状态：${stLabel}`,
        { fontSize: 23, bold: true, color: "#3730a3", gapAfter: 4 }
      );
      drawTextBlock(`会诊事由：${inv.reason}`, {
        fontSize: 22,
        indent: 20,
        color: "#334155",
        gapAfter: 2,
      });
      drawTextBlock(
        `会诊纪要：${inv.consultation_minutes || "尚待会诊医师录入纪要"}`,
        {
          fontSize: 22,
          indent: 20,
          color: "#0f172a",
          gapAfter: 12,
        }
      );
    });
  }

  const pageImages = canvases.map((c) => ({
    bytes: dataUrlToBytes(c.toDataURL("image/jpeg", 0.92)),
    width: c.width,
    height: c.height,
  }));
  const pdfBlob = buildPdfFromCanvasJpegs(pageImages);
  const stamp = safeFileStamp(report.exported_at);
  const mrn = safeMrn(report.patient.mrn, report.patient.patient_id);
  triggerDownload(pdfBlob, `patient-emr-${mrn}-${stamp}.pdf`);
}
