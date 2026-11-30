import type { NextConfig } from "next";

// 이미지 최적화 프록시는 우리 Supabase 프로젝트의 공개 Storage만 허용한다
const supabaseHost = process.env.NEXT_PUBLIC_SUPABASE_URL
  ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname
  : "ipilgtsaopghhbttujjh.supabase.co";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: supabaseHost,
        pathname: "/storage/v1/object/public/**",
      },
    ],
    // 업로드 경로가 매번 고유하므로 최적화 결과를 오래 캐시해도 안전.
    // Supabase에서 원본을 다시 가져가는 일을 최소화한다.
    minimumCacheTTL: 31536000,
    formats: ["image/webp"],
    // 생성되는 크기 변형 수를 줄여 Vercel 이미지 변환 횟수를 아낀다
    deviceSizes: [384, 640, 828, 1080],
    imageSizes: [64, 128, 256],
  },
};

export default nextConfig;
