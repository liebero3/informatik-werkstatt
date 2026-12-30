import type { ComponentChildren } from "preact";

export interface IconProps {
  readonly size?: number;
  readonly strokeWidth?: number;
  readonly class?: string;
}

interface SvgBaseProps extends IconProps {
  readonly children: ComponentChildren;
}

function SvgIcon({
  size = 16,
  strokeWidth = 1.75,
  class: className,
  children,
}: SvgBaseProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={strokeWidth}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
      class={className ? `oide-icon ${className}` : "oide-icon"}
    >
      {children}
    </svg>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="4" y1="7" x2="20" y2="7" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="17" x2="20" y2="17" />
    </SvgIcon>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="6" y1="6" x2="18" y2="18" />
      <line x1="18" y1="6" x2="6" y2="18" />
    </SvgIcon>
  );
}

export function LockIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </SvgIcon>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polygon points="7 5 19 12 7 19 7 5" />
    </SvgIcon>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </SvgIcon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="5 12.5 10 17.5 19 7.5" />
    </SvgIcon>
  );
}

export function FlaskIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="9" y1="3" x2="15" y2="3" />
      <path d="M10 3v5.5L5.2 17.6A2 2 0 0 0 7 20.5h10a2 2 0 0 0 1.8-2.9L14 8.5V3" />
      <line x1="7.5" y1="15" x2="16.5" y2="15" />
    </SvgIcon>
  );
}

export function HistoryIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5" />
      <polyline points="3.5 4 3.5 8.5 8 8.5" />
      <polyline points="12 7.5 12 12 15 13.8" />
    </SvgIcon>
  );
}

export function CameraIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M4 8.5A2 2 0 0 1 6 6.5h2.2l1.4-2h4.8l1.4 2H18a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
      <circle cx="12" cy="13" r="3.25" />
    </SvgIcon>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx="12" cy="12" r="2.75" />
    </SvgIcon>
  );
}

export function EyeOffIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M10.2 6.2A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a16.8 16.8 0 0 1-3.2 3.8" />
      <path d="M14.1 14.1A3 3 0 0 1 9.9 9.9" />
      <path d="M6.4 8.1A16.5 16.5 0 0 0 2.5 12s3.5 6 9.5 6a9.6 9.6 0 0 0 3.7-.7" />
      <line x1="3.5" y1="3.5" x2="20.5" y2="20.5" />
    </SvgIcon>
  );
}

export function HandIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M18 11V6.5a1.5 1.5 0 0 0-3 0V11" />
      <path d="M15 10V5a1.5 1.5 0 0 0-3 0v6" />
      <path d="M12 10.5V6a1.5 1.5 0 0 0-3 0v7.5" />
      <path d="M9 13.5l-1.8-1.8a1.5 1.5 0 0 0-2.1 2.1l3.6 4.7A4.5 4.5 0 0 0 12.3 20H14a4 4 0 0 0 4-4v-5" />
    </SvgIcon>
  );
}

export function BookIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M4.5 5.5A2.5 2.5 0 0 1 7 3h12.5v17H7a2.5 2.5 0 0 0-2.5 2.5z" />
      <path d="M4.5 18.5A2.5 2.5 0 0 1 7 16h12.5" />
    </SvgIcon>
  );
}

export function MoreHorizontalIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="6" cy="12" r="1.25" fill="currentColor" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" />
      <circle cx="18" cy="12" r="1.25" fill="currentColor" />
    </SvgIcon>
  );
}

export function ExpandIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="15 4 20 4 20 9" />
      <polyline points="9 20 4 20 4 15" />
      <line x1="20" y1="4" x2="14" y2="10" />
      <line x1="4" y1="20" x2="10" y2="14" />
    </SvgIcon>
  );
}

export function CompressIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="14 10 14 5" />
      <polyline points="14 10 19 10" />
      <line x1="20" y1="4" x2="14" y2="10" />
      <polyline points="10 14 10 19" />
      <polyline points="10 14 5 14" />
      <line x1="4" y1="20" x2="10" y2="14" />
    </SvgIcon>
  );
}

export function BugIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="8" y="8" width="8" height="11" rx="4" />
      <path d="M9.5 8V6.5a2.5 2.5 0 0 1 5 0V8" />
      <line x1="12" y1="11" x2="12" y2="19" />
      <line x1="4.5" y1="11" x2="8" y2="11" />
      <line x1="16" y1="11" x2="19.5" y2="11" />
      <line x1="4.5" y1="15.5" x2="8" y2="15.5" />
      <line x1="16" y1="15.5" x2="19.5" y2="15.5" />
    </SvgIcon>
  );
}

export function SparkleIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M11 4l1.8 5.2L18 11l-5.2 1.8L11 18l-1.8-5.2L4 11l5.2-1.8z" />
      <line x1="19" y1="16" x2="19" y2="20" />
      <line x1="17" y1="18" x2="21" y2="18" />
    </SvgIcon>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="4 6.5 20 6.5" />
      <path d="M9 6.5V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      <path d="M6.5 6.5l1 12.5a1.5 1.5 0 0 0 1.5 1.5h6a1.5 1.5 0 0 0 1.5-1.5l1-12.5" />
      <line x1="10" y1="10.5" x2="10" y2="16.5" />
      <line x1="14" y1="10.5" x2="14" y2="16.5" />
    </SvgIcon>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="6 9 12 15 18 9" />
    </SvgIcon>
  );
}

export function StepBackIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="6" y1="6" x2="6" y2="18" />
      <polygon points="18 6 9.5 12 18 18 18 6" />
    </SvgIcon>
  );
}

export function StepForwardIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="18" y1="6" x2="18" y2="18" />
      <polygon points="6 6 14.5 12 6 18 6 6" />
    </SvgIcon>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M12 4v11" />
      <polyline points="7.5 11.5 12 16 16.5 11.5" />
      <path d="M4.5 18.5h15" />
    </SvgIcon>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <polyline points="7.5 10 10.5 12.5 7.5 15" />
      <line x1="12.5" y1="15" x2="16.5" y2="15" />
    </SvgIcon>
  );
}

export function StageIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <polyline points="4.5 17 10 12.5 13.5 15.5 16.5 13 19.5 16" />
    </SvgIcon>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a1.8 1.8 0 0 1-2.55 2.55l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a1.8 1.8 0 0 1-3.6 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a1.8 1.8 0 1 1-2.55-2.55l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a1.8 1.8 0 0 1 0-3.6h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a1.8 1.8 0 1 1 2.55-2.55l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a1.8 1.8 0 0 1 3.6 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a1.8 1.8 0 1 1 2.55 2.55l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a1.8 1.8 0 0 1 0 3.6h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </SvgIcon>
  );
}

/**
 * Geometric clean-room brand mark for Informatik-Werkstatt (#73):
 * rounded workshop frame with crisp code brackets and logic node.
 */
export function BrandMarkIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="3" y="3" width="18" height="18" rx="4.5" />
      <polyline points="9.5 8.5 6.5 12 9.5 15.5" />
      <polyline points="14.5 8.5 17.5 12 14.5 15.5" />
      <line x1="13" y1="8" x2="11" y2="16" />
    </SvgIcon>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <line x1="16" y1="16" x2="20.5" y2="20.5" />
    </SvgIcon>
  );
}

export function KeyboardIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" />
      <line x1="6.5" y1="9.5" x2="6.51" y2="9.5" />
      <line x1="10" y1="9.5" x2="10.01" y2="9.5" />
      <line x1="14" y1="9.5" x2="14.01" y2="9.5" />
      <line x1="17.5" y1="9.5" x2="17.51" y2="9.5" />
      <line x1="7" y1="14.5" x2="17" y2="14.5" />
    </SvgIcon>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="15 6 9 12 15 18" />
    </SvgIcon>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="9 6 15 12 9 18" />
    </SvgIcon>
  );
}

export function DatabaseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <ellipse cx="12" cy="5.5" rx="7.5" ry="3" />
      <path d="M4.5 5.5v13c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-13" />
      <path d="M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3" />
    </SvgIcon>
  );
}
