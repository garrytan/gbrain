# Stores Long Mode session history (JSON) on S3 and locally for introspection.
#
# Mirrors EvalResultStorage pattern — same S3 client, bucket, credentials.
#
# Local path:
#   ~/.claude/long_mode_history/long-mode-{username}-{date}-{branch}.json
#
# S3 key format:
#   long-mode-session-history/{branch}/{YYYY-MM-DD_HHMMSS}_{username}.json
#
class LongModeSessionStorage
  PREFIX = "long-mode-session-history"
  LOCAL_DIR = File.expand_path("~/.claude/long_mode_history")

  # Upload a session JSON file to S3 and save locally.
  # Accepts a file path (string) to an existing JSON file, or a Hash to serialize.
  # Returns { s3_key:, s3_url:, local_path: } on success, or { error:, local_path: } on S3 failure.
  def self.upload(file_path_or_hash)
    json_str, session = parse_input(file_path_or_hash)
    branch = sanitize_branch(val(session, :branch) || current_branch)
    username = val(session, :username) || "unknown"
    timestamp = Time.current.strftime("%Y-%m-%d_%H%M%S")

    # Save locally first (always succeeds)
    local_path = save_local(json_str, username, timestamp, branch)

    # Upload to S3
    s3_key = "#{PREFIX}/#{branch}/#{timestamp}_#{username}.json"
    begin
      s3_client.put_object(
        bucket: bucket,
        key: s3_key,
        body: json_str,
        content_type: "application/json"
      )
      s3_url = cdn_url(s3_key)
      puts "[Long Mode] Session saved to S3: #{s3_url}"
      { s3_key: s3_key, s3_url: s3_url, local_path: local_path }
    rescue => e
      puts "[Long Mode] WARNING: S3 upload failed (#{e.class}: #{e.message}). Local copy saved to #{local_path}"
      { error: e.message, local_path: local_path }
    end
  end

  # List all session JSON keys for a branch.
  def self.list(branch)
    sanitized = sanitize_branch(branch)
    resp = s3_client.list_objects_v2(bucket: bucket, prefix: "#{PREFIX}/#{sanitized}/")
    resp.contents.map(&:key).select { |k| k.end_with?(".json") }.sort
  end

  def self.sanitize_branch(branch)
    branch.gsub(/[^a-zA-Z0-9_\-]/, "_")
  end

  def self.current_branch
    `git rev-parse --abbrev-ref HEAD`.strip
  end

  private

  def self.parse_input(file_path_or_hash)
    if file_path_or_hash.is_a?(Hash)
      json_str = JSON.pretty_generate(file_path_or_hash)
      session = file_path_or_hash
    else
      json_str = File.read(file_path_or_hash)
      session = JSON.parse(json_str)
    end
    [json_str, session]
  end

  def self.save_local(json_str, username, timestamp, branch)
    FileUtils.mkdir_p(LOCAL_DIR)
    filename = "long-mode-#{username}-#{timestamp}-#{branch}.json"
    path = File.join(LOCAL_DIR, filename)
    File.write(path, json_str)
    path
  end

  def self.val(hash, key)
    hash[key] || hash[key.to_s]
  end

  def self.cdn_url(key)
    CdnUrlService.url(key)
  end

  def self.s3_client
    @s3_client ||= Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-west-2",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )
  end

  def self.bucket
    Rails.application.credentials.dig(:aws, :bucket)
  end
end
