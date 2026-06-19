"use client";

import * as React from "react";
import { useTheme } from "next-themes";

import { CodeBlock } from "@/components/markdown/code-block";
import { cn } from "@/utils";

interface MermaidDiagramProps {
  chart: string;
}

type RenderState =
  | { status: "loading" }
  | { status: "ready"; svg: string }
  | { status: "error" };

/**
 * Renders a Mermaid diagram to inline SVG. Mermaid is a large, browser-only
 * dependency, so it is imported dynamically (never on the server). On any parse
 * or render failure we degrade gracefully to the raw source via `CodeBlock`.
 *
 * The diagram re-renders whenever the chart source or the active theme changes.
 */
function MermaidDiagramImpl({ chart }: MermaidDiagramProps): React.JSX.Element {
  const { resolvedTheme } = useTheme();
  const reactId = React.useId();
  // Mermaid ids must be valid CSS selectors; strip React's colon delimiters.
  const diagramId = React.useMemo(
    () => `mermaid-${reactId.replace(/[^a-zA-Z0-9-]/g, "")}`,
    [reactId],
  );

  const [state, setState] = React.useState<RenderState>({ status: "loading" });

  React.useEffect(() => {
    let cancelled = false;
    const source = chart.trim();

    if (!source) {
      setState({ status: "error" });
      return;
    }

    setState({ status: "loading" });

    void (async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: resolvedTheme === "dark" ? "dark" : "default",
          fontFamily:
            "ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif",
        });

        // `parse` throws on invalid syntax before we attempt a full render.
        await mermaid.parse(source);
        const { svg } = await mermaid.render(diagramId, source);

        if (!cancelled) {
          setState({ status: "ready", svg });
        }
      } catch {
        if (!cancelled) {
          setState({ status: "error" });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [chart, resolvedTheme, diagramId]);

  if (state.status === "error") {
    return <CodeBlock language="mermaid" value={chart} />;
  }

  if (state.status === "loading") {
    return (
      <div
        className="my-4 flex min-h-[8rem] items-center justify-center rounded-lg border border-border bg-[hsl(var(--muted))] p-4"
        role="status"
        aria-label="Rendering diagram"
      >
        <span className="text-sm text-muted-foreground">Rendering diagram…</span>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "scrollbar-thin my-4 overflow-x-auto rounded-lg border border-border",
        "bg-[hsl(var(--muted))] p-4 text-center [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full",
      )}
      role="img"
      aria-label="Mermaid diagram"
      // SVG is produced by Mermaid with securityLevel "strict" (scripts/HTML
      // sanitised), so this is safe to inject.
      dangerouslySetInnerHTML={{ __html: state.svg }}
    />
  );
}

export const MermaidDiagram = React.memo(MermaidDiagramImpl);
MermaidDiagram.displayName = "MermaidDiagram";
