**Foreground `gbrain dream` can consolidate readable pages even when another source is owner-only.**

### Fixed
- Run connected foreground dreams in the engine's scope so visibility checks can use the database's schema version. This prevents false `page_not_found` errors without relaxing private or owner-only access checks (#11469).
