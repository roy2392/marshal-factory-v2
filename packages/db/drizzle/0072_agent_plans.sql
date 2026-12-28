CREATE TABLE "agent_catalogs" (
	"revision" integer PRIMARY KEY NOT NULL,
	"catalog" jsonb NOT NULL,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_plans" (
	"job" text PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"plan" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_steps" (
	"turn" text PRIMARY KEY NOT NULL,
	"job" text NOT NULL,
	"position" integer NOT NULL,
	"agent" text NOT NULL,
	"harness" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_steps_job" ON "agent_steps" USING btree ("job");