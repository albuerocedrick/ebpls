INSERT INTO public.system_settings (key, value, description) VALUES
    ('MAYORS_FEE_AMOUNT', '0', 'Scheduled Mayor’s Permit Fee amount in PHP'),
    ('MAYORS_FEE_EFFECTIVE_DATE', '', 'Effective date for the scheduled Mayor’s Permit Fee, in YYYY-MM-DD format'),
    ('MAYORS_FEE_NOTICE', 'The Mayor’s Permit Fee will change on the effective date shown.', 'Public notice displayed for the scheduled Mayor’s Permit Fee')
ON CONFLICT (key) DO NOTHING;
