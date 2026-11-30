"use client";

import Image from "next/image";
import type { Product } from "@/lib/supabase/types";
import Link from "next/link";

export function ProductCard({
  product,
  thumbnail,
}: {
  product: Product;
  thumbnail?: string;
}) {
  return (
    <Link href={`/products/${product.id}`} className="block">
      <div className="aspect-square w-full overflow-hidden rounded bg-gray-100">
        {thumbnail && (
          <Image
            src={thumbnail}
            alt={product.name}
            width={256}
            height={256}
            sizes="(max-width: 448px) 50vw, 224px"
            className="h-full w-full object-cover"
          />
        )}
      </div>
      <div className="mt-1 text-sm">{product.name}</div>
      {/* <div className="font-bold">{product.price.toLocaleString()}원</div> */}
    </Link>
  );
}
