import type { SupabaseClient } from "@supabase/supabase-js";

const ALLOWED = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 10 * 1024 * 1024;

// 업로드 전 리사이즈/압축 설정 (Supabase egress 절감용)
const MAX_DIMENSION = 1600;
const WEBP_QUALITY = 0.8;
// 업로드 경로가 매번 고유(Date.now())하므로 1년 캐시해도 안전
const CACHE_CONTROL_SECONDS = "31536000";

export function validateImageFile(file: { type: string; size: number }) {
  if (!ALLOWED.includes(file.type)) {
    return { ok: false, error: "jpg/png/webp만 업로드할 수 있습니다." };
  }
  if (file.size > MAX_BYTES) {
    return { ok: false, error: "이미지는 10MB 이하만 가능합니다." };
  }
  return { ok: true, error: "" };
}

/**
 * 브라우저에서 긴 변 MAX_DIMENSION px 이하로 줄이고 WebP로 재인코딩한다.
 * 실패하거나 결과가 원본보다 크면 원본을 그대로 반환한다.
 */
export async function compressImage(file: File): Promise<File> {
  if (
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return file;
  }

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(
      1,
      MAX_DIMENSION / Math.max(bitmap.width, bitmap.height),
    );
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", WEBP_QUALITY),
    );
    // WebP 인코딩 미지원 브라우저는 png 등으로 떨어지므로 원본 유지
    if (!blob || blob.type !== "image/webp" || blob.size >= file.size) {
      return file;
    }

    const name = file.name.replace(/\.[^.]+$/, "") + ".webp";
    return new File([blob], name, { type: "image/webp" });
  } catch {
    return file;
  }
}

export async function uploadImage(
  supabase: SupabaseClient,
  bucket: "public-assets" | "products",
  path: string,
  file: File,
): Promise<string> {
  const check = validateImageFile(file);
  if (!check.ok) throw new Error(check.error);

  const compressed = await compressImage(file);
  const finalPath =
    compressed.type === "image/webp" && compressed !== file
      ? path.replace(/\.[^./]+$/, "") + ".webp"
      : path;

  const { error } = await supabase.storage
    .from(bucket)
    .upload(finalPath, compressed, {
      upsert: true,
      contentType: compressed.type,
      cacheControl: CACHE_CONTROL_SECONDS,
    });
  if (error) throw new Error(error.message);

  const { data } = supabase.storage.from(bucket).getPublicUrl(finalPath);
  return data.publicUrl;
}
