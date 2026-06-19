"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useTheme } from "next-themes";
import { Check, Copy, Download } from "lucide-react";
import { oneDark, oneLight } from "react-syntax-highlighter/dist/esm/styles/prism";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { cn } from "@/utils";

/**
 * The Prism highlighter is the heaviest dependency in the markdown stack, so we
 * lazy-load it via `next/dynamic`. Until it resolves (and as a hard fallback if
 * it ever fails) we render a plain, styled `<pre>` so code is always readable.
 */
const SyntaxHighlighter = dynamic(
  // PrismAsync auto-loads each grammar on demand, so we don't have to register
  // languages by hand (PrismAsyncLight ships with none and would render plain).
  () => import("react-syntax-highlighter").then((mod) => mod.PrismAsync),
  {
    ssr: false,
    loading: () => null,
  },
);

interface CodeBlockProps {
  language?: string;
  value: string;
}

/**
 * Map a fenced-code language hint to a sensible download file extension. Falls
 * back to `.txt` for anything we don't explicitly recognise.
 */
const EXTENSION_BY_LANGUAGE: Record<string, string> = {
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  javascript: "js",
  js: "js",
  jsx: "jsx",
  json: "json",
  python: "py",
  py: "py",
  ruby: "rb",
  rb: "rb",
  rust: "rs",
  rs: "rs",
  go: "go",
  golang: "go",
  java: "java",
  kotlin: "kt",
  kt: "kt",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  cs: "cs",
  csharp: "cs",
  php: "php",
  html: "html",
  xml: "xml",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  sql: "sql",
  bash: "sh",
  sh: "sh",
  shell: "sh",
  zsh: "sh",
  powershell: "ps1",
  ps1: "ps1",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  markdown: "md",
  md: "md",
  dockerfile: "dockerfile",
  graphql: "graphql",
  mermaid: "mmd",
  diff: "diff",
  text: "txt",
  plaintext: "txt",
};

function extensionForLanguage(language?: string): string {
  if (!language) return "txt";
  const key = language.toLowerCase();
  return EXTENSION_BY_LANGUAGE[key] ?? "txt";
}

function labelForLanguage(language?: string): string {
  if (!language) return "text";
  return language.toLowerCase();
}

function CodeBlockImpl({ language, value }: CodeBlockProps): React.JSX.Element {
  const { resolvedTheme } = useTheme();
  const { copied, copy } = useCopyToClipboard();
  const [mounted, setMounted] = React.useState(false);

  // Avoid an SSR/client theme mismatch: `resolvedTheme` is undefined on the
  // server, so we only commit to a Prism style after the first client paint.
  React.useEffect(() => {
    setMounted(true);
  }, []);

  const isDark = resolvedTheme === "dark";
  const prismStyle = isDark ? oneDark : oneLight;
  const label = labelForLanguage(language);

  const handleCopy = React.useCallback(() => {
    void copy(value).then(() => {
      toast.success("Copied to clipboard");
    });
  }, [copy, value]);

  const handleDownload = React.useCallback(() => {
    try {
      const extension = extensionForLanguage(language);
      const blob = new Blob([value], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `snippet.${extension}`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
      toast.success(`Downloaded snippet.${extension}`);
    } catch {
      toast.error("Download failed");
    }
  }, [language, value]);

  return (
    <div className="my-4 overflow-hidden rounded-lg border border-border bg-[hsl(var(--muted))]">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-[hsl(var(--muted))] px-3 py-1.5">
        <span className="select-none font-mono text-xs font-medium text-muted-foreground">
          {label}
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={handleCopy}
            aria-label={copied ? "Copied" : "Copy code"}
            title="Copy"
          >
            {copied ? (
              <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 text-muted-foreground hover:text-foreground"
            onClick={handleDownload}
            aria-label="Download code"
            title="Download"
          >
            <Download className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="scrollbar-thin overflow-x-auto text-sm">
        {mounted ? (
          <SyntaxHighlighter
            language={label}
            style={prismStyle}
            showLineNumbers
            wrapLongLines={false}
            PreTag="div"
            customStyle={{
              margin: 0,
              padding: "0.875rem 1rem",
              background: "transparent",
              fontSize: "0.8125rem",
              lineHeight: "1.5rem",
            }}
            codeTagProps={{
              style: {
                fontFamily:
                  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              },
            }}
            lineNumberStyle={{
              minWidth: "2.5em",
              paddingRight: "1em",
              opacity: 0.4,
              userSelect: "none",
            }}
          >
            {value}
          </SyntaxHighlighter>
        ) : (
          <pre
            className={cn(
              "m-0 px-4 py-3.5 font-mono text-[0.8125rem] leading-6",
              "text-foreground",
            )}
          >
            <code>{value}</code>
          </pre>
        )}
      </div>
    </div>
  );
}

export const CodeBlock = React.memo(CodeBlockImpl);
CodeBlock.displayName = "CodeBlock";
