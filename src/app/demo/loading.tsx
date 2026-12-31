import { ContentSkeleton } from "@/components/ui/primitives";

export default function DemoLoading() {
  return (
    <div className="mx-auto min-h-screen w-full max-w-[1400px] px-4 py-8 sm:px-6 lg:px-8">
      <ContentSkeleton />
    </div>
  );
}
