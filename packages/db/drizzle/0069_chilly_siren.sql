CREATE TABLE "azure_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task" text NOT NULL,
	"args" jsonb NOT NULL,
	"dedupe" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease" uuid,
	"available" timestamp with time zone DEFAULT now() NOT NULL,
	"publish_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "azure_runs_dedupe_unique" UNIQUE("dedupe"),
	CONSTRAINT "azure_run_state" CHECK ("azure_runs"."state" in ('pending','running','failed','succeeded','canceled'))
);
--> statement-breakpoint
CREATE TABLE "azure_sandboxes" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"remote" text NOT NULL,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	"ended" timestamp with time zone,
	CONSTRAINT "azure_sandboxes_remote_unique" UNIQUE("remote")
);
--> statement-breakpoint
CREATE TABLE "azure_turns" (
	"turn" text PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"created" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "azure_turns_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
CREATE INDEX "azure_publish" ON "azure_runs" USING btree ("publish_at") WHERE "azure_runs"."state" in ('pending','running');--> statement-breakpoint
CREATE INDEX "azure_sandbox_name" ON "azure_sandboxes" USING btree ("name");