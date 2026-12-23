CREATE TABLE `FormCollabState` (
	`formId` varchar(128) NOT NULL,
	`state` longblob NOT NULL,
	`contentVersion` int NOT NULL,
	CONSTRAINT `FormCollabState_formId` PRIMARY KEY(`formId`)
);
--> statement-breakpoint
ALTER TABLE `FormCollabState` ADD CONSTRAINT `FormCollabState_formId_Form_id_fk` FOREIGN KEY (`formId`) REFERENCES `Form`(`id`) ON DELETE cascade ON UPDATE no action;