# Generates the daily IP block report data.
#
# ═══ Report flow ═══
#
#   generate
#       │
#       ├── blocked_ip_summary     ──▶ per active block: hit count, GeoIP, affected users
#       │                                 Flag as potential false positive if approved members match
#       │
#       ├── block_candidates       ──▶ IPs throttled 5+ times (from Redis), with known users
#       │
#       ├── device_alerts          ──▶ blocked users whose device appeared on new accounts in 24h
#       │
#       ├── identity_enforcements  ──▶ identity block enforcement events in last 24h
#       │
#       └── allowlist_summary      ──▶ active allowlist entries
#
#   Skips email if no blocks AND no candidates AND no alerts AND no enforcements.
#
class IpBlockReportService
  THROTTLE_THRESHOLD = 5 # minimum throttle count to suggest blocking

  def generate
    {
      date: Date.current,
      blocked_summary: blocked_ip_summary,
      block_candidates: block_candidates,
      device_alerts: device_alerts,
      identity_enforcements: identity_enforcements,
      allowlist: allowlist_summary,
      total_hits: total_hits_24h
    }
  end

  def should_send?
    report = generate
    report[:blocked_summary].any? || report[:block_candidates].any? ||
      report[:device_alerts].any? || report[:identity_enforcements].any?
  end

  private

  def blocked_ip_summary
    blocks = IpBlock.blocks.includes(:blocked_by).to_a
    return [] if blocks.empty?

    hit_counts = IpBlock::HitCounter.counts_for(blocks.map(&:id), hours: 24)
    affected = IpBlock.affected_users_by_block(blocks.map(&:id))

    blocks.map do |block|
      ip_str = block.ip_cidr.to_s
      geo = GeoipService.lookup(ip_str)
      users = affected[block.id] || []
      approved_members = users.select { |u| u.membership&.active? }

      {
        id: block.id,
        ip_cidr: format_cidr(block.ip_cidr),
        reason: block.reason,
        blocked_by: block.blocked_by&.name || block.blocked_by&.email_address,
        created_at: block.created_at,
        expires_at: block.expires_at,
        hits_24h: hit_counts[block.id] || 0,
        location: geo ? [geo[:city], geo[:country]].compact.join(", ") : nil,
        affected_user_count: users.size,
        affected_users: users.first(5).map { |u| { id: u.id, name: u.name, email: u.email_address, blocked: u.blocked? } },
        false_positive: approved_members.any?,
        false_positive_users: approved_members.map { |u| { name: u.name, email: u.email_address } }
      }
    end.sort_by { |b| -(b[:hits_24h]) }
  end

  def block_candidates
    candidates = []
    begin
      REDIS_POOL.with do |r|
        # Read 24 hourly keys for a precise 24h window (matching HitCounter pattern).
        now = Time.current
        keys = 24.times.map { |i| "ip_block:throttle_counts:#{(now - i.hours).strftime('%Y-%m-%d:%H')}" }
        counts = keys.each_with_object(Hash.new(0)) do |key, acc|
          r.hgetall(key).each { |ip, n| acc[ip] += n.to_i }
        end
        counts.each do |ip, count|
          next if count < THROTTLE_THRESHOLD
          next if IpBlock.blocked?(ip)

          geo = GeoipService.lookup(ip)
          users = User.where(last_sign_in_ip: ip).or(User.where(registration_ip: ip)).distinct.limit(5)

          candidates << {
            ip: ip,
            throttle_count: count,
            location: geo ? [geo[:city], geo[:country]].compact.join(", ") : nil,
            known_users: users.map { |u| { id: u.id, name: u.name, email: u.email_address, blocked: u.blocked? } }
          }
        end
      end
    rescue => e
      Rails.logger.error("[IpBlockReport] Failed to read throttle counts: #{e.class}: #{e.message}")
    end
    candidates.sort_by { |c| -(c[:throttle_count]) }
  end

  def device_alerts
    # Find blocked users whose device appeared on new (non-blocked) accounts in 24h
    alerts = []
    blocked_user_ids = User.blocked.pluck(:id)
    return alerts if blocked_user_ids.empty?

    recent_sightings = DeviceSighting.where(created_at: 24.hours.ago..)
      .joins(:device_fingerprint)
      .where(device_fingerprints: {
        id: DeviceSighting.where(user_id: blocked_user_ids).select(:device_fingerprint_id)
      })
      .where.not(user_id: blocked_user_ids)
      .includes(:user, device_fingerprint: :users)

    recent_sightings.each do |sighting|
      blocked_users = sighting.device_fingerprint.users.blocked
      alerts << {
        device_id: sighting.device_fingerprint.device_id.first(8),
        new_user: { id: sighting.user.id, name: sighting.user.name, email: sighting.user.email_address },
        blocked_users: blocked_users.map { |u| { id: u.id, name: u.name, email: u.email_address } },
        ip: sighting.ip_address
      }
    end
    alerts.uniq { |a| [a[:device_id], a[:new_user][:email]] }
  end

  def identity_enforcements
    events = AdminAuditEvent.where(action: "identity_block_enforced")
      .where("created_at > ?", 24.hours.ago)
      .includes(:target_user, :admin_user)
      .order(created_at: :desc)

    events.map do |event|
      matches = event.metadata&.dig("matches") || []
      {
        user_id: event.target_user&.id,
        user_name: event.target_user&.name,
        user_email: event.target_user&.email_address,
        blocked_by: event.admin_user&.name || event.admin_user&.email_address,
        matches: matches.map { |m| "#{m["type"]}: #{m["value"]}" }.join(", "),
        ip: event.ip_address,
        enforced_at: event.created_at
      }
    end
  end

  def allowlist_summary
    IpBlock.allows.includes(:blocked_by).map do |entry|
      {
        ip_cidr: format_cidr(entry.ip_cidr),
        reason: entry.reason,
        blocked_by: entry.blocked_by&.name || entry.blocked_by&.email_address
      }
    end
  end

  def total_hits_24h
    blocks = IpBlock.blocks.pluck(:id)
    return 0 if blocks.empty?
    counts = IpBlock::HitCounter.counts_for(blocks, hours: 24)
    counts.values.sum
  end

  def format_cidr(ipaddr)
    return ipaddr.to_s unless ipaddr.is_a?(IPAddr)
    single_host = (ipaddr.ipv4? && ipaddr.prefix == 32) || (ipaddr.ipv6? && ipaddr.prefix == 128)
    single_host ? ipaddr.to_s : "#{ipaddr}/#{ipaddr.prefix}"
  end
end
