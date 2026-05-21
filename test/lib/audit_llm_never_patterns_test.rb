require "test_helper"
require "json"
require "open3"

# Tests for bin/audit_llm_never_patterns.
# Fixture-based: feed the script a directory containing known .rb files
# and assert findings count + matched lines.
class AuditLlmNeverPatternsTest < ActiveSupport::TestCase
  SCRIPT = Rails.root.join("bin/audit_llm_never_patterns").to_s
  FIXTURES = Rails.root.join("test/fixtures/audit_llm_never_patterns").to_s

  uses_factory_llm_stubs!

  def run_audit(mode: :pre, root: FIXTURES, format: :json)
    stdout, _stderr, status = Open3.capture3(
      SCRIPT, "--mode=#{mode}", "--root=#{root}", "--format=#{format}"
    )
    [stdout, status]
  end

  test "pre-migration mode detects basic AnthropicAdapter.any_instance.expects(:chat).never" do
    stdout, status = run_audit(mode: :pre)
    assert status.success?, "audit script must succeed; stdout=#{stdout}"
    result = JSON.parse(stdout)
    findings = result["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    assert_includes files, "positive_basic.rb"
  end

  test "pre-migration mode detects multiline chain with .with(...)" do
    stdout, _ = run_audit(mode: :pre)
    findings = JSON.parse(stdout)["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    assert_includes files, "positive_multiline.rb"
  end

  test "pre-migration mode detects LlmClient.any_instance.expects(:chat).never" do
    stdout, _ = run_audit(mode: :pre)
    findings = JSON.parse(stdout)["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    assert_includes files, "positive_llm_client.rb"
  end

  test "pre-migration mode ignores .never on non-LLM classes" do
    stdout, _ = run_audit(mode: :pre)
    findings = JSON.parse(stdout)["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    refute_includes files, "negative_other_class.rb"
  end

  test "pre-migration mode ignores any_instance.stubs(:chat) without .never" do
    stdout, _ = run_audit(mode: :pre)
    findings = JSON.parse(stdout)["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    refute_includes files, "negative_non_never.rb"
  end

  test "pre-migration mode ignores .never on a factory mock variable" do
    stdout, _ = run_audit(mode: :pre)
    findings = JSON.parse(stdout)["findings"]
    files = findings.map { |f| File.basename(f["file"]) }
    refute_includes files, "negative_post_mock.rb"
  end

  test "--fail-on-findings exits non-zero when findings exist" do
    _stdout, _stderr, status = Open3.capture3(
      SCRIPT, "--mode=pre", "--root=#{FIXTURES}", "--fail-on-findings"
    )
    refute status.success?, "must exit non-zero on findings"
    assert_equal 1, status.exitstatus
  end

  test "--fail-on-findings exits 0 when no findings (clean root)" do
    Dir.mktmpdir do |tmpdir|
      _stdout, _stderr, status = Open3.capture3(
        SCRIPT, "--mode=pre", "--root=#{tmpdir}", "--fail-on-findings"
      )
      assert status.success?, "must exit 0 on empty root"
    end
  end

  test "post-migration mode flags .never on un-tracked .expects(:chat) chain" do
    # Write a fixture file inline that has a post-migration violation:
    # fake.expects(:chat).never where `fake` is NOT assigned from a stub helper.
    Dir.mktmpdir do |tmpdir|
      File.write(File.join(tmpdir, "bad.rb"), <<~RUBY)
        class FakeTest
          def test_one
            fake = Object.new
            fake.expects(:chat).never
          end
        end
      RUBY
      stdout, status = run_audit(mode: :post, root: tmpdir)
      assert status.success?
      findings = JSON.parse(stdout)["findings"]
      assert_equal 1, findings.length, "expected 1 post-migration finding, got: #{findings.inspect}"
      assert_match(/does not trace to a known stub helper/, findings.first["reason"])
    end
  end

  test "post-migration mode accepts .never on helper-assigned mock" do
    Dir.mktmpdir do |tmpdir|
      File.write(File.join(tmpdir, "good.rb"), <<~RUBY)
        class FakeTest
          def test_one
            fake = stub_anthropic_adapter
            fake.expects(:chat).never
          end
        end
      RUBY
      stdout, status = run_audit(mode: :post, root: tmpdir)
      assert status.success?
      findings = JSON.parse(stdout)["findings"]
      assert_equal 0, findings.length
    end
  end
end
