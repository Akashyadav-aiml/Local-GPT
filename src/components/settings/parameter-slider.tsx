"use client";

import { useCallback, useId, useMemo } from "react";

import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/utils";

interface ParameterSliderProps {
  /** Field label, e.g. "Temperature". */
  label: string;
  /** Current numeric value. */
  value: number;
  min: number;
  max: number;
  step: number;
  /** Called with the new value as the user drags. */
  onChange: (next: number) => void;
  /** Optional helper text shown beneath the slider. */
  description?: string;
  className?: string;
}

/**
 * A labeled Slider with a live numeric value badge. Reusable for temperature,
 * top-p, max tokens, etc. The displayed value is formatted from `step` so a
 * 0.1-step shows one decimal and an integer step shows no decimals.
 */
export function ParameterSlider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  description,
  className,
}: ParameterSliderProps) {
  const id = useId();
  const descriptionId = `${id}-description`;

  const display = useMemo(() => {
    // Derive decimal places from the step so the badge matches the granularity.
    const decimals = step < 1 ? Math.max(0, -Math.floor(Math.log10(step))) : 0;
    return value.toFixed(decimals);
  }, [step, value]);

  const handleValueChange = useCallback(
    (values: number[]) => {
      const next = values[0];
      if (next !== undefined) onChange(next);
    },
    [onChange],
  );

  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <span
          className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs tabular-nums text-foreground"
          aria-hidden="true"
        >
          {display}
        </span>
      </div>
      <Slider
        id={id}
        value={[value]}
        min={min}
        max={max}
        step={step}
        onValueChange={handleValueChange}
        aria-label={label}
        aria-valuetext={display}
        aria-describedby={description ? descriptionId : undefined}
      />
      {description ? (
        <p id={descriptionId} className="text-xs text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}
