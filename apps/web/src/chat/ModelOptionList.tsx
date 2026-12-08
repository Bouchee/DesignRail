import { useT } from "@thinkrail/locales/react";
import { CommandList } from "@thinkrail/ui/command";
import { type ComponentProps, useEffect, useRef } from "react";
import { CopyButton } from "./CopyButton";

export function ModelOptionList(props: ComponentProps<typeof CommandList>) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const list = ref.current;
		if (!list) return;
		const observer = new ResizeObserver(() => {
			const item = list.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]');
			if (!item) return;
			const viewport = list.getBoundingClientRect();
			if (viewport.height === 0) return;
			const bounds = item.getBoundingClientRect();
			if (bounds.top < viewport.top) list.scrollTop -= viewport.top - bounds.top;
			else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom;
		});
		observer.observe(list);
		return () => observer.disconnect();
	}, []);
	return <CommandList {...props} ref={ref} />;
}

export function ModelIdCopy({ id }: { id: string }) {
	const t = useT();
	return (
		<CopyButton
			getText={() => id}
			label={t("chat.modelPicker.copyModelId", { id })}
			onMouseDown={(event) => event.preventDefault()}
			onClick={(event) => event.stopPropagation()}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") event.stopPropagation();
			}}
			className="mt-2 group-hover/row:opacity-100 group-data-[selected=true]/row:opacity-100 pointer-coarse:hidden pointer-coarse:group-data-[selected=true]/row:inline-flex"
		/>
	);
}
