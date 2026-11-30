CREATE TABLE `user_backup_codes` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`user_id` varchar(64) NOT NULL,
	`code_hash` varchar(64) NOT NULL,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`used_at` timestamp(3),
	CONSTRAINT `user_backup_codes_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `user_backup_codes_tenant_user_hash_uq` UNIQUE(`tenant_id`,`user_id`,`code_hash`)
);
--> statement-breakpoint
CREATE TABLE `user_totp` (
	`tenant_id` varchar(64) NOT NULL,
	`id` varchar(64) NOT NULL,
	`user_id` varchar(64) NOT NULL,
	`secret_envelope` varchar(512) NOT NULL,
	`status` varchar(16) NOT NULL,
	`last_used_step` bigint,
	`created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`confirmed_at` timestamp(3),
	CONSTRAINT `user_totp_pk` PRIMARY KEY(`tenant_id`,`id`),
	CONSTRAINT `user_totp_tenant_user_uq` UNIQUE(`tenant_id`,`user_id`)
);
--> statement-breakpoint
ALTER TABLE `user_backup_codes` ADD CONSTRAINT `user_backup_codes_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_backup_codes` ADD CONSTRAINT `user_backup_codes_user_fk` FOREIGN KEY (`tenant_id`,`user_id`) REFERENCES `users`(`tenant_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_totp` ADD CONSTRAINT `user_totp_tenant_fk` FOREIGN KEY (`tenant_id`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_totp` ADD CONSTRAINT `user_totp_user_fk` FOREIGN KEY (`tenant_id`,`user_id`) REFERENCES `users`(`tenant_id`,`id`) ON DELETE no action ON UPDATE no action;