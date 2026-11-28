import { Monitor } from "lucide-react";
import { PROVIDER_MARKS } from "@/lib/provider-marks";
import { providerDisplayName } from "@/lib/model-display";

export function ProviderMark({
  provider,
  size = 16,
  decorative = false,
  className,
}: {
  provider: string;
  size?: number;
  decorative?: boolean;
  className?: string;
}) {
  const key = provider.trim().toLowerCase();
  const label = providerDisplayName(provider);
  const a11y = decorative
    ? ({ "aria-hidden": true as const })
    : ({ role: "img" as const, "aria-label": label });

  if (key === "local") {
    return (
      <Monitor
        size={size}
        className={className ? `shrink-0 ${className}` : "shrink-0"}
        {...a11y}
      />
    );
  }

  const mark = PROVIDER_MARKS[key];
  if (mark) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        className={className ? `shrink-0 ${className}` : "shrink-0"}
        {...a11y}
      >
        <path d={mark.path} />
      </svg>
    );
  }

  const initial = (label.trim()[0] || provider.trim()[0] || "?").toUpperCase();
  return (
    <span
      className={
        className
          ? `inline-flex shrink-0 select-none items-center justify-center rounded-full border border-border bg-secondary font-medium leading-none text-muted-foreground ${className}`
          : "inline-flex shrink-0 select-none items-center justify-center rounded-full border border-border bg-secondary font-medium leading-none text-muted-foreground"
      }
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.62)),
      }}
      {...a11y}
    >
      {initial}
    </span>
  );
}
