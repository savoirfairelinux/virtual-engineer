CREATE TABLE `agent_mcp_servers` (
	`agent_id` text NOT NULL,
	`mcp_server_id` text NOT NULL,
	`allow_write` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`agent_id`, `mcp_server_id`),
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mcp_server_id`) REFERENCES `mcp_servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_agent_mcp_servers_server` ON `agent_mcp_servers` (`mcp_server_id`);--> statement-breakpoint
CREATE TABLE `mcp_servers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`transport` text DEFAULT 'http' NOT NULL,
	`url` text NOT NULL,
	`headers_json` text DEFAULT '{}' NOT NULL,
	`tools_json` text DEFAULT '[]' NOT NULL,
	`coding_access` text DEFAULT 'read' NOT NULL,
	`review_access` text DEFAULT 'read' NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_mcp_servers_name` ON `mcp_servers` (`name`);