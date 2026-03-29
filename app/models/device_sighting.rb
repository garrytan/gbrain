# Links a device fingerprint to a user — records that this device
# was used by this user at least once.
#
# Unique per (device_fingerprint, user) — only the first sighting is stored.
# IP address captured at first sighting for forensic context.
class DeviceSighting < ApplicationRecord
  # == Data Documentation ==
  # Records when a device fingerprint is seen, linking devices to users and IPs.
  #
  # == Key Columns ==
  # device_fingerprint_id: integer.
  # user_id: integer.
  # ip_address: string (nullable).

  belongs_to :device_fingerprint
  belongs_to :user
end
