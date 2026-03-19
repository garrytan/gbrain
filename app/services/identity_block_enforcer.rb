# Enforce identity blocks (name/email blocklist) for a user.
#
# ═══ Enforcement flow ═══
#
#   IdentityBlockEnforcer.new(user, ip:, device_id:).enforce
#       │
#       ▼
#   IdentityBlock.match_user(user)
#       │
#       ├── no match ──▶ return false (no action)
#       │
#       └── match found
#             │
#             ├── 1. user.block! (CRITICAL — always runs)
#             │
#             ├── 2. DeviceBlock.create (best-effort, per-step rescue)
#             │
#             ├── 3. IpBlock.create (best-effort, per-step rescue)
#             │
#             └── 4. AdminAuditEvent.log! (best-effort)
#                     │
#                     ▼
#                 return true (caller should stealth-redirect)
#
class IdentityBlockEnforcer
  def initialize(user, ip:, device_id:)
    @user = user
    @ip = ip
    @device_id = device_id
  end

  # Returns true if enforcement occurred, false otherwise.
  # Callers should stealth-redirect on true (show normal success, no error).
  def enforce
    matches = IdentityBlock.match_user(@user)
    return false if matches.empty?

    blocker = matches.first.blocked_by
    match_summary = matches.map { |m| "#{m.block_type}: #{m.value}" }.join(", ")

    Rails.logger.warn("[IdentityBlockEnforcer] Blocking user ##{@user.id} (#{@user.email_address}) — matched: #{match_summary}")

    # 1. Block user account (critical — must succeed)
    @user.block!(by: blocker)

    # 2. Block device (best-effort)
    begin
      if @device_id.present?
        DeviceBlock.create!(
          device_id: @device_id,
          block_type: :block,
          reason: "Identity block match: #{match_summary}",
          blocked_by: blocker
        )
      end
    rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
      # Already blocked — no-op
    rescue => e
      Rails.logger.error("[IdentityBlockEnforcer] Device block failed for user ##{@user.id}: #{e.class}: #{e.message}")
    end

    # 3. Block IP (best-effort)
    begin
      if @ip.present?
        IpBlock.create!(
          ip_cidr: @ip,
          block_type: :block,
          reason: "Identity block match: #{match_summary}",
          blocked_by: blocker
        )
      end
    rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
      # Already blocked — no-op
    rescue => e
      Rails.logger.error("[IdentityBlockEnforcer] IP block failed for user ##{@user.id}: #{e.class}: #{e.message}")
    end

    # 4. Audit log (best-effort)
    # Can't use AdminAuditEvent.log! because there's no admin session during registration.
    # Create the record directly with the identity block creator as the admin user.
    begin
      AdminAuditEvent.create!(
        admin_user: blocker,
        action: "identity_block_enforced",
        target_user: @user,
        target_type: "User",
        target_id: @user.id,
        metadata: {
          matches: matches.map { |m| { type: m.block_type, value: m.value, reason: m.reason } },
          ip: @ip,
          device_id: @device_id&.first(8)
        },
        ip_address: @ip
      )
    rescue => e
      Rails.logger.error("[IdentityBlockEnforcer] Audit log failed for user ##{@user.id}: #{e.class}: #{e.message}")
    end

    true
  end
end
