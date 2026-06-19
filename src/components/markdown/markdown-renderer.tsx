"use client";

import * as React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";

import { CodeBlock } from "@/components/markdown/code-block";
import { MermaidDiagram } from "@/components/markdown/mermaid-diagram";
import { cn } from "@/utils";

interface MarkdownRendererProps {
  content: string;
}

/** Extract a fenced-code language from a `language-xxx` className. */
function languageFromClassName(className?: string): string | undefined {
  if (!className) return undefined;
  const match = /language-([\w+-]+)/.exec(className);
  return match?.[1];
}

/** Flatten react-markdown's `children` for a code node into a plain string. */
function nodeToString(children: React.ReactNode): string {
  if (children === null || children === undefined) return "";
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(nodeToString).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(children)) {
    return nodeToString(children.props.children);
  }
  return "";
}

/**
 * The custom element map. In react-markdown v9 there is no `inline` prop on
 * `code` — we distinguish inline code (no language class, single line) from a
 * fenced block (has a `language-*` class or contains newlines) ourselves.
 */
const markdownComponents: Components = {
  code({ className, children, ...props }) {
    const language = languageFromClassName(className);
    const raw = nodeToString(children);
    const isMultiline = raw.includes("\n");
    const isBlock = Boolean(language) || isMultiline;

    if (!isBlock) {
      return (
        <code
          className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground"
          {...props}
        >
          {children}
        </code>
      );
    }

    // Strip a single trailing newline that markdown adds to fenced blocks.
    const value = raw.replace(/\n$/, "");

    if (language === "mermaid") {
      return <MermaidDiagram chart={value} />;
    }

    return <CodeBlock language={language} value={value} />;
  },

  // `pre` wraps fenced code; our CodeBlock already supplies its own container,
  // so we pass through children without an extra <pre> wrapper.
  pre({ children }) {
    return <>{children}</>;
  },

  p({ children }) {
    return <p className="my-3 leading-7 first:mt-0 last:mb-0">{children}</p>;
  },

  a({ children, href }) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="font-medium text-primary underline underline-offset-4 hover:opacity-80"
      >
        {children}
      </a>
    );
  },

  h1({ children }) {
    return (
      <h1 className="mb-3 mt-6 scroll-m-20 text-2xl font-semibold tracking-tight first:mt-0">
        {children}
      </h1>
    );
  },
  h2({ children }) {
    return (
      <h2 className="mb-3 mt-6 scroll-m-20 border-b border-border pb-1.5 text-xl font-semibold tracking-tight first:mt-0">
        {children}
      </h2>
    );
  },
  h3({ children }) {
    return (
      <h3 className="mb-2 mt-5 scroll-m-20 text-lg font-semibold tracking-tight first:mt-0">
        {children}
      </h3>
    );
  },
  h4({ children }) {
    return (
      <h4 className="mb-2 mt-4 scroll-m-20 text-base font-semibold tracking-tight first:mt-0">
        {children}
      </h4>
    );
  },
  h5({ children }) {
    return (
      <h5 className="mb-2 mt-4 text-sm font-semibold tracking-tight first:mt-0">
        {children}
      </h5>
    );
  },
  h6({ children }) {
    return (
      <h6 className="mb-2 mt-4 text-sm font-semibold tracking-tight text-muted-foreground first:mt-0">
        {children}
      </h6>
    );
  },

  ul({ children }) {
    return (
      <ul className="my-3 ml-6 list-disc space-y-1.5 marker:text-muted-foreground [&>li]:pl-1">
        {children}
      </ul>
    );
  },
  ol({ children }) {
    return (
      <ol className="my-3 ml-6 list-decimal space-y-1.5 marker:text-muted-foreground [&>li]:pl-1">
        {children}
      </ol>
    );
  },
  li({ children }) {
    return <li className="leading-7">{children}</li>;
  },

  blockquote({ children }) {
    return (
      <blockquote className="my-4 border-l-2 border-border pl-4 italic text-muted-foreground">
        {children}
      </blockquote>
    );
  },

  hr() {
    return <hr className="my-6 border-border" />;
  },

  table({ children }) {
    return (
      <div className="scrollbar-thin my-4 w-full overflow-x-auto rounded-lg border border-border">
        <table className="w-full border-collapse text-sm">{children}</table>
      </div>
    );
  },
  thead({ children }) {
    return <thead className="bg-muted/60">{children}</thead>;
  },
  tbody({ children }) {
    return <tbody>{children}</tbody>;
  },
  tr({ children }) {
    return (
      <tr className="border-b border-border last:border-0">{children}</tr>
    );
  },
  th({ children, style }) {
    return (
      <th
        className="px-3 py-2 text-left font-semibold"
        style={style}
      >
        {children}
      </th>
    );
  },
  td({ children, style }) {
    return (
      <td className="border-t border-border px-3 py-2 align-top" style={style}>
        {children}
      </td>
    );
  },

  img({ src, alt }) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={typeof src === "string" ? src : undefined}
        alt={alt ?? ""}
        className="my-4 max-w-full rounded-lg border border-border"
        loading="lazy"
      />
    );
  },

  strong({ children }) {
    return <strong className="font-semibold">{children}</strong>;
  },
  em({ children }) {
    return <em className="italic">{children}</em>;
  },
};

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

function MarkdownRendererImpl({
  content,
}: MarkdownRendererProps): React.JSX.Element {
  return (
    <div
      className={cn(
        "text-sm text-foreground",
        "break-words [overflow-wrap:anywhere]",
      )}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

export const MarkdownRenderer = React.memo(MarkdownRendererImpl);
MarkdownRenderer.displayName = "MarkdownRenderer";
