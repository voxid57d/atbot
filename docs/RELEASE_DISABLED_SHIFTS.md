# Disabled employees no longer create payroll issues — 21 November 2026

## Behavior

- Disabling an employee cancels their regular shifts from the disable date on. Days with recorded attendance stay frozen. Re-enabling regenerates the shifts from the weekly schedule.
- Loading schedules or payroll also cancels any regular shift stored outside the employee's employment dates, so shifts created before this release are cleaned up the next time that range is opened.
- Payroll never raises "Scheduled day has no attendance" for dates before activation or on/after deactivation. Disabled employees still appear in the payroll of the month they left, for the days they worked.
- At release, production held 43 such shifts (29 already past) for two disabled employees in November. They clear when November payroll or the affected schedules are next opened; no manual database edit was made.

## Verification

- New tests: disable/re-enable cancels and restores upcoming shifts; payroll stops flagging days after deactivation and cancels those shifts.
- Typecheck and build passed. Suite: 318 of 320 passed. The two failures fail identically without this change: `flags forgotten sessions…` (time of day, noted in the previous release) and the cashier bonus test `includes extended hours…` (its final check on the previous month depends on today's date).
- Release config, dry run, `verify-production`, `verify-security` and the D1 foreign-key check passed. No pending migrations.
- Deployed from the working tree, which also carried the uncommitted work already live since 11 November (client failure reports, smart placement).

## Release record

- Private backup: `backups/disabled-shifts-20261121-144957/database.sql`, 4,847,423 bytes, SHA-256 `9BA49B9B554E1C6F42500F7BC45A15490145496CC52CA0F090F3908472660A18`.
- Rollback target: `fe3fbdb4-259e-4981-96e3-68201a1cf82e`. Current: `6b5583c2-15c7-4294-8b40-ab958437a8f8`.
