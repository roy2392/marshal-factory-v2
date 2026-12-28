CREATE TABLE "agent_archive" (
	"turn" text NOT NULL,
	"month" text NOT NULL,
	"agent" text,
	"repo" text NOT NULL,
	"harness" text NOT NULL,
	"calls" integer NOT NULL,
	"nano" bigint NOT NULL,
	CONSTRAINT "agent_archive_month_turn_pk" PRIMARY KEY("month","turn")
);
