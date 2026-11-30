import Image from "next/image";
import { getSettings } from "@/lib/data/settings";
import { createClient } from "@/lib/supabase/server";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const supabase = await createClient();
  const settings = await getSettings(supabase);
  console.log(settings.intro);
  return (
    <main className="mx-auto max-w-md p-4 text-center">
      {settings.logo_url ? (
        <Image
          src={settings.logo_url}
          alt={settings.shop_name}
          width={256}
          height={64}
          sizes="256px"
          priority
          className="mx-auto my-4 h-16 w-auto object-contain"
        />
      ) : (
        <h1 className="my-4 text-2xl font-bold">
          {settings.shop_name || "쇼핑몰"}
        </h1>
      )}
      {settings.banner_url && (
        <Image
          src={settings.banner_url}
          alt=""
          width={828}
          height={414}
          sizes="(max-width: 448px) 100vw, 448px"
          priority
          className="my-4 h-auto w-full rounded object-cover"
        />
      )}
      {settings.intro && (
        <p className="my-4 whitespace-pre-wrap text-gray-600">
          {settings.intro}
        </p>
      )}
      <Link
        href="/menu"
        className="mt-6 block rounded rounded-full bg-black py-4 text-lg font-medium text-white"
      >
        m e n u !
      </Link>
      <Link
        href="/admin/login"
        className="mt-3 block py-3 text-sm font-medium text-gray-700 opacity-30"
      >
        L O G I N
      </Link>
    </main>
  );
}
