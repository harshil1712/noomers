import { CodeHighlighted, ShikiProvider } from "@cloudflare/kumo/code";

export function CodeBlock({ code, lang }: { code: string; lang: "html" | "js" }) {
  return (
    <ShikiProvider engine="javascript" languages={[lang]}>
      <CodeHighlighted
        code={code}
        lang={lang}
        className="[&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere"
      />
    </ShikiProvider>
  );
}
