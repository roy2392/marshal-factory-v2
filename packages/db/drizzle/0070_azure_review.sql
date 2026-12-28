ALTER TABLE "azure_runs" ADD COLUMN "review" jsonb;--> statement-breakpoint
ALTER TABLE "azure_runs" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "azure_runs" ADD COLUMN "reviewed_at" timestamp with time zone;