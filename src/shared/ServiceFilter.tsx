import { SERVICE_LABELS } from "./lib/constants";

const SERVICE_OPTIONS = Object.entries(SERVICE_LABELS).map(([value, label]) => ({
  value,
  label,
}));

/** One service picker for Discover, Creators and Search. */
export function ServiceFilter({
  value,
  onChange,
  className,
  ariaLabel = "Service filter",
}: {
  value: string;
  onChange: (value: string) => void;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label={ariaLabel}
      className={className}
    >
      <option value="">All services</option>
      {SERVICE_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
