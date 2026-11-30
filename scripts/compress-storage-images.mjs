#!/usr/bin/env node
/**
 * Supabase Storage에 이미 올라간 원본 이미지를 WebP(긴 변 1600px, 품질 80)로 줄여
 * 1년 캐시로 다시 올리고, DB의 URL을 새 파일로 바꾼다.
 *
 * - 원본 파일은 지우지 않는다 (롤백 가능).
 * - 기본은 dry-run: 무엇이 바뀔지만 출력한다. 실제 실행은 --apply.
 * - 실행 결과(old → new URL 매핑)는 compress-log-<시각>.json으로 저장된다.
 * - 되돌리기: --rollback <로그파일> (DB URL만 원래대로 돌린다)
 *
 * 사용법:
 *   SUPABASE_SERVICE_ROLE_KEY=... node --env-file=.env.local scripts/compress-storage-images.mjs
 *   SUPABASE_SERVICE_ROLE_KEY=... node --env-file=.env.local scripts/compress-storage-images.mjs --apply
 *   SUPABASE_SERVICE_ROLE_KEY=... node --env-file=.env.local scripts/compress-storage-images.mjs --rollback compress-log-xxx.json
 */
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { readFileSync, writeFileSync } from "node:fs";

const MAX_DIMENSION = 1600;
const WEBP_QUALITY = 80;
const CACHE_CONTROL = "31536000";
// 이미 이 크기 이하인 webp는 건너뛴다 (새 업로드 코드로 올라간 파일 등)
const SKIP_WEBP_UNDER_BYTES = 400 * 1024;
// 이 스크립트가 만든 압축본 표시. 이 접미사가 붙은 파일은 다시 압축하지 않는다.
const OPT_SUFFIX = "-opt.webp";
const CONCURRENCY = 4;

// DB에서 이미지 URL을 담고 있는 컬럼들
const TARGETS = [
  { table: "product_images", key: "id", columns: ["image_url"] },
  { table: "site_settings", key: "id", columns: ["logo_url", "banner_url"] },
  { table: "orders", key: "id", columns: ["design_image_url"] },
];

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const rollbackIdx = args.indexOf("--rollback");
const ROLLBACK_FILE = rollbackIdx >= 0 ? args[rollbackIdx + 1] : null;

const SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error(
    "NEXT_PUBLIC_SUPABASE_URL(또는 SUPABASE_URL)과 SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다.",
  );
  process.exit(1);
}

// anon/publishable 키로는 RLS에 막혀 업로드가 전부 실패하므로 시작 전에 차단
function keyRole(key) {
  if (key.startsWith("sb_secret_")) return "secret";
  if (key.startsWith("sb_publishable_")) return "publishable";
  try {
    const payload = JSON.parse(
      Buffer.from(key.split(".")[1], "base64url").toString("utf8"),
    );
    return payload.role ?? "unknown";
  } catch {
    return "unknown";
  }
}
const role = keyRole(SERVICE_KEY.trim());
if (role !== "service_role" && role !== "secret") {
  console.error(
    `관리자 키가 아닙니다 (감지된 종류: ${role}).\n` +
      "Supabase 대시보드 → Project Settings → API Keys에서\n" +
      "  - Secret keys의 sb_secret_... 키, 또는\n" +
      "  - Legacy API keys 탭의 service_role 키\n" +
      "를 사용하세요. (anon / publishable 키는 안 됩니다)",
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false },
});
const PUBLIC_PREFIX = `${SUPABASE_URL.replace(/\/$/, "")}/storage/v1/object/public/`;

function parseStorageUrl(url) {
  if (!url || !url.startsWith(PUBLIC_PREFIX)) return null;
  const rest = url.slice(PUBLIC_PREFIX.length).split("?")[0];
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  return {
    bucket: rest.slice(0, slash),
    path: decodeURIComponent(rest.slice(slash + 1)),
  };
}

function formatBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}

async function fetchAllRows(table, select) {
  const rows = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const { data, error } = await supabase
      .from(table)
      .select(select)
      .range(from, from + page - 1);
    if (error) throw new Error(`${table} 조회 실패: ${error.message}`);
    rows.push(...data);
    if (data.length < page) break;
  }
  return rows;
}

async function collectUrls() {
  const urls = new Set();
  for (const t of TARGETS) {
    const rows = await fetchAllRows(t.table, [t.key, ...t.columns].join(","));
    for (const row of rows) {
      for (const col of t.columns) {
        if (parseStorageUrl(row[col])) urls.add(row[col]);
      }
    }
  }
  return [...urls];
}

async function replaceUrlInDb(oldUrl, newUrl) {
  let updated = 0;
  for (const t of TARGETS) {
    for (const col of t.columns) {
      const { data, error } = await supabase
        .from(t.table)
        .update({ [col]: newUrl })
        .eq(col, oldUrl)
        .select(t.key);
      if (error)
        throw new Error(`${t.table}.${col} 업데이트 실패: ${error.message}`);
      updated += data.length;
    }
  }
  return updated;
}

async function headSize(url) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) return { ok: false, status: res.status };
  return {
    ok: true,
    size: Number(res.headers.get("content-length") ?? 0),
    type: res.headers.get("content-type") ?? "",
  };
}

async function processUrl(url, log) {
  const loc = parseStorageUrl(url);
  // 이미 이 스크립트로 압축한 파일은 요청도 보내지 않고 건너뛴다
  if (loc.path.endsWith(OPT_SUFFIX)) {
    log.skipped.push({ url, reason: "already compressed (-opt.webp)" });
    return;
  }
  const head = await headSize(url);
  if (!head.ok) {
    console.log(`  ✗ 접근 불가(${head.status}) ${loc.path}`);
    log.failed.push({ url, reason: `HEAD ${head.status}` });
    return;
  }
  if (head.type.includes("webp") && head.size <= SKIP_WEBP_UNDER_BYTES) {
    log.skipped.push({ url, reason: "already small webp", size: head.size });
    return;
  }

  if (!APPLY) {
    console.log(
      `  · 변환 예정 ${formatBytes(head.size).padStart(8)}  ${loc.bucket}/${loc.path}`,
    );
    log.planned.push({ url, size: head.size });
    return;
  }

  const { data: blob, error: dlError } = await supabase.storage
    .from(loc.bucket)
    .download(loc.path);
  if (dlError) {
    console.log(`  ✗ 다운로드 실패 ${loc.path}: ${dlError.message}`);
    log.failed.push({ url, reason: dlError.message });
    return;
  }
  const input = Buffer.from(await blob.arrayBuffer());

  let output;
  try {
    output = await sharp(input)
      .rotate() // EXIF 방향 반영
      .resize({
        width: MAX_DIMENSION,
        height: MAX_DIMENSION,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
  } catch (err) {
    console.log(`  ✗ 변환 실패 ${loc.path}: ${err.message}`);
    log.failed.push({ url, reason: err.message });
    return;
  }

  if (output.length >= input.length) {
    log.skipped.push({ url, reason: "no gain", size: input.length });
    return;
  }

  // 새 경로로 올려야 CDN/브라우저에 남은 옛 캐시와 충돌하지 않는다
  const newPath = loc.path.replace(/\.[^./]+$/, "") + OPT_SUFFIX;
  const { error: upError } = await supabase.storage
    .from(loc.bucket)
    .upload(newPath, output, {
      upsert: true,
      contentType: "image/webp",
      cacheControl: CACHE_CONTROL,
    });
  if (upError) {
    console.log(`  ✗ 업로드 실패 ${newPath}: ${upError.message}`);
    log.failed.push({ url, reason: upError.message });
    return;
  }
  const newUrl = supabase.storage.from(loc.bucket).getPublicUrl(newPath)
    .data.publicUrl;

  const rows = await replaceUrlInDb(url, newUrl);
  log.converted.push({
    oldUrl: url,
    newUrl,
    before: input.length,
    after: output.length,
    rows,
  });
  console.log(
    `  ✓ ${formatBytes(input.length).padStart(8)} → ${formatBytes(output.length).padStart(7)}  (DB ${rows}행)  ${loc.path}`,
  );
}

async function runPool(items, fn) {
  let i = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function rollback(file) {
  const log = JSON.parse(readFileSync(file, "utf8"));
  console.log(`롤백: ${log.converted.length}개 URL을 원래대로 되돌립니다.`);
  for (const { oldUrl, newUrl } of log.converted) {
    const rows = await replaceUrlInDb(newUrl, oldUrl);
    console.log(`  ↺ DB ${rows}행  ${oldUrl}`);
  }
  console.log("완료. (변환된 -opt.webp 파일은 Storage에 남아 있습니다)");
}

async function main() {
  if (ROLLBACK_FILE) return rollback(ROLLBACK_FILE);

  console.log(
    APPLY
      ? "== 실행 모드 (--apply) =="
      : "== 미리보기 모드 (변경 없음, 실행하려면 --apply) ==",
  );
  const urls = await collectUrls();
  console.log(`DB에서 참조 중인 Storage 이미지: ${urls.length}개\n`);

  const log = {
    startedAt: new Date().toISOString(),
    planned: [],
    converted: [],
    skipped: [],
    failed: [],
  };
  await runPool(urls, (url) => processUrl(url, log));

  console.log("\n== 요약 ==");
  if (APPLY) {
    const before = log.converted.reduce((s, c) => s + c.before, 0);
    const after = log.converted.reduce((s, c) => s + c.after, 0);
    console.log(
      `변환: ${log.converted.length}개  ${formatBytes(before)} → ${formatBytes(after)}`,
    );
  } else {
    const total = log.planned.reduce((s, p) => s + p.size, 0);
    console.log(
      `변환 예정: ${log.planned.length}개, 현재 합계 ${formatBytes(total)}`,
    );
  }
  console.log(`건너뜀: ${log.skipped.length}개, 실패: ${log.failed.length}개`);
  const skipReasons = {};
  for (const s of log.skipped)
    skipReasons[s.reason] = (skipReasons[s.reason] ?? 0) + 1;
  for (const [reason, n] of Object.entries(skipReasons))
    console.log(`  - ${reason}: ${n}개`);

  if (APPLY) {
    const file = `compress-log-${log.startedAt.replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, JSON.stringify(log, null, 2));
    console.log(`로그 저장: ${file}  (되돌리기: --rollback ${file})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
