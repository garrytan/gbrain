# Stores non-destructive highlight data for an image.
# The original ContentMedia is NEVER modified — highlights are stored
# as structured JSON regions, and composited images are generated on demand.
#
# ┌─────────────────────────────────────────────────┐
# │              HighlightSet Lifecycle              │
# ├─────────────────────────────────────────────────┤
# │                                                 │
# │  Upload image   ┌──────────┐   analyze          │
# │  + OCR       ──>│ ocr_data │ ──────────>        │
# │                 │ cached   │  (re-run    ┌─────┐│
# │                 └──────────┘   anytime)  │opts ││
# │                                          └──┬──┘│
# │                                   pick opt  │   │
# │                                             ▼   │
# │                                     ┌──────────┐│
# │        manual edit ────────────────>│ active_  ││
# │        switch option ──────────────>│ regions  ││
# │                                     │ (working ││
# │                                     │  state)  ││
# │                                     └────┬─────┘│
# │                                          │      │
# │                                composite │      │
# │                                          ▼      │
# │                                 NEW ContentMedia│
# │                                 (composited)    │
# └─────────────────────────────────────────────────┘
#
# Multiple HighlightSets per image allowed (different intents/contexts).
# active_regions is the single source of truth for what's highlighted.
# analyze can be re-run anytime — replaces options, user picks again.
#
class HighlightSet < ApplicationRecord
  belongs_to :content_media
  belongs_to :user

  validates :content_media, presence: true
  validates :user, presence: true
end
