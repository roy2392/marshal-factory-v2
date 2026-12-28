CREATE TABLE "azure_policies" (
	"revision" integer PRIMARY KEY NOT NULL,
	"policy" jsonb NOT NULL,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repos" DROP CONSTRAINT "repos_default_harness";--> statement-breakpoint
ALTER TABLE "settings" DROP CONSTRAINT "settings_default_harness";--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_default_harness" CHECK ("repos"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'copilot'));--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_default_harness" CHECK ("settings"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'copilot'));