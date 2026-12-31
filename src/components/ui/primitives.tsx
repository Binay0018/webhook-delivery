import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";

export type BadgeTone = "success" | "danger" | "warning" | "info" | "accent" | "neutral";

const badgeToneClasses: Record<BadgeTone, string> = {
  success: "border-success/25 bg-success/10 text-success",
  danger: "border-danger/25 bg-danger/10 text-danger",
  warning: "border-warning/25 bg-warning/10 text-warning",
  info: "border-info/25 bg-info/10 text-info",
  accent: "border-accent/35 bg-accent-soft text-foreground",
  neutral: "border-line bg-panel-muted text-muted-strong",
};

const noticeToneClasses: Record<BadgeTone, string> = {
  success: "border-success/25 bg-success/10 text-success",
  danger: "border-danger/25 bg-danger/10 text-danger",
  warning: "border-warning/25 bg-warning/10 text-warning",
  info: "border-info/25 bg-info/10 text-info",
  accent: "border-accent/35 bg-accent-soft text-foreground",
  neutral: "border-line bg-panel-muted text-muted-strong",
};

export const inputClassName =
  "w-full rounded-xl border border-line bg-panel-muted px-3.5 py-2.5 text-sm text-foreground outline-none transition placeholder:text-muted focus:border-accent-strong focus:ring-2 focus:ring-accent/30 disabled:cursor-not-allowed disabled:opacity-60";

export const selectClassName = `${inputClassName} pr-9`;

export function buttonClassName(
  variant: "primary" | "secondary" | "danger" | "ghost" = "primary",
  size: "sm" | "md" = "md",
): string {
  const base =
    "inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50";
  const sizes = {
    sm: "px-3 py-1.5 text-xs",
    md: "px-4 py-2.5 text-sm",
  };
  const variants = {
    primary:
      "bg-accent text-white shadow-[0_14px_34px_rgba(108,92,231,0.28)] hover:bg-accent-strong",
    secondary:
      "border border-line bg-panel-muted text-muted-strong hover:border-line-strong hover:text-foreground",
    danger:
      "border border-danger/40 bg-danger/10 text-danger hover:border-danger/60 hover:bg-danger/15",
    ghost: "text-muted hover:bg-panel-raised hover:text-foreground",
  };
  return `${base} ${sizes[size]} ${variants[variant]}`;
}

export function Card({
  className = "",
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={`rounded-2xl border border-line bg-panel shadow-[0_18px_50px_rgba(2,6,23,0.18)] ${className}`}
      {...props}
    />
  );
}

export function Badge({
  tone = "neutral",
  className = "",
  children,
}: {
  tone?: BadgeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${badgeToneClasses[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Notice({
  tone = "info",
  children,
  className = "",
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`rounded-xl border px-4 py-3 text-sm leading-6 ${noticeToneClasses[tone]} ${className}`}
    >
      {children}
    </div>
  );
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        {eyebrow ? (
          <p className="text-[11px] font-semibold tracking-[0.18em] text-accent-strong uppercase">
            {eyebrow}
          </p>
        ) : null}
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
          {title}
        </h1>
        {description ? (
          <p className="mt-2 max-w-3xl text-sm leading-6 text-muted">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-dashed border-line-strong bg-panel-muted/60 px-5 py-8 text-center">
      <p className="text-sm font-medium text-muted-strong">{title}</p>
      {description ? <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-muted">{description}</p> : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div aria-hidden="true" className={`animate-pulse rounded-lg bg-panel-raised ${className}`} />;
}

export function CardSkeleton({ className = "" }: { className?: string }) {
  return (
    <Card className={`space-y-4 p-5 ${className}`}>
      <Skeleton className="h-3 w-28" />
      <Skeleton className="h-8 w-36" />
      <Skeleton className="h-3 w-24" />
    </Card>
  );
}

export function ContentSkeleton() {
  return (
    <div className="space-y-6" aria-label="Loading" role="status">
      <div className="space-y-2">
        <Skeleton className="h-7 w-56" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <CardSkeleton />
        <CardSkeleton />
        <CardSkeleton />
        <CardSkeleton />
      </div>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card className="space-y-4 p-5">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-56 w-full" />
        </Card>
        <Card className="space-y-4 p-5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-56 w-full" />
        </Card>
      </div>
    </div>
  );
}

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm" | "md";
}) {
  return <button className={`${buttonClassName(variant, size)} ${className}`} {...props} />;
}
