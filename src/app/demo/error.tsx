"use client";

import { RouteError } from "@/components/ui/route-error";

export default function DemoError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  return <RouteError error={error} retry={retry} />;
}
