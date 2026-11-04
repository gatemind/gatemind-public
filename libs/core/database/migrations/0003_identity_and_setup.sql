CREATE TABLE `setup_tokens` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`expires_at` timestamp(3) NOT NULL,
	`consumed_at` timestamp(3),
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `setup_tokens_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `setup_tokens_tenant_hash_uq` UNIQUE(`tenant_id`,`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `user_credentials` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`user_id` varchar(64) NOT NULL,
	`type` varchar(16) NOT NULL,
	`secret` varchar(512) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `user_credentials_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `user_credentials_tenant_user_type_uq` UNIQUE(`tenant_id`,`user_id`,`type`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`email` varchar(254) NOT NULL,
	`role` varchar(16) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `users_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `users_tenant_email_uq` UNIQUE(`tenant_id`,`email`)
);
--> statement-breakpoint
ALTER TABLE `setup_tokens` ADD CONSTRAINT `setup_tokens_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_credentials` ADD CONSTRAINT `user_credentials_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_credentials` ADD CONSTRAINT `user_credentials_user_fk` FOREIGN KEY (`tenant_id`,`user_id`) REFERENCES `users`(`tenant_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;