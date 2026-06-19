"use client";

import { useCallback, useMemo } from "react";
import { Eye } from "lucide-react";

import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useModelStore, useSettingsStore } from "@/store";
import type { ModelInfo, ModelStatus } from "@/types";
import { cn, formatContext } from "@/utils";

/** Dot color per model availability status. */
const STATUS_DOT: Record<ModelStatus, string> = {
  available: "bg-emerald-500",
  loading: "bg-amber-500",
  unavailable: "bg-muted-foreground/40",
};

interface StatusDotProps {
  status: ModelStatus;
}

function StatusDot({ status }: StatusDotProps) {
  return (
    <span
      className={cn("h-2 w-2 shrink-0 rounded-full", STATUS_DOT[status])}
      aria-hidden="true"
    />
  );
}

/**
 * Model picker bound to the model store + settings store. Shows the active
 * model's label in the trigger and, per item, a status dot and a compact
 * context-length hint (e.g. "32K ctx"). Handles loading and empty states.
 */
export function ModelSelector() {
  const models = useModelStore((s) => s.models);
  const isLoading = useModelStore((s) => s.isLoading);
  const selectedModel = useSettingsStore((s) => s.settings.selectedModel);
  const setSelectedModel = useSettingsStore((s) => s.setSelectedModel);

  const handleChange = useCallback(
    (value: string) => {
      setSelectedModel(value);
    },
    [setSelectedModel],
  );

  const activeLabel = useMemo<string | undefined>(() => {
    const match = models.find((m) => m.id === selectedModel);
    return match?.label;
  }, [models, selectedModel]);

  if (isLoading && models.length === 0) {
    return <Skeleton className="h-9 w-44 rounded-md" aria-label="Loading models" />;
  }

  if (models.length === 0) {
    return (
      <div
        className="flex h-9 items-center rounded-md border border-dashed border-input px-3 text-xs text-muted-foreground"
        role="note"
      >
        No models — is Ollama running?
      </div>
    );
  }

  return (
    <Select
      value={selectedModel}
      onValueChange={handleChange}
    >
      <SelectTrigger
        className="h-9 w-auto min-w-[11rem] gap-2"
        aria-label="Select model"
      >
        <SelectValue placeholder="Select a model">
          {activeLabel ?? "Select a model"}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {models.map((model) => (
          <ModelOption key={model.id} model={model} />
        ))}
      </SelectContent>
    </Select>
  );
}

interface ModelOptionProps {
  model: ModelInfo;
}

function ModelOption({ model }: ModelOptionProps) {
  const ctx = formatContext(model.contextLength);
  return (
    <SelectItem value={model.id} className="pr-8">
      <span className="flex w-full items-center gap-2">
        <StatusDot status={model.status} />
        <span className="truncate">{model.label}</span>
        {model.vision ? <VisionBadge /> : null}
        {ctx ? (
          <span className="ml-auto pl-3 text-xs text-muted-foreground">
            {ctx} ctx
          </span>
        ) : null}
      </span>
    </SelectItem>
  );
}

/** Small "Vision" pill shown beside models that accept image input. */
function VisionBadge() {
  return (
    <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
      <Eye className="size-3" aria-hidden="true" />
      Vision
    </span>
  );
}
