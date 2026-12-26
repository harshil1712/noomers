import { Button } from "@cloudflare/kumo";
import { CopySimple } from "@phosphor-icons/react";
import { installPrompt, trackerSnippet } from "../../lib/tracker-snippet";
import { toast } from "../../lib/toast";
import { CodeBlock } from "../code-block";

export function TrackerSnippetBlock({ siteId }: { siteId: string }) {
  const snippet = trackerSnippet(siteId, location.origin);
  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Couldn't copy", "Allow clipboard access in your browser and try again.");
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <CodeBlock code={snippet} lang="html" />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          icon={<CopySimple size={14} />}
          onClick={() => void copy(snippet, "Snippet")}
        >
          Copy snippet
        </Button>
        <Button
          variant="secondary"
          size="sm"
          icon={<CopySimple size={14} />}
          onClick={() => void copy(installPrompt(siteId, location.origin), "Prompt")}
        >
          Copy prompt for coding agent
        </Button>
      </div>
    </div>
  );
}
