require "test_helper"

class ResendDiagnosticServiceTest < ActiveSupport::TestCase
  setup do
    @service = ResendDiagnosticService.new
    # Stub Resend API calls
    Resend::Domains.stubs(:list).returns({ data: [] })
    Resend::Emails.stubs(:list).returns({ data: [] })
    # Default-stub production_credentials so tests don't decrypt config/credentials/
    # locally (would fail with "AEAD authentication tag verification failed" when a
    # dev machine's production.key was rotated without re-encrypting the .enc file).
    # The two tests that exercise this method explicitly re-stub it below.
    @service.stubs(:production_credentials).returns(
      { resend: { webhook_secret: "whsec_default_test", staging_webhook_secret: "whsec_default_test" } }
    )
  end

  test "run_all returns all diagnostic sections" do
    result = @service.run_all

    assert result.key?(:api_key)
    assert result.key?(:environments)
    assert result[:environments].key?(:production)
    assert result[:environments].key?(:staging)
    assert result.key?(:db_stats)
    assert result[:db_stats].key?(:email_event_stats)
    assert result[:db_stats].key?(:recent_events)
    assert result[:db_stats].key?(:user_reply_stats)
    assert result[:db_stats].key?(:recent_failures)
  end

  test "check_api_key reports presence and prefix" do
    result = @service.check_api_key

    assert result.key?(:present)
    if result[:present]
      assert result[:prefix].end_with?("...")
      assert result[:length] > 0
    end
  end

  test "check_environment returns all per-env data" do
    require "resolv"
    mock_resolver = mock("resolver")
    mock_resolver.stubs(:getresources).returns([])
    mock_resolver.stubs(:close)
    Resolv::DNS.stubs(:new).returns(mock_resolver)

    config = ResendDiagnosticService::ENVIRONMENTS[:production]
    result = @service.check_environment(config, [], [])

    assert_kind_of Array, result[:sending_domains]
    assert_equal 4, result[:sending_domains].length
    assert_equal "reply.garryslist.org", result[:reply_domain]
    assert result[:webhook_secret].key?(:present)
    assert result[:dns].key?(:has_mx)
    assert_kind_of Array, result[:resend_domains]
    assert_kind_of Array, result[:recent_emails]
  end

  test "extract_resend_domains filters by sending subdomains and reply domain" do
    all_domains = [
      { "name" => "mail.garryslist.org", "status" => "verified", "capabilities" => { "sending" => "enabled", "receiving" => "disabled" } },
      { "name" => "news.garryslist.org", "status" => "verified", "capabilities" => { "sending" => "enabled", "receiving" => "disabled" } },
      { "name" => "reply.garryslist.org", "status" => "verified", "capabilities" => { "sending" => "enabled", "receiving" => "enabled" } },
      { "name" => "garryslist.dev", "status" => "verified", "capabilities" => { "sending" => "enabled", "receiving" => "enabled" } }
    ]

    config = ResendDiagnosticService::ENVIRONMENTS[:production]
    result = @service.extract_resend_domains(config, all_domains)

    assert_equal 3, result.length
    names = result.map { |d| d[:name] }
    assert_includes names, "mail.garryslist.org"
    assert_includes names, "news.garryslist.org"
    assert_includes names, "reply.garryslist.org"
    assert_not_includes names, "garryslist.dev"
  end

  test "extract_resend_domains returns error when API unavailable" do
    config = ResendDiagnosticService::ENVIRONMENTS[:production]
    result = @service.extract_resend_domains(config, nil)
    assert_equal "API unavailable", result[:error]
  end

  test "extract_recent_emails filters by sending subdomains" do
    all_emails = [
      { "from" => "hello@mail.garryslist.org", "to" => ["user@example.com"], "subject" => "Prod transactional", "last_event" => "delivered", "created_at" => "2026-02-18" },
      { "from" => "garry@news.garryslist.dev", "to" => ["user@example.com"], "subject" => "Staging digest", "last_event" => "delivered", "created_at" => "2026-02-18" },
      { "from" => "garry@news.garryslist.org", "to" => ["other@example.com"], "subject" => "Prod digest", "last_event" => "sent", "created_at" => "2026-02-17" }
    ]

    prod_domains = ResendDiagnosticService::ENVIRONMENTS[:production][:sending_domains]
    prod_emails = @service.extract_recent_emails(prod_domains, all_emails)
    assert_equal 2, prod_emails.length
    assert_equal "Prod transactional", prod_emails.first[:subject]

    staging_domains = ResendDiagnosticService::ENVIRONMENTS[:staging][:sending_domains]
    staging_emails = @service.extract_recent_emails(staging_domains, all_emails)
    assert_equal 1, staging_emails.length
    assert_equal "Staging digest", staging_emails.first[:subject]
  end

  test "extract_recent_emails returns error when API unavailable" do
    prod_domains = ResendDiagnosticService::ENVIRONMENTS[:production][:sending_domains]
    result = @service.extract_recent_emails(prod_domains, nil)
    assert_equal "API unavailable", result[:error]
  end

  test "check_reply_domain_dns returns mx info when MX exists" do
    require "resolv"
    mx = Resolv::DNS::Resource::IN::MX.new(10, Resolv::DNS::Name.create("inbound-smtp.us-east-1.amazonaws.com"))
    mock_resolver = mock("resolver")
    mock_resolver.expects(:getresources).with("reply.garryslist.org", Resolv::DNS::Resource::IN::MX).returns([mx])
    mock_resolver.expects(:close)
    Resolv::DNS.stubs(:new).returns(mock_resolver)

    result = @service.check_reply_domain_dns("reply.garryslist.org")

    assert_equal "reply.garryslist.org", result[:domain]
    assert result[:has_mx]
    assert_equal 1, result[:mx_records].length
    assert_equal 10, result[:mx_records].first[:priority]
    assert_equal "inbound-smtp.us-east-1.amazonaws.com", result[:mx_records].first[:host]
  end

  test "check_reply_domain_dns reports missing MX when no records" do
    require "resolv"
    mock_resolver = mock("resolver")
    mock_resolver.expects(:getresources).returns([])
    mock_resolver.expects(:close)
    Resolv::DNS.stubs(:new).returns(mock_resolver)

    result = @service.check_reply_domain_dns("reply.garryslist.dev")

    assert_equal "reply.garryslist.dev", result[:domain]
    assert_not result[:has_mx]
    assert_empty result[:mx_records]
  end

  test "check_reply_domain_dns handles resolver errors" do
    require "resolv"
    mock_resolver = mock("resolver")
    mock_resolver.expects(:getresources).raises(Resolv::ResolvError.new("DNS lookup failed"))
    mock_resolver.expects(:close)
    Resolv::DNS.stubs(:new).returns(mock_resolver)

    result = @service.check_reply_domain_dns("reply.garryslist.org")

    assert_not result[:has_mx]
    assert_equal "DNS lookup failed", result[:error]
  end

  test "email_event_stats returns totals and breakdown" do
    result = @service.email_event_stats

    assert result.key?(:total)
    if result[:total] > 0
      assert result.key?(:by_type)
      assert result.key?(:oldest)
      assert result.key?(:newest)
    end
  end

  test "email_event_stats handles empty table" do
    EmailEvent.delete_all
    result = @service.email_event_stats
    assert_equal 0, result[:total]
  end

  test "recent_events returns array of hashes" do
    result = @service.recent_events
    assert_kind_of Array, result
    result.each do |event|
      assert event.key?(:id)
      assert event.key?(:event_type)
      assert event.key?(:email_address)
    end
  end

  test "user_reply_stats returns totals and breakdown" do
    result = @service.user_reply_stats
    assert result.key?(:total)
  end

  test "recent_failures only includes bounce/complaint/delayed events" do
    EmailEvent.create!(
      email_address: "test@example.com",
      event_type: "delivered",
      resend_email_id: "re_test1",
      webhook_id: "wh_delivered_test"
    )

    EmailEvent.create!(
      email_address: "test@example.com",
      event_type: "bounced",
      resend_email_id: "re_test2",
      webhook_id: "wh_bounced_test"
    )

    result = @service.recent_failures
    event_types = result.map { |f| f[:event_type] }
    assert_not_includes event_types, "delivered"
    assert_includes event_types, "bounced"
  end

  test "check_webhook_secret reads from production credentials" do
    fake_creds = { resend: { webhook_secret: "whsec_test123", staging_webhook_secret: "whsec_staging456" } }
    @service.stubs(:production_credentials).returns(fake_creds)

    result = @service.check_webhook_secret(:webhook_secret)
    assert result[:present]
    assert_equal 13, result[:length]

    result = @service.check_webhook_secret(:staging_webhook_secret)
    assert result[:present]
    assert_equal 16, result[:length]
  end

  test "check_webhook_secret reports missing when production credentials unavailable" do
    @service.stubs(:production_credentials).returns(nil)

    result = @service.check_webhook_secret(:webhook_secret)
    assert_not result[:present]
    assert_equal "unavailable", result[:source]
  end

  test "fetch_resend_domains handles API errors gracefully" do
    Resend::Domains.stubs(:list).raises(StandardError.new("connection refused"))
    result = @service.send(:fetch_resend_domains)
    assert_nil result
  end

  test "fetch_resend_emails handles API errors gracefully" do
    Resend::Emails.stubs(:list).raises(StandardError.new("connection refused"))
    result = @service.send(:fetch_resend_emails)
    assert_nil result
  end
end
