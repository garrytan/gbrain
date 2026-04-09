class ContactDiscoveryService
  # Find an existing user by email, or create a lightweight "discovered" user record.
  # Discovered users have no real password and are excluded from digests.
  # When they later sign up (registration or OAuth), discovered flags are cleared.
  #
  #   ContactDiscoveryService.find_or_discover("alice@example.com", source: "inbox_cc")
  #   ContactDiscoveryService.find_or_discover("bob@example.com", source: "inbox_sender", name: "Bob")
  #
  def self.find_or_discover(email, source: "inbox_cc", name: nil)
    email = email.to_s.strip.downcase
    return nil if email.blank? || email.include?("garryslist")

    User.find_by_email_or_canonical(email) || User.create!(
      email_address: email,
      name: name,
      password: SecureRandom.hex(32),
      discovered_via: source,
      discovered_at: Time.current,
      email_frequency: "off",
      force_password_reset: true,
      signup_metadata: { "signup_source" => "discovered_#{source}" }
    )
  rescue ActiveRecord::RecordNotUnique
    User.find_by_email_or_canonical(email)
  end
end
