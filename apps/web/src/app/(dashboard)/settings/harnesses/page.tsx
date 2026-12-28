import { HARNESSES, isLiveLogin, isLoginProviderId, PROVIDER_IDS } from "@factory/core";
import { latestLogins, listConnections } from "@factory/db";
import { ProviderCard } from "@/components/connect/harness-card";
import { LoginPoller } from "@/components/connect/login-panel";
import { SettingsHeader } from "@/components/kit/settings";
import { settingsSection } from "@/components/settings/sections";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";
import { noticeOf } from "./result";
import { pageTitle } from "@/lib/page-title";

export const metadata = pageTitle("Harnesses", "Settings");

export const dynamic = "force-dynamic";

export default async function HarnessesPage({ searchParams }: { searchParams: Promise<{ result?: string | string[]; provider?: string | string[] }> }) {
  await requireCan("change_settings");
  if (process.env.FACTORY_PLATFORM === "azure") {
    return (
      <>
        <SettingsHeader title="Harnesses" description="The staging route is managed by the factory." />
        <section className="space-y-2 rounded-xl border bg-card p-5 text-sm">
          <h2 className="font-medium">Claude Code · Sonnet 5.5</h2>
          <p>GitHub Copilot via private LiteLLM · GitHub App authentication</p>
          <p className="text-muted-foreground">Claude Code runs focused Bun tests in an isolated Azure ACA sandbox. PR publication requires owner review.</p>
        </section>
      </>
    );
  }
  const { result, provider } = await searchParams;
  const notice = noticeOf(result, provider);
  const [connectionRows, loginRows] = await Promise.all([listConnections(db().db), latestLogins(db().db)]);
  const connections = new Map(connectionRows.map((row) => [row.provider, row]));
  const logins = new Map(loginRows.map((row) => [row.provider, row]));
  const now = new Date();
  const { label, description } = settingsSection("/settings/harnesses");
  return (
    <>
      <SettingsHeader title={label} description={description} />
      <LoginPoller open={loginRows.some((login) => isLiveLogin(login, now))} />
      <div className="flex flex-col gap-4">
        {notice ? (
          <p role="status" className="rounded-xl border bg-card px-4 py-3 text-sm">
            {notice}
          </p>
        ) : null}
        {PROVIDER_IDS.map((id) => (
          <ProviderCard key={id} spec={HARNESSES[id]} provider={id} connection={connections.get(id) ?? null} login={isLoginProviderId(id) ? (logins.get(id) ?? null) : null} now={now} />
        ))}
      </div>
    </>
  );
}
