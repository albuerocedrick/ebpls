-- ---------------------------------------------------------------
-- Migration: 064_email_trigger_enum_sync.sql
-- Purpose:   Sync public.email_trigger_event ENUM with all active
--            EMAIL_TRIGGERS constants so every dispatched email is
--            recorded in public.email_notifications.
-- ---------------------------------------------------------------

ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'APPLICATION_UNDER_REVIEW';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'APPLICATION_APPROVED';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'CERT_READY_NOTIFICATION';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'CORRECTION_APPROVED';
ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'CORRECTION_REJECTED';
