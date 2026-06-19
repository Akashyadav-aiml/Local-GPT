"use client";

import { useCallback } from "react";

import { HealthIndicator } from "@/components/models/health-indicator";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useModelStore, useSettingsStore } from "@/store";

import { ParameterSlider } from "./parameter-slider";
import { ThemeToggle } from "./theme-toggle";

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * The app's settings surface: a tabbed Dialog (General / Model / Appearance)
 * bound to {@link useSettingsStore}. Every change persists immediately through
 * `updateSettings`, so there is no explicit Save button.
 */
export function SettingsDialog({ open, onOpenChange }: SettingsDialogProps) {
  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.updateSettings);

  const models = useModelStore((s) => s.models);

  const setTemperature = useCallback(
    (temperature: number) => updateSettings({ temperature }),
    [updateSettings],
  );
  const setTopP = useCallback(
    (topP: number) => updateSettings({ topP }),
    [updateSettings],
  );
  const setMaxTokens = useCallback(
    (maxTokens: number) => updateSettings({ maxTokens }),
    [updateSettings],
  );

  const handleSystemPrompt = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      updateSettings({ systemPrompt: event.target.value });
    },
    [updateSettings],
  );

  const handleDefaultModel = useCallback(
    (selectedModel: string) => {
      updateSettings({ selectedModel });
    },
    [updateSettings],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg gap-0 p-0">
        <DialogHeader className="px-6 pb-4 pt-6">
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>
            Tune generation, pick a default model, and set your theme. Changes
            save to this browser instantly.
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="general" className="w-full">
          <div className="px-6">
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="general">General</TabsTrigger>
              <TabsTrigger value="model">Model</TabsTrigger>
              <TabsTrigger value="appearance">Appearance</TabsTrigger>
            </TabsList>
          </div>

          <ScrollArea className="max-h-[60vh]">
            <div className="px-6 py-5">
              {/* ---------------------------------------------------------- */}
              {/* General: generation parameters                            */}
              {/* ---------------------------------------------------------- */}
              <TabsContent value="general" className="mt-0 space-y-6">
                <ParameterSlider
                  label="Temperature"
                  value={settings.temperature}
                  min={0}
                  max={2}
                  step={0.1}
                  onChange={setTemperature}
                  description="Higher values make output more random; lower values are more focused and deterministic."
                />
                <ParameterSlider
                  label="Top P"
                  value={settings.topP}
                  min={0}
                  max={1}
                  step={0.05}
                  onChange={setTopP}
                  description="Nucleus sampling: only the most probable tokens summing to this share are considered."
                />
                <ParameterSlider
                  label="Max tokens"
                  value={settings.maxTokens}
                  min={256}
                  max={8192}
                  step={256}
                  onChange={setMaxTokens}
                  description="Upper bound on tokens generated per response (Ollama num_predict)."
                />
              </TabsContent>

              {/* ---------------------------------------------------------- */}
              {/* Model: default model + system prompt                      */}
              {/* ---------------------------------------------------------- */}
              <TabsContent value="model" className="mt-0 space-y-6">
                <div className="space-y-2">
                  <Label htmlFor="settings-default-model">Default model</Label>
                  {models.length === 0 ? (
                    <p
                      id="settings-default-model"
                      className="rounded-md border border-dashed border-input px-3 py-2 text-xs text-muted-foreground"
                    >
                      No models found — is Ollama running?
                    </p>
                  ) : (
                    <Select
                      value={settings.selectedModel}
                      onValueChange={handleDefaultModel}
                    >
                      <SelectTrigger
                        id="settings-default-model"
                        aria-label="Default model"
                      >
                        <SelectValue placeholder="Select a model" />
                      </SelectTrigger>
                      <SelectContent>
                        {models.map((model) => (
                          <SelectItem key={model.id} value={model.id}>
                            {model.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Used for new chats. Existing chats keep the model they were
                    created with.
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="settings-system-prompt">System prompt</Label>
                  <Textarea
                    id="settings-system-prompt"
                    value={settings.systemPrompt}
                    onChange={handleSystemPrompt}
                    placeholder="You are a helpful assistant…"
                    className="min-h-[120px] resize-y"
                  />
                  <p className="text-xs text-muted-foreground">
                    Prepended to every conversation to steer the assistant&apos;s
                    behavior.
                  </p>
                </div>
              </TabsContent>

              {/* ---------------------------------------------------------- */}
              {/* Appearance: theme                                         */}
              {/* ---------------------------------------------------------- */}
              <TabsContent value="appearance" className="mt-0 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-1">
                    <Label>Theme</Label>
                    <p className="text-xs text-muted-foreground">
                      Choose light, dark, or follow your system.
                    </p>
                  </div>
                  <ThemeToggle />
                </div>
              </TabsContent>
            </div>
          </ScrollArea>
        </Tabs>

        <Separator />
        <div className="flex items-center justify-between px-6 py-4">
          <span className="text-sm text-muted-foreground">Ollama status</span>
          <HealthIndicator />
        </div>
      </DialogContent>
    </Dialog>
  );
}
