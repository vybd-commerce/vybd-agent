import { redirect } from "next/navigation";
import { newBrandAction } from "@/app/actions";
import { listBrands } from "@/lib/services/brands";
import { requireCtx } from "@/lib/session";

/** Land on the most recent brand, or let the user choose to create one. */
export default async function Home() {
  const ctx = await requireCtx("/");
  const [brand] = await listBrands(ctx);
  if (brand) redirect(`/brands/${brand.id}`);

  return (
    <main className="flex h-full min-h-64 items-center justify-center px-6 py-12">
      <section aria-labelledby="empty-brands-heading" className="w-full max-w-sm">
        <h1 id="empty-brands-heading" className="font-display text-3xl text-ink">No brands yet</h1>
        <p className="mt-2 text-ink-2">Create a brand to start a workspace, or use an invite link to join a team.</p>
        <form action={newBrandAction} className="mt-5">
          <button type="submit" className="min-h-10 rounded-full bg-accent px-4 text-[13px] font-medium text-accent-ink hover:bg-accent-hover">
            Create a brand
          </button>
        </form>
      </section>
    </main>
  );
}
