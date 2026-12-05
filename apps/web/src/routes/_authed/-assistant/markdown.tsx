import { CopyButton } from "@folio/ui";
import type { ComponentProps } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { type ChartSpec, parseChart } from "@/lib/core/assistant-chart";
import { useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { AnswerChart } from "./answer-chart";

// beUI has no Markdown renderer (its streaming response takes rendered children), so the
// assistant's text goes through react-markdown, styled with tokens only. Raw HTML stays text.

type Block = ExtraProps["node"];

/** The chart a fenced block tagged `chart` describes, if it is one. */
const chartIn = (block: Block): ChartSpec | null => {
  const code = block?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return null;
  const tags = code.properties.className;
  if (!Array.isArray(tags) || !tags.includes("language-chart")) return null;
  const body = code.children[0];
  return body?.type === "text" ? parseChart(body.value) : null;
};

/** A fenced block's own text, as written. */
const textIn = (block: Block): string => {
  const body = block?.children[0];
  const text = body?.type === "element" ? body.children[0] : undefined;
  return text?.type === "text" ? text.value.replace(/\n$/, "") : "";
};

/** Code as written, with a copy button in its corner; none while balances are hidden. */
function CodeBlock({ code, ...props }: ComponentProps<"pre"> & { code: string }) {
  const { hidden } = useBalancePrivacy();
  return (
    <div className="group/code relative">
      <pre
        {...props}
        className="overflow-x-auto rounded-xl bg-muted py-3 pr-12 pl-4 font-mono text-xs leading-relaxed"
      />
      {/* Copying would put on the clipboard what hide balances keeps off the screen. */}
      {hidden || code === "" ? null : (
        <CopyButton
          value={code}
          className="absolute top-2 right-2 size-7 justify-center border-transparent bg-muted px-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/code:opacity-100 pointer-coarse:opacity-100"
        />
      )}
    </div>
  );
}

const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-muted-foreground underline-offset-4 hover:decoration-foreground"
    />
  ),
  p: ({ node: _node, ...props }) => <p {...props} className="whitespace-pre-wrap" />,
  ul: ({ node: _node, ...props }) => (
    <ul {...props} className="flex list-disc flex-col gap-1 pl-5" />
  ),
  ol: ({ node: _node, ...props }) => (
    <ol {...props} className="flex list-decimal flex-col gap-1 pl-5" />
  ),
  h1: ({ node: _node, ...props }) => <h3 {...props} className="font-semibold text-base" />,
  h2: ({ node: _node, ...props }) => <h3 {...props} className="font-semibold text-base" />,
  h3: ({ node: _node, ...props }) => <h4 {...props} className="font-semibold text-sm" />,
  strong: ({ node: _node, ...props }) => <strong {...props} className="font-semibold" />,
  code: ({ node: _node, className, ...props }) =>
    className ? (
      <code {...props} className={className} />
    ) : (
      <code {...props} className="rounded-md bg-muted px-1 font-mono text-sm" />
    ),
  pre: ({ node, ...props }) => {
    // A block that is not a chart this page can draw stays the code it was written as.
    const chart = chartIn(node);
    return chart ? <AnswerChart chart={chart} /> : <CodeBlock code={textIn(node)} {...props} />;
  },
  table: ({ node: _node, ...props }) => (
    <div className="overflow-x-auto">
      <table {...props} className="w-full border-collapse text-sm tabular-nums" />
    </div>
  ),
  th: ({ node: _node, ...props }) => (
    <th {...props} className="border-border border-b px-2 py-1 text-left font-medium" />
  ),
  td: ({ node: _node, ...props }) => (
    <td {...props} className="border-border border-b px-2 py-1 align-top" />
  ),
};

/** What the assistant wrote, rendered as Markdown: links open in a new tab. */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 break-words" data-slot="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
