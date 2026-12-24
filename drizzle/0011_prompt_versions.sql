CREATE TABLE `prompt_versions` (
	`prompt_id` text NOT NULL,
	`version` integer NOT NULL,
	`content` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL,
	`restored_from_version` integer,
	PRIMARY KEY(`prompt_id`, `version`)
);
--> statement-breakpoint
INSERT INTO `prompt_versions` (`prompt_id`, `version`, `content`, `source`, `created_at`)
SELECT `id`, 1, `content`, 'baseline', `updated_at`
FROM `prompts`
WHERE `id` NOT IN (
  'system_generic_code', 'instructions_generic_code', 'instructions_feedback_code',
  'system_review', 'instructions_review'
);
--> statement-breakpoint
CREATE TRIGGER `prompt_versions_no_update`
BEFORE UPDATE ON `prompt_versions`
BEGIN
  SELECT RAISE(ABORT, 'Prompt versions are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `prompt_versions_no_delete`
BEFORE DELETE ON `prompt_versions`
BEGIN
  SELECT RAISE(ABORT, 'Prompt versions are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `prompt_versions_no_replace`
BEFORE INSERT ON `prompt_versions`
WHEN EXISTS (
  SELECT 1 FROM `prompt_versions`
  WHERE `prompt_id` = NEW.`prompt_id` AND `version` = NEW.`version`
)
BEGIN
  SELECT RAISE(ABORT, 'Prompt versions are immutable');
END;
