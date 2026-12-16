import { Empty } from "@cloudflare/kumo";
import { LockSimple } from "@phosphor-icons/react";

/** Terminal state for a signed-in account that cannot use the dashboard. */
export function AccountUnavailableNotice() {
  return (
    <Empty
      icon={<LockSimple size={24} />}
      title="This account can't access the dashboard"
      description="Verify your email or contact the person running this installation."
    />
  );
}
