CREATE TABLE `sessions` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`user_id` varchar(64) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`last_seen_at` timestamp(3) NOT NULL,
	`idle_expires_at` timestamp(3) NOT NULL,
	`absolute_expires_at` timestamp(3) NOT NULL,
	`revoked_at` timestamp(3),
	CONSTRAINT `sessions_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `sessions_tenant_token_uq` UNIQUE(`tenant_id`,`token_hash`)
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD CONSTRAINT `sessions_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `sessions` ADD CONSTRAINT `sessions_user_fk` FOREIGN KEY (`tenant_id`,`user_id`) REFERENCES `users`(`tenant_id`,`id`) ON DELETE no action ON UPDATE no action;