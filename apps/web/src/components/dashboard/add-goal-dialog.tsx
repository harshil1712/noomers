import { useState, type FormEvent } from "react";
import { Button, Dialog, Input, Text } from "@cloudflare/kumo";
import { X } from "@phosphor-icons/react";
import { dashboardApi, type DashboardQuery } from "../../lib/dashboard-api";
import { toast } from "../../lib/toast";
import { FormError } from "../form-error";
import { PageOrEventInput, usePageEventSuggestions } from "./page-or-event-input";

export function AddGoalDialog({ query, onAdded }: { query: DashboardQuery; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        render={
          <Button variant="secondary" size="sm">
            Add goal
          </Button>
        }
      />
      <Dialog className="p-6">
        {open && (
          <AddGoalForm
            query={query}
            onDone={() => {
              setOpen(false);
              onAdded();
            }}
          />
        )}
      </Dialog>
    </Dialog.Root>
  );
}

function AddGoalForm({ query, onDone }: { query: DashboardQuery; onDone: () => void }) {
  const suggestions = usePageEventSuggestions(query);
  const [value, setValue] = useState("");
  const [currency, setCurrency] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);

  const trimmed = value.trim();
  const isEvent = trimmed !== "" && !trimmed.startsWith("/");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setPending(true);
    try {
      await dashboardApi.createGoal(query.site, {
        type: isEvent ? "event" : "pageview",
        value: trimmed,
        currency: isEvent && currency.trim() ? currency.trim() : undefined,
      });
      toast.success("Goal added");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add the goal.");
      setAttempt((n) => n + 1);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <div className="mb-4 flex items-start justify-between gap-4">
        <Dialog.Title className="min-w-0 break-words">Add a goal</Dialog.Title>
        <Dialog.Close
          disabled={pending}
          aria-label="Close"
          render={(props) => (
            <Button
              {...props}
              variant="ghost"
              size="sm"
              icon={<X size={16} />}
              aria-label="Close"
            />
          )}
        />
      </div>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <Dialog.Description>
          Count how many visitors reach a page or send an event.
        </Dialog.Description>
        <div>
          <PageOrEventInput
            label="Page or event"
            value={value}
            onChange={(v) => {
              setValue(v);
              setError("");
            }}
            suggestions={suggestions}
          />
          <Text variant="secondary" size="sm" DANGEROUS_className="mt-1 block">
            Pages start with /, anything else is an event name. End a page with * to match
            everything under it, like /blog/*.
          </Text>
        </div>
        {isEvent && (
          <Input
            label="Revenue currency (optional)"
            placeholder="USD"
            description="Adds up revenue from events sent in this currency."
            maxLength={3}
            value={currency}
            onChange={(e) => {
              setCurrency(e.target.value);
              setError("");
            }}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
          />
        )}
        <FormError message={error} attempt={attempt} />
        <div className="flex justify-end">
          <Button variant="primary" type="submit" loading={pending} disabled={!trimmed}>
            Add goal
          </Button>
        </div>
      </form>
    </>
  );
}
