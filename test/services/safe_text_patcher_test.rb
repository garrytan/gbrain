require "test_helper"

class SafeTextPatcherTest < ActiveSupport::TestCase
  test "applies a single patch with unique occurrence" do
    body = "The vote passed 12-1 on Tuesday."
    patches = [{ original_text: "12-1", patched_text: "[12-1](https://example.com)" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "The vote passed [12-1](https://example.com) on Tuesday.", result[:patched_body]
    assert_equal 1, result[:applied_count]
    assert_equal 0, result[:skipped_count]
    assert patches.first[:applied]
  end

  test "applies multiple patches" do
    body = "Apple grew 15% while Google grew 20%."
    patches = [
      { original_text: "Apple grew 15%", patched_text: "[Apple grew 15%](https://a.com)" },
      { original_text: "Google grew 20%", patched_text: "[Google grew 20%](https://g.com)" }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal "[Apple grew 15%](https://a.com) while [Google grew 20%](https://g.com).", result[:patched_body]
    assert_equal 2, result[:applied_count]
    assert_equal 0, result[:skipped_count]
  end

  test "skips patch when original_text appears more than once" do
    body = "The tax was 10%. Later the tax was 10%."
    patches = [{ original_text: "10%", patched_text: "[10%](https://example.com)" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal body, result[:patched_body], "Body should be unchanged"
    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
    refute patches.first[:applied]
  end

  test "skips patch when original_text not found" do
    body = "No match here."
    patches = [{ original_text: "missing phrase", patched_text: "replacement" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal body, result[:patched_body]
    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when original_text is blank" do
    body = "Some text."
    patches = [{ original_text: "", patched_text: "replacement" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when patched_text is blank" do
    body = "Some text."
    patches = [{ original_text: "Some", patched_text: "" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "skips patch when original equals replacement" do
    body = "Unchanged text."
    patches = [{ original_text: "Unchanged", patched_text: "Unchanged" }]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 0, result[:applied_count]
    assert_equal 1, result[:skipped_count]
  end

  test "handles mixed applied and skipped patches" do
    body = "Alpha is unique. Beta appears Beta twice."
    patches = [
      { original_text: "Alpha is unique", patched_text: "[Alpha](https://a.com) is unique" },
      { original_text: "Beta", patched_text: "[Beta](https://b.com)" }
    ]

    result = SafeTextPatcher.apply_patches(body, patches)

    assert_equal 1, result[:applied_count]
    assert_equal 1, result[:skipped_count]
    assert_includes result[:patched_body], "[Alpha](https://a.com)"
    refute_includes result[:patched_body], "[Beta](https://b.com)"
  end

  test "empty patches array returns unchanged body" do
    body = "Some text."
    result = SafeTextPatcher.apply_patches(body, [])

    assert_equal body, result[:patched_body]
    assert_equal 0, result[:applied_count]
    assert_equal 0, result[:skipped_count]
  end
end
