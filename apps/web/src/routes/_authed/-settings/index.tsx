import { getRouteApi } from "@tanstack/react-router";
import { StaggerReveal } from "@/components/page-switcher/stagger-reveal";
import { AccessCard } from "./access-card";
import { AppearanceCard } from "./appearance-card";
import { AssistantCard } from "./assistant-card";
import { ChannelsCard } from "./channels-card";
import { DataCard } from "./data-card";
import { McpCard } from "./mcp-card";
import { PasskeysCard } from "./passkey";
import { AutoLockCard } from "./passkey/auto-lock-card";
import { ProviderKeysCard } from "./provider-keys-card";
import { UserCard } from "./user-card";
import { ValuationCard } from "./valuation-card";

const authedApi = getRouteApi("/_authed");

export function Settings() {
  const { user } = authedApi.useRouteContext();
  return (
    <StaggerReveal
      className="flex flex-col divide-y divide-border"
      itemClassName="py-8 first:pt-0 last:pb-0 sm:py-12"
    >
      <UserCard user={user} />
      <AppearanceCard />
      {/* Before passkeys: passkeys are now added only via the auto-lock toggle. */}
      <AutoLockCard />
      <PasskeysCard />
      <ProviderKeysCard />
      <AssistantCard />
      <ChannelsCard />
      <McpCard />
      <AccessCard />
      <ValuationCard />
      <DataCard />
    </StaggerReveal>
  );
}
