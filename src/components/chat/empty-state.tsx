"use client";

import { useCallback } from "react";
import { motion } from "framer-motion";
import {
  Code2,
  GraduationCap,
  Lightbulb,
  PenLine,
  type LucideIcon,
} from "lucide-react";

import { useChatStore } from "@/store";
import { cn } from "@/utils";

interface ExamplePrompt {
  icon: LucideIcon;
  title: string;
  prompt: string;
}

const EXAMPLE_PROMPTS: ReadonlyArray<ExamplePrompt> = [
  {
    icon: Lightbulb,
    title: "Explain a concept",
    prompt: "Explain how large language models work, in simple terms.",
  },
  {
    icon: Code2,
    title: "Write some code",
    prompt:
      "Write a TypeScript function that debounces an async callback, with types.",
  },
  {
    icon: PenLine,
    title: "Draft something",
    prompt:
      "Draft a concise, friendly out-of-office email for a one-week vacation.",
  },
  {
    icon: GraduationCap,
    title: "Plan & learn",
    prompt:
      "Create a 7-day study plan to learn the basics of machine learning.",
  },
];

const container = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { staggerChildren: 0.06, delayChildren: 0.05 },
  },
} as const;

const item = {
  hidden: { opacity: 0, y: 8 },
  show: { opacity: 1, y: 0 },
} as const;

export function EmptyState() {
  const sendMessage = useChatStore((s) => s.sendMessage);
  const isStreaming = useChatStore((s) => s.isStreaming);

  const handlePrompt = useCallback(
    (prompt: string) => {
      if (isStreaming) return;
      void sendMessage(prompt);
    },
    [sendMessage, isStreaming],
  );

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
      <motion.div
        variants={container}
        initial="hidden"
        animate="show"
        className="flex w-full max-w-2xl flex-col items-center text-center"
      >
        <motion.div
          variants={item}
          className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-foreground/5 ring-1 ring-border"
        >
          <Lightbulb className="h-6 w-6 text-foreground" aria-hidden="true" />
        </motion.div>
        <motion.h1
          variants={item}
          className="text-2xl font-semibold tracking-tight"
        >
          Ollama Chat
        </motion.h1>
        <motion.p
          variants={item}
          className="mt-2 max-w-md text-sm text-muted-foreground"
        >
          Chat privately with your local models. Everything stays on your
          machine — pick a prompt below or just start typing.
        </motion.p>

        <motion.div
          variants={item}
          className="mt-8 grid w-full grid-cols-1 gap-3 sm:grid-cols-2"
        >
          {EXAMPLE_PROMPTS.map((example) => {
            const Icon = example.icon;
            return (
              <button
                key={example.title}
                type="button"
                onClick={() => handlePrompt(example.prompt)}
                disabled={isStreaming}
                className={cn(
                  "group flex flex-col gap-1 rounded-xl border border-border bg-card p-4 text-left transition-colors",
                  "hover:border-foreground/20 hover:bg-accent",
                  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  "disabled:cursor-not-allowed disabled:opacity-50",
                )}
              >
                <span className="flex items-center gap-2 text-sm font-medium">
                  <Icon
                    className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-foreground"
                    aria-hidden="true"
                  />
                  {example.title}
                </span>
                <span className="line-clamp-2 text-xs text-muted-foreground">
                  {example.prompt}
                </span>
              </button>
            );
          })}
        </motion.div>
      </motion.div>
    </div>
  );
}
