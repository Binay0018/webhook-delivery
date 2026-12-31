import { ContentSkeleton } from "@/components/ui/primitives";

export default function RootLoading() {
  return (
    <div className="mx-auto min-h-screen w-full max-w-5xl px-6 py-16">
      <ContentSkeleton />
    </div>
  );
}
