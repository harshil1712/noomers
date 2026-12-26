import { Button } from "@cloudflare/kumo";
import { CopySimple } from "@phosphor-icons/react";
import { installPrompt, trackerSnippet } from "../../lib/tracker-snippet";
import { toast } from "../../lib/toast";

export function TrackerSnippetBlock({ siteId }: { siteId: string }) {
  const snippet = trackerSnippet(siteId, location.origin);
  const prompt = installPrompt(siteId, location.origin);
  const copy = async (text: string, success: string, failureHint: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(success);
    } catch {
      toast.error("Couldn't copy", failureHint);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <pre className="whitespace-pre-wrap break-all rounded-md bg-kumo-tint p-3 font-mono text-xs leading-relaxed">
        {snippet}
      </pre>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          icon={<CopySimple size={14} />}
          onClick={() =>
            void copy(snippet, "Snippet copied", "Select the snippet and copy it manually.")
          }
        >
          Copy snippet
        </Button>
        <Button
          variant="secondary"
          size="sm"
          icon={<CopySimple size={14} />}
          onClick={() =>
            void copy(
              prompt,
              "Prompt copied",
              "Allow clipboard access in your browser and try again.",
            )
          }
        >
          Copy prompt for coding agent
        </Button>
      </div>
    </div>
  );
}
