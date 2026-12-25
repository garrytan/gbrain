**Saved-rule checks run even when the database answers their settings slowly.**

### Fixed
- The memory-moment check that applies saved rules before an action no longer treats a slow or failed database read of its two on/off settings as "off". It reads within the hook's existing deadline; when a setting cannot be read in time, the check runs anyway, and if the check itself cannot finish its result says so. A fast read of an explicitly disabled setting still turns it off.

<!-- behavior-change: pre_action_check_slow_setting -->
