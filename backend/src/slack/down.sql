-- Rollback for the Slack inbox (backend/src/slack). Run by hand to remove the
-- feature's storage. Order matters: messages → channels → workspaces (FKs).
DROP TABLE IF EXISTS slack_messages;
DROP TABLE IF EXISTS slack_channels;
DROP TABLE IF EXISTS slack_workspaces;
DROP TABLE IF EXISTS slack_app;
