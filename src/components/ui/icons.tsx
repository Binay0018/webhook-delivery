import type { ReactNode, SVGProps } from "react";

export interface IconProps extends SVGProps<SVGSVGElement> {
  className?: string;
}

function Icon({ children, className, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ?? "h-5 w-5"}
      {...props}
    >
      {children}
    </svg>
  );
}

export function WebhookLogoIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8.5 7.5a3.5 3.5 0 1 1 5.9 2.55" />
      <path d="M14.8 15.3a3.5 3.5 0 1 0-4.94-4.85" />
      <path d="M7.4 13.3a3.5 3.5 0 1 0 3.7 5.7" />
      <circle cx="8.5" cy="7.5" r="0.6" fill="currentColor" stroke="none" />
    </Icon>
  );
}

export function OverviewIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
    </Icon>
  );
}

export function EndpointIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M9.5 14.5 14.5 9.5" />
      <path d="M7.2 10.2 5.6 11.8a3.2 3.2 0 0 0 4.5 4.5l1.6-1.6" />
      <path d="M16.8 13.8l1.6-1.6a3.2 3.2 0 0 0-4.5-4.5l-1.6 1.6" />
    </Icon>
  );
}

export function DeliveriesIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M20.5 3.5 3.8 10.2l6.3 2.2 2.2 6.3 8.2-15.2Z" />
      <path d="m10.1 12.4 4.5-4.5" />
    </Icon>
  );
}

export function DeadLetterIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v5.2" />
      <path d="M12 16.2h.01" />
    </Icon>
  );
}

export function ApiKeyIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="15.5" r="3.5" />
      <path d="m10.7 13 7.8-7.8" />
      <path d="m15.5 8.2 2.2 2.2" />
      <path d="m18.4 5.3 2.2 2.2" />
    </Icon>
  );
}

export function DocumentationIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4.5 5.2A2.2 2.2 0 0 1 6.7 3h3.5A2.3 2.3 0 0 1 12.5 5.3v14.2a1.8 1.8 0 0 0-1.8-1.8H6.7a2.2 2.2 0 0 1-2.2-2.2V5.2Z" />
      <path d="M19.5 5.2A2.2 2.2 0 0 0 17.3 3h-1.1a2.3 2.3 0 0 0-2.3 2.3v14.2a1.8 1.8 0 0 1 1.8-1.8h.8a2.2 2.2 0 0 0 2.2-2.2V5.2Z" />
    </Icon>
  );
}

export function SignOutIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M10 4.5H6.5A2 2 0 0 0 4.5 6.5v11a2 2 0 0 0 2 2H10" />
      <path d="M14.5 8.5 18 12l-3.5 3.5" />
      <path d="M18 12H9" />
    </Icon>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Icon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m6 6 12 12M18 6 6 18" />
    </Icon>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12 5v14M5 12h14" />
    </Icon>
  );
}

export function ArrowUpRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M7 17 17 7" />
      <path d="M8 7h9v9" />
    </Icon>
  );
}

export function TrendIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m4 16 5-5 3.5 3.5L19 8" />
      <path d="M14.5 8H19v4.5" />
    </Icon>
  );
}

export function CheckCircleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.5 12.2 2.3 2.3 4.7-4.9" />
    </Icon>
  );
}

export function XCircleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </Icon>
  );
}

export function ActivityIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 12h4l2.2-6 4.1 12 2.2-6H21" />
    </Icon>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Icon>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="m12 4 8 4-8 4-8-4 8-4Z" />
      <path d="m4 12 8 4 8-4" />
      <path d="m4 16 8 4 8-4" />
    </Icon>
  );
}
