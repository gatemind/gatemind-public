ALTER TABLE `user_credentials` ADD `failed_sign_ins` int NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE `user_credentials` ADD `locked_until` timestamp(3);
