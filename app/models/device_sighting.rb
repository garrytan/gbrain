# Links a device fingerprint to a user — records that this device
# was used by this user at least once.
#
# Unique per (device_fingerprint, user) — only the first sighting is stored.
# IP address captured at first sighting for forensic context.
class DeviceSighting < ApplicationRecord
  belongs_to :device_fingerprint
  belongs_to :user
end
