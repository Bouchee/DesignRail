import { cn } from "@thinkrail/ui/utils";

export function SettingsSwitch({
	checked,
	disabled = false,
	label,
	testId,
	onChange,
}: {
	checked: boolean;
	disabled?: boolean;
	label: string;
	testId: string;
	onChange: (checked: boolean) => void;
}) {
	return (
		<button
			type="button"
			role="switch"
			disabled={disabled}
			aria-checked={checked}
			aria-label={label}
			data-testid={testId}
			data-active={checked}
			onClick={() => onChange(!checked)}
			className={cn(
				"relative h-20 w-36 shrink-0 rounded-full transition-colors focus-visible:focus-ring disabled:pointer-events-none",
				checked ? "bg-primary" : "bg-border-default",
				disabled && (checked ? "bg-control-primary-disabled-bg" : "bg-control-disabled-bg"),
			)}
		>
			<span
				className={cn(
					"absolute top-2 left-2 size-16 rounded-full bg-container-workspace-bg transition-transform",
					disabled && "bg-control-disabled-text",
					checked && "translate-x-16",
				)}
			/>
		</button>
	);
}
