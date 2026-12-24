import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";

/** A ranked list, highest first, reordered by drag. Keyboard users use each row's step buttons. */
export function SortableOrderList(props: {
  readonly label: string;
  readonly ids: ReadonlyArray<string>;
  readonly onMove: (id: string, steps: number) => void;
  readonly children: ReactNode;
}) {
  const ids = [...props.ids];
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    const from = ids.indexOf(String(event.active.id));
    const to = ids.indexOf(String(event.over.id));
    if (from !== -1 && to !== -1) props.onMove(String(event.active.id), to - from);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ol
          aria-label={props.label}
          className="divide-y divide-border/60 rounded-lg border border-border/60"
        >
          {props.children}
        </ol>
      </SortableContext>
    </DndContext>
  );
}

export function SortableOrderRow(props: {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly count: number;
  readonly badge: ReactNode;
  readonly onMove: (steps: number) => void;
  /** An extra control before the step buttons. */
  readonly action?: ReactNode;
  readonly remove: { readonly label: string; readonly onRemove: () => void } | undefined;
}) {
  const gt = useGT();
  const { name, remove } = props;
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: props.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        // Phones put the marker and controls on a second line so names stay readable.
        "grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2 py-1.5 ps-3 pe-1.5 @min-[32rem]/settings-row:grid-cols-[1rem_auto_minmax(0,1fr)_auto_auto]",
        isDragging && "relative z-10 rounded-lg bg-background shadow-md",
      )}
    >
      <span className="text-xs tabular-nums text-muted-foreground">{props.position}</span>
      <span className="col-span-2 text-sm leading-5 break-words @min-[32rem]/settings-row:col-span-1">
        {name}
      </span>
      <span className="col-start-2 flex @min-[32rem]/settings-row:col-start-auto">
        {props.badge}
      </span>
      <span
        ref={setActivatorNodeRef}
        {...listeners}
        aria-hidden
        className="hidden size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 hover:text-foreground active:cursor-grabbing @min-[32rem]/settings-row:flex"
      >
        <GripVerticalIcon className="size-3.5" />
      </span>
      <span className="flex items-center gap-0.5">
        {props.action}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={props.position === 1}
          aria-label={gt`Move ${{ name }} up`}
          onClick={() => props.onMove(-1)}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={props.position === props.count}
          aria-label={gt`Move ${{ name }} down`}
          onClick={() => props.onMove(1)}
        >
          <ArrowDownIcon />
        </Button>
        {remove ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={remove.label}
            onClick={remove.onRemove}
          >
            <XIcon />
          </Button>
        ) : (
          <span aria-hidden className="size-7 sm:size-6" />
        )}
      </span>
    </li>
  );
}

export function InUseBadge({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-sm bg-success/12 px-1 text-2xs text-success-foreground">
      {children}
    </span>
  );
}
